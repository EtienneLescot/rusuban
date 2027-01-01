import { DurableObject } from "cloudflare:workers";
import { generateSecureToken, sha256Hex, timingSafeEqualStrings } from "../lib/crypto.js";
import type { CloudEnv, OsControlMode, RunnerOs, TrustMode } from "../types/env.js";

export interface RunnerRecord {
	id: string;
	name: string;
	os: RunnerOs;
	osVersion: string;
	arch: string;
	trust: TrustMode;
	osControl: OsControlMode;
	status: "online" | "offline" | "busy";
	capabilities: string[];
	hardware: string;
	heartbeatAt: string;
	tccReady: boolean;
	vncUrl?: string;
	lease?: LeaseRecord;
}

export interface LeaseRecord {
	id: string;
	runnerId: string;
	jobId: string;
	holder: string;
	featureRef: string;
	projectId?: string;
	acquiredAt: string;
	expiresAt: string;
}

export interface AcquireLeaseInput {
	runnerId?: string;
	os?: RunnerOs;
	trust?: TrustMode;
	capabilities?: string[];
	holder: string;
	jobId: string;
	featureRef: string;
	projectId?: string;
	ttlMs?: number;
	enqueue?: boolean;
}

interface DroppedLeaseInfo {
	runnerId: string;
	runnerName: string;
	leaseId: string;
	jobId: string;
	holder: string;
	featureRef: string;
	projectId?: string;
	reason: "websocket_closed" | "heartbeat_stale";
}

export type AcquireLeaseResult =
	| { status: "acquired"; lease: LeaseRecord; runner: RunnerRecord }
	| { status: "queued"; requestId: string; position: number }
	| { status: "unavailable"; reason: string };

const DEFAULT_LEASE_TTL_MS = 15 * 60_000;
const HEARTBEAT_STALE_MS = 120_000;
const HEARTBEAT_SQL_SYNC_INTERVAL_MS = 10 * 60_000;
const VALID_RUNNER_OS = new Set<RunnerOs>(["macos", "windows", "linux"]);
const VALID_RUNNER_TRUST = new Set<TrustMode>(["dedicated-qa", "ephemeral-vm", "personal"]);

interface RunnerSocketAttachment {
	runnerId: string;
	heartbeatAt?: string;
	lastCapsJson?: string | null;
	lastTccReady?: number | null;
	lastVncUrl?: string | null;
	lastSqlSyncMs?: number;
}

function launcherMetrics(value: unknown) {
	const metrics: Record<string, string | number | boolean> = {};
	if (!value || typeof value !== "object") return metrics;
	const { elapsedMs, updatesCount, ok, stopReason } = value as Record<string, unknown>;
	if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0)
		metrics.elapsedMs = elapsedMs;
	if (typeof updatesCount === "number" && Number.isSafeInteger(updatesCount) && updatesCount >= 0)
		metrics.updatesCount = updatesCount;
	if (typeof ok === "boolean") metrics.ok = ok;
	if (
		typeof stopReason === "string" &&
		["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(stopReason)
	)
		metrics.stopReason = stopReason;
	return metrics;
}

/**
 * FleetCoordinatorDO:
 * - Accepts outbound runner WebSockets (`/ws/runner`) with WebSocket Hibernation.
 * - Authenticates enrollment/runner tokens using Web Crypto SHA-256 + timingSafeEqual.
 * - Maintains online runners, capabilities, atomic leases with FIFO queue & disconnect expiry.
 * - Keeps high-frequency heartbeats in memory + Hibernation attachments to avoid SQLite row-write storms.
 * - Relays `desktop.rpc` / `job.dispatch` / `supervisor.exec` RPC calls to connected runners.
 */
export class FleetCoordinatorDO extends DurableObject<CloudEnv> {
	private pendingRpcWaiters = new Map<
		string,
		{ resolve: (value: unknown) => void; reject: (err: Error) => void }
	>();
	private liveHeartbeats = new Map<string, string>();

	constructor(ctx: DurableObjectState, env: CloudEnv) {
		super(ctx, env);
		this.ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS runners (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					os TEXT NOT NULL,
					os_version TEXT NOT NULL DEFAULT '',
					arch TEXT NOT NULL DEFAULT 'arm64',
					trust TEXT NOT NULL,
					os_control TEXT NOT NULL DEFAULT 'standard',
					capabilities_json TEXT NOT NULL DEFAULT '[]',
					hardware TEXT NOT NULL DEFAULT '',
					tcc_ready INTEGER NOT NULL DEFAULT 0,
					token_hash TEXT NOT NULL,
					status TEXT NOT NULL DEFAULT 'offline',
					heartbeat_at TEXT NOT NULL,
					vnc_url TEXT,
					connected_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS leases (
					runner_id TEXT PRIMARY KEY,
					lease_id TEXT UNIQUE NOT NULL,
					job_id TEXT NOT NULL,
					holder TEXT NOT NULL,
					feature_ref TEXT NOT NULL,
					project_id TEXT,
					acquired_at TEXT NOT NULL,
					expires_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS acp_dispatches (
					rpc_id TEXT PRIMARY KEY,
					run_id TEXT UNIQUE NOT NULL,
					runner_id TEXT NOT NULL,
					project_id TEXT NOT NULL,
					lease_id TEXT NOT NULL,
					started_ms INTEGER NOT NULL
				);
				CREATE TABLE IF NOT EXISTS lease_queue (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					request_id TEXT UNIQUE NOT NULL,
					os TEXT,
					trust TEXT,
					capabilities_json TEXT NOT NULL DEFAULT '[]',
					holder TEXT NOT NULL,
					job_id TEXT NOT NULL,
					feature_ref TEXT NOT NULL,
					project_id TEXT,
					ttl_ms INTEGER NOT NULL,
					enqueued_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS enroll_tokens (
					id TEXT PRIMARY KEY,
					token_hash TEXT UNIQUE NOT NULL,
					os TEXT NOT NULL,
					trust TEXT NOT NULL,
					name TEXT,
					created_by TEXT NOT NULL,
					expires_at TEXT NOT NULL,
					used_at TEXT,
					used_by_runner_id TEXT
				);
			`);
			try {
				this.ctx.storage.sql.exec("ALTER TABLE leases ADD COLUMN project_id TEXT");
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec("ALTER TABLE lease_queue ADD COLUMN project_id TEXT");
			} catch {
				// Column already exists on upgraded DO instances
			}
		});
	}

	async createEnrollToken(input: {
		os: RunnerOs;
		trust: TrustMode;
		name?: string;
		createdBy: string;
		ttlSeconds?: number;
		origin?: string;
	}): Promise<{
		id: string;
		token: string;
		expiresAt: string;
		os: RunnerOs;
		trust: TrustMode;
		command: string;
	}> {
		const id = `enr_${crypto.randomUUID().slice(0, 8)}`;
		const token = generateSecureToken(`rsb_enr_${input.os}`);
		const tokenHash = await sha256Hex(token);
		const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 900) * 1000).toISOString();

		this.ctx.storage.sql.exec(
			`INSERT INTO enroll_tokens (id, token_hash, os, trust, name, created_by, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			id,
			tokenHash,
			input.os,
			input.trust,
			input.name ?? null,
			input.createdBy,
			expiresAt,
		);

		try {
			await this.env.DB.prepare(
				`INSERT INTO enroll_tokens (id, token_hash, os, trust, name, created_by, expires_at, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
				.bind(
					id,
					tokenHash,
					input.os,
					input.trust,
					input.name ?? null,
					input.createdBy,
					expiresAt,
					new Date().toISOString(),
				)
				.run();
		} catch {
			// Best-effort mirror
		}

		const origin = input.origin ?? "http://localhost:8787";
		const command =
			input.os === "macos"
				? `curl -fsSL ${origin}/bootstrap/macos-qa.sh | sudo bash -s -- --token ${token} --trust ${input.trust} --cloud ${origin}`
				: input.os === "linux"
					? `curl -fsSL ${origin}/bootstrap/linux-qa.sh | sudo bash -s -- --token ${token} --trust ${input.trust} --cloud ${origin}`
					: `powershell -ExecutionPolicy Bypass -Command "iex (irm '${origin}/bootstrap/windows-qa.ps1'); Install-RusubanRunner -Token '${token}' -Trust '${input.trust}' -Cloud '${origin}'"`;

		return { id, token, expiresAt, os: input.os, trust: input.trust, command };
	}

	async registerRunner(input: {
		id: string;
		name: string;
		os: RunnerOs;
		osVersion?: string;
		arch?: string;
		trust: TrustMode;
		osControl?: OsControlMode;
		capabilities?: string[];
		hardware?: string;
		tccReady?: boolean;
		runnerToken: string;
		status?: "online" | "offline" | "busy";
		vncUrl?: string;
	}): Promise<RunnerRecord> {
		const now = new Date().toISOString();
		const tokenHash = await sha256Hex(input.runnerToken);
		const caps = JSON.stringify(input.capabilities ?? []);
		const osControl = input.osControl ?? (input.trust === "personal" ? "standard" : "root-daemon");
		const status = input.status ?? "online";

		this.ctx.storage.sql.exec(
			`INSERT INTO runners (id, name, os, os_version, arch, trust, os_control, capabilities_json, hardware, tcc_ready, token_hash, status, heartbeat_at, vnc_url, connected_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = excluded.name,
			   os = excluded.os,
			   os_version = excluded.os_version,
			   arch = excluded.arch,
			   trust = excluded.trust,
			   os_control = excluded.os_control,
			   capabilities_json = excluded.capabilities_json,
			   hardware = excluded.hardware,
			   tcc_ready = excluded.tcc_ready,
			   token_hash = excluded.token_hash,
			   status = excluded.status,
			   heartbeat_at = excluded.heartbeat_at,
			   vnc_url = COALESCE(excluded.vnc_url, runners.vnc_url)`,
			input.id,
			input.name,
			input.os,
			input.osVersion ?? "",
			input.arch ?? "arm64",
			input.trust,
			osControl,
			caps,
			input.hardware ?? "",
			input.tccReady ? 1 : 0,
			tokenHash,
			status,
			now,
			input.vncUrl ?? null,
			now,
		);

		this.liveHeartbeats.set(input.id, now);
		const runner = this.getRunner(input.id);
		if (!runner) {
			throw new Error(`Runner ${input.id} not found after registration`);
		}
		return runner;
	}

	private resolveLiveHeartbeat(runnerId: string, sqlHeartbeatAt: string): string {
		let best = sqlHeartbeatAt;
		const mem = this.liveHeartbeats.get(runnerId);
		if (mem && mem > best) {
			best = mem;
		}
		for (const ws of this.ctx.getWebSockets(runnerId)) {
			const att = ws.deserializeAttachment() as RunnerSocketAttachment | null;
			if (att?.heartbeatAt && att.heartbeatAt > best) {
				best = att.heartbeatAt;
			}
		}
		return best;
	}

	listRunners(filter?: {
		os?: RunnerOs;
		trust?: TrustMode;
		capability?: string;
		status?: "online" | "offline" | "busy";
	}): RunnerRecord[] {
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				name: string;
				os: RunnerOs;
				os_version: string;
				arch: string;
				trust: TrustMode;
				os_control: OsControlMode;
				capabilities_json: string;
				hardware: string;
				tcc_ready: number;
				status: "online" | "offline" | "busy";
				heartbeat_at: string;
				vnc_url: string | null;
			}>(
				"SELECT id, name, os, os_version, arch, trust, os_control, capabilities_json, hardware, tcc_ready, status, heartbeat_at, vnc_url FROM runners ORDER BY name ASC",
			)
			.toArray();

		const leasesByRunner = new Map<string, LeaseRecord>();
		const nowMs = Date.now();
		for (const l of this.ctx.storage.sql
			.exec<{
				runner_id: string;
				lease_id: string;
				job_id: string;
				holder: string;
				feature_ref: string;
				project_id?: string | null;
				acquired_at: string;
				expires_at: string;
			}>("SELECT * FROM leases")
			.toArray()) {
			if (Date.parse(l.expires_at) > nowMs) {
				leasesByRunner.set(l.runner_id, {
					id: l.lease_id,
					runnerId: l.runner_id,
					jobId: l.job_id,
					holder: l.holder,
					featureRef: l.feature_ref,
					...(l.project_id ? { projectId: l.project_id } : {}),
					acquiredAt: l.acquired_at,
					expiresAt: l.expires_at,
				});
			}
		}

		const result: RunnerRecord[] = [];
		for (const r of rows) {
			const capabilities = JSON.parse(r.capabilities_json) as string[];
			const lease = leasesByRunner.get(r.id);
			const effectiveStatus = lease && r.status !== "offline" ? "busy" : r.status;
			if (filter?.os && r.os !== filter.os) continue;
			if (filter?.trust && r.trust !== filter.trust) continue;
			if (filter?.status && effectiveStatus !== filter.status) continue;
			if (filter?.capability && !capabilities.includes(filter.capability)) continue;

			result.push({
				id: r.id,
				name: r.name,
				os: r.os,
				osVersion: r.os_version,
				arch: r.arch,
				trust: r.trust,
				osControl: r.os_control,
				status: effectiveStatus,
				capabilities,
				hardware: r.hardware,
				heartbeatAt: this.resolveLiveHeartbeat(r.id, r.heartbeat_at),
				tccReady: r.tcc_ready === 1,
				vncUrl: r.vnc_url ?? undefined,
				lease,
			});
		}
		return result;
	}

	getRunner(runnerId: string): RunnerRecord | null {
		return this.listRunners().find((r) => r.id === runnerId) ?? null;
	}

	/**
	 * Atomically acquires a runner lease in synchronous SQLite storage.
	 * If matching runners exist but are busy, enqueues the request in FIFO `lease_queue`.
	 */
	async acquireLease(input: AcquireLeaseInput): Promise<AcquireLeaseResult> {
		const dropped = this.sweepExpiredLeasesSync();
		if (dropped.length > 0) {
			this.ctx.waitUntil(Promise.allSettled(dropped.map((d) => this.notifyRunnerDropped(d))));
		}
		const ttlMs = Math.max(10_000, Math.min(input.ttlMs ?? DEFAULT_LEASE_TTL_MS, 3_600_000));
		const nowMs = Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		const candidates = this.listRunners({
			os: input.os,
			trust: input.trust,
		}).filter((r) => {
			if (input.runnerId && r.id !== input.runnerId) return false;
			if (!input.runnerId && input.trust !== "personal" && r.trust === "personal") return false;
			if (input.capabilities?.some((cap) => !r.capabilities.includes(cap))) return false;
			return r.status !== "offline";
		});

		const freeRunner = candidates.find((r) => r.status === "online" && !r.lease);
		if (freeRunner) {
			const leaseId = `lease_${crypto.randomUUID().slice(0, 12)}`;
			this.ctx.storage.sql.exec(
				`INSERT INTO leases (runner_id, lease_id, job_id, holder, feature_ref, project_id, acquired_at, expires_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				freeRunner.id,
				leaseId,
				input.jobId,
				input.holder,
				input.featureRef,
				input.projectId ?? null,
				nowIso,
				expiresAt,
			);
			this.ctx.storage.sql.exec("UPDATE runners SET status = 'busy' WHERE id = ?", freeRunner.id);
			await this.scheduleNextAlarm();
			const updated = this.getRunner(freeRunner.id);
			if (!updated?.lease) {
				throw new Error(`Lease missing on runner ${freeRunner.id}`);
			}
			return {
				status: "acquired",
				lease: updated.lease,
				runner: updated,
			};
		}

		if (candidates.length === 0) {
			return {
				status: "unavailable",
				reason: "No online runner matches the requested OS, trust mode, or capabilities",
			};
		}

		if (input.enqueue === false) {
			return {
				status: "unavailable",
				reason: "All matching runners are currently busy",
			};
		}

		const requestId = `q_${crypto.randomUUID().slice(0, 10)}`;
		this.ctx.storage.sql.exec(
			`INSERT INTO lease_queue (request_id, os, trust, capabilities_json, holder, job_id, feature_ref, project_id, ttl_ms, enqueued_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			requestId,
			input.os ?? null,
			input.trust ?? null,
			JSON.stringify(input.capabilities ?? []),
			input.holder,
			input.jobId,
			input.featureRef,
			input.projectId ?? null,
			ttlMs,
			nowIso,
		);
		const posRow = this.ctx.storage.sql
			.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM lease_queue")
			.one();
		return {
			status: "queued",
			requestId,
			position: posRow.cnt,
		};
	}

	async renewLease(input: {
		leaseId: string;
		holder: string;
		ttlMs?: number;
	}): Promise<{ ok: boolean; lease?: LeaseRecord; error?: string }> {
		const dropped = this.sweepExpiredLeasesSync();
		if (dropped.length > 0) {
			this.ctx.waitUntil(Promise.allSettled(dropped.map((d) => this.notifyRunnerDropped(d))));
		}
		const rows = this.ctx.storage.sql
			.exec<{ runner_id: string; holder: string }>(
				"SELECT runner_id, holder FROM leases WHERE lease_id = ?",
				input.leaseId,
			)
			.toArray();
		const row = rows[0];
		if (!row) {
			return { ok: false, error: "Lease not found or expired" };
		}
		if (row.holder !== input.holder) {
			return { ok: false, error: "Lease holder mismatch" };
		}
		const ttlMs = Math.max(10_000, Math.min(input.ttlMs ?? DEFAULT_LEASE_TTL_MS, 3_600_000));
		const newExpiry = new Date(Date.now() + ttlMs).toISOString();
		this.ctx.storage.sql.exec(
			"UPDATE leases SET expires_at = ? WHERE lease_id = ?",
			newExpiry,
			input.leaseId,
		);
		await this.scheduleNextAlarm();
		const runner = this.getRunner(row.runner_id);
		return { ok: true, lease: runner?.lease };
	}

	async releaseLease(input: {
		leaseId?: string;
		runnerId?: string;
		holder?: string;
	}): Promise<{ ok: boolean; promoted?: AcquireLeaseResult }> {
		let runnerId = input.runnerId;
		if (!runnerId && input.leaseId) {
			const rows = this.ctx.storage.sql
				.exec<{ runner_id: string; holder: string }>(
					"SELECT runner_id, holder FROM leases WHERE lease_id = ?",
					input.leaseId,
				)
				.toArray();
			const row = rows[0];
			if (!row) return { ok: false };
			if (input.holder && row.holder !== input.holder) return { ok: false };
			runnerId = row.runner_id;
		}
		if (!runnerId) return { ok: false };

		const existing = this.ctx.storage.sql
			.exec<{ holder: string }>("SELECT holder FROM leases WHERE runner_id = ?", runnerId)
			.toArray()[0];
		if (!existing) return { ok: false };
		if (input.holder && existing.holder !== input.holder) return { ok: false };

		this.ctx.storage.sql.exec("DELETE FROM leases WHERE runner_id = ?", runnerId);
		this.ctx.storage.sql.exec(
			"UPDATE runners SET status = CASE WHEN status = 'offline' THEN 'offline' ELSE 'online' END WHERE id = ?",
			runnerId,
		);

		const promoted = await this.promoteNextQueuedWaiter(runnerId);
		await this.scheduleNextAlarm();
		return { ok: true, promoted };
	}

	private async promoteNextQueuedWaiter(runnerId: string): Promise<AcquireLeaseResult | undefined> {
		const runner = this.getRunner(runnerId);
		if (runner?.status !== "online" || runner.lease) {
			return undefined;
		}
		const waiters = this.ctx.storage.sql
			.exec<{
				id: number;
				request_id: string;
				os: RunnerOs | null;
				trust: TrustMode | null;
				capabilities_json: string;
				holder: string;
				job_id: string;
				feature_ref: string;
				project_id?: string | null;
				ttl_ms: number;
			}>("SELECT * FROM lease_queue ORDER BY id ASC")
			.toArray();

		for (const w of waiters) {
			if (w.os && w.os !== runner.os) continue;
			if (w.trust && w.trust !== runner.trust) continue;
			const reqCaps = JSON.parse(w.capabilities_json) as string[];
			if (reqCaps.some((cap) => !runner.capabilities.includes(cap))) continue;

			this.ctx.storage.sql.exec("DELETE FROM lease_queue WHERE id = ?", w.id);
			return this.acquireLease({
				runnerId: runner.id,
				os: w.os ?? undefined,
				trust: w.trust ?? undefined,
				capabilities: reqCaps,
				holder: w.holder,
				jobId: w.job_id,
				featureRef: w.feature_ref,
				projectId: w.project_id ?? undefined,
				ttlMs: w.ttl_ms,
				enqueue: false,
			});
		}
		return undefined;
	}

	/**
	 * Dispatches a JSON-RPC 2.0 call (`desktop.rpc`, `job.dispatch`, `supervisor.exec`)
	 * over the runner's hibernated WebSocket connection.
	 */
	async dispatchRpc(input: {
		runnerId: string;
		method:
			| "desktop.rpc"
			| "job.dispatch"
			| "supervisor.exec"
			| "supervisor.install_build"
			| "supervisor.ota_update"
			| "acp.start"
			| "acp.cancel"
			| "job.abort";
		params?: Record<string, string | number | boolean | null>;
		paramsJson?: string;
		timeoutMs?: number;
		acpLease?: { holder: string; featureRef: string; projectId: string };
	}): Promise<{
		ok: boolean;
		rpcId: string;
		dispatched?: boolean;
		result?: string;
		error?: string;
	}> {
		const runner = this.getRunner(input.runnerId);
		if (!runner) {
			return { ok: false, rpcId: "", error: `Runner ${input.runnerId} not found` };
		}
		if (runner.status === "offline") {
			return { ok: false, rpcId: "", error: `Runner ${input.runnerId} is offline` };
		}
		// Enforce trust isolation: personal runners refuse supervisor/root mutations
		if (
			runner.trust === "personal" &&
			(input.method === "supervisor.exec" ||
				input.method === "supervisor.install_build" ||
				input.method === "supervisor.ota_update")
		) {
			return {
				ok: false,
				rpcId: "",
				error: `Trust policy violation: personal runner ${runner.id} refuses ${input.method}`,
			};
		}

		const sockets = this.ctx.getWebSockets(runner.id);
		const ws = sockets[0];
		if (!ws) {
			return { ok: false, rpcId: "", error: `No active WebSocket for runner ${runner.id}` };
		}

		const rpcId =
			input.method === "acp.start"
				? `rpc_acp_${crypto.randomUUID()}`
				: `rpc_${crypto.randomUUID().slice(0, 12)}`;
		const resolvedParams = input.paramsJson
			? (JSON.parse(input.paramsJson) as Record<string, unknown>)
			: (input.params ?? {});
		const frame = JSON.stringify({
			jsonrpc: "2.0",
			id: rpcId,
			method: input.method,
			params: resolvedParams,
		});

		if (input.method === "acp.start") {
			const lease = runner.lease;
			const scope = input.acpLease;
			const { runId, leaseId, projectId } = resolvedParams;
			if (
				!scope ||
				!lease ||
				typeof runId !== "string" ||
				!runId ||
				lease.id !== leaseId ||
				lease.holder !== scope.holder ||
				lease.featureRef !== scope.featureRef ||
				lease.projectId !== scope.projectId ||
				projectId !== scope.projectId ||
				Date.parse(lease.expiresAt) <= Date.now()
			) {
				return { ok: false, rpcId, error: "Matching active ACP lease required" };
			}
			// A supervisor answers only when its turn ends. Keep the opaque binding across
			// hibernation, never the serialized command, credential or launcher response.
			const sql = this.ctx.storage.sql;
			sql.exec("DELETE FROM acp_dispatches WHERE started_ms < ?", Date.now() - 86_400_000);
			sql.exec(
				"INSERT INTO acp_dispatches (rpc_id,run_id,runner_id,project_id,lease_id,started_ms) VALUES (?,?,?,?,?,?)",
				rpcId,
				runId,
				runner.id,
				scope.projectId,
				lease.id,
				Date.now(),
			);
			try {
				ws.send(frame);
			} catch {
				sql.exec("DELETE FROM acp_dispatches WHERE rpc_id = ?", rpcId);
				return { ok: false, rpcId, error: "ACP socket send failed" };
			}
			return { ok: true, rpcId, dispatched: true };
		}

		const timeoutMs = input.timeoutMs ?? 15_000;
		const responsePromise = new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingRpcWaiters.delete(rpcId);
				reject(new Error(`Runner RPC ${input.method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pendingRpcWaiters.set(rpcId, {
				resolve: (val) => {
					clearTimeout(timer);
					resolve(val);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
		});

		ws.send(frame);

		try {
			const result = await responsePromise;
			return {
				ok: true,
				rpcId,
				result: typeof result === "string" ? result : JSON.stringify(result ?? null),
			};
		} catch (error) {
			return {
				ok: false,
				rpcId,
				error: error instanceof Error ? error.message : "RPC failed",
			};
		}
	}

	private sweepExpiredLeasesSync(): DroppedLeaseInfo[] {
		const dropped: DroppedLeaseInfo[] = [];
		const nowIso = new Date().toISOString();
		const expired = this.ctx.storage.sql
			.exec<{ runner_id: string }>("SELECT runner_id FROM leases WHERE expires_at <= ?", nowIso)
			.toArray();
		for (const row of expired) {
			this.ctx.storage.sql.exec("DELETE FROM leases WHERE runner_id = ?", row.runner_id);
			this.ctx.storage.sql.exec(
				"UPDATE runners SET status = CASE WHEN status = 'offline' THEN 'offline' ELSE 'online' END WHERE id = ?",
				row.runner_id,
			);
		}
		const staleThreshold = new Date(Date.now() - HEARTBEAT_STALE_MS).toISOString();
		const staleRunners = this.ctx.storage.sql
			.exec<{ id: string; name: string; heartbeat_at: string }>(
				"SELECT id, name, heartbeat_at FROM runners WHERE status != 'offline' AND heartbeat_at < ?",
				staleThreshold,
			)
			.toArray();
		for (const sr of staleRunners) {
			// Only mark offline if no live WebSocket exists and no recent in-memory heartbeat exists
			if (
				this.ctx.getWebSockets(sr.id).length === 0 &&
				this.resolveLiveHeartbeat(sr.id, sr.heartbeat_at) < staleThreshold
			) {
				const activeLease = this.ctx.storage.sql
					.exec<{
						lease_id: string;
						job_id: string;
						holder: string;
						feature_ref: string;
						project_id?: string | null;
					}>(
						"SELECT lease_id, job_id, holder, feature_ref, project_id FROM leases WHERE runner_id = ? LIMIT 1",
						sr.id,
					)
					.toArray()[0];
				this.liveHeartbeats.delete(sr.id);
				this.ctx.storage.sql.exec("DELETE FROM leases WHERE runner_id = ?", sr.id);
				this.ctx.storage.sql.exec("UPDATE runners SET status = 'offline' WHERE id = ?", sr.id);
				if (activeLease) {
					dropped.push({
						runnerId: sr.id,
						runnerName: sr.name,
						leaseId: activeLease.lease_id,
						jobId: activeLease.job_id,
						holder: activeLease.holder,
						featureRef: activeLease.feature_ref,
						projectId: activeLease.project_id ?? undefined,
						reason: "heartbeat_stale",
					});
				}
			}
		}
		return dropped;
	}

	private async notifyRunnerDropped(dropped: DroppedLeaseInfo): Promise<void> {
		console.warn(
			JSON.stringify({
				message: "runner.dropped",
				runnerId: dropped.runnerId,
				runnerName: dropped.runnerName,
				leaseId: dropped.leaseId,
				jobId: dropped.jobId,
				featureRef: dropped.featureRef,
				holder: dropped.holder,
				reason: dropped.reason,
			}),
		);

		let projectId = dropped.projectId?.trim() || "";
		if (!projectId && dropped.jobId.startsWith("job_run_")) {
			try {
				const runSummary = await this.env.RUN_DO.getByName(dropped.jobId.slice(4)).getSummary();
				if (runSummary?.projectId) {
					projectId = runSummary.projectId;
				}
			} catch {
				// Best-effort run lookup
			}
		}
		if (!projectId) {
			try {
				const row = await this.env.DB.prepare(
					"SELECT project_id FROM runs WHERE runner_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
				)
					.bind(dropped.runnerId)
					.first<{ project_id: string }>();
				if (row?.project_id) {
					projectId = row.project_id;
				}
			} catch {
				// Best-effort D1 lookup
			}
		}

		try {
			await this.env.DB.prepare(
				`INSERT INTO audit_log (id, project_id, actor, actor_role, action, target_type, target_id, payload_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
				.bind(
					`aud_${crypto.randomUUID().slice(0, 12)}`,
					projectId || null,
					"fleet-coordinator",
					"system",
					"runner.dropped",
					"runner",
					dropped.runnerId,
					JSON.stringify({
						runnerName: dropped.runnerName,
						leaseId: dropped.leaseId,
						jobId: dropped.jobId,
						featureRef: dropped.featureRef,
						holder: dropped.holder,
						reason: dropped.reason,
					}),
					new Date().toISOString(),
				)
				.run();
		} catch {
			// Best-effort audit persistence
		}

		if (!projectId) return;

		try {
			const domain = this.env.RUSUBAN_DOMAIN || "localhost";
			await this.env.PROJECT_DO.getByName(projectId).dispatchProjectNotification({
				eventType: "runner.dropped",
				title: `Runner dropped: ${dropped.runnerName || dropped.runnerId}`,
				summary: `Runner ${dropped.runnerId} went offline while holding lease ${dropped.leaseId} for ${dropped.featureRef} (job ${dropped.jobId}, reason: ${dropped.reason}).`,
				url: `https://${domain}/?project=${encodeURIComponent(projectId)}`,
				payload: {
					runnerId: dropped.runnerId,
					runnerName: dropped.runnerName,
					leaseId: dropped.leaseId,
					jobId: dropped.jobId,
					featureRef: dropped.featureRef,
					holder: dropped.holder,
					reason: dropped.reason,
				},
			});
		} catch {
			// Best-effort outbound notification
		}
	}

	private async scheduleNextAlarm(): Promise<void> {
		const next = this.ctx.storage.sql
			.exec<{ expires_at: string }>("SELECT expires_at FROM leases ORDER BY expires_at ASC LIMIT 1")
			.toArray()[0];
		if (next) {
			const at = Math.max(Date.now() + 1000, Date.parse(next.expires_at));
			await this.ctx.storage.setAlarm(at);
		}
	}

	override async alarm(): Promise<void> {
		const dropped = this.sweepExpiredLeasesSync();
		for (const item of dropped) {
			await this.notifyRunnerDropped(item);
		}
		const online = this.listRunners({ status: "online" });
		for (const r of online) {
			await this.promoteNextQueuedWaiter(r.id);
		}
		await this.scheduleNextAlarm();
	}

	private async authenticateRunnerWebSocket(request: Request): Promise<{
		ok: boolean;
		runnerId?: string;
		os?: RunnerOs;
		trust?: TrustMode;
		name?: string;
		tokenHash?: string;
		error?: string;
	}> {
		const authHeader = request.headers.get("Authorization");
		const url = new URL(request.url);
		const rawToken = authHeader?.startsWith("Bearer ")
			? authHeader.slice("Bearer ".length).trim()
			: (url.searchParams.get("token")?.trim() ?? "");

		if (!rawToken) {
			return { ok: false, error: "Missing runner authentication token" };
		}

		const candidateHash = await sha256Hex(rawToken);

		// 1. Check existing runner tokens using timing-safe comparison
		const runners = this.ctx.storage.sql
			.exec<{ id: string; os: RunnerOs; trust: TrustMode; name: string; token_hash: string }>(
				"SELECT id, os, trust, name, token_hash FROM runners",
			)
			.toArray();
		for (const r of runners) {
			if (await timingSafeEqualStrings(candidateHash, r.token_hash)) {
				return {
					ok: true,
					runnerId: r.id,
					os: r.os,
					trust: r.trust,
					name: r.name,
					tokenHash: r.token_hash,
				};
			}
		}

		// 2. Check unused, unexpired enroll_tokens using timing-safe comparison
		const nowIso = new Date().toISOString();
		const enrolls = this.ctx.storage.sql
			.exec<{
				id: string;
				token_hash: string;
				os: RunnerOs;
				trust: TrustMode;
				name: string | null;
				expires_at: string;
				used_at: string | null;
			}>("SELECT * FROM enroll_tokens WHERE used_at IS NULL AND expires_at > ?", nowIso)
			.toArray();
		for (const enr of enrolls) {
			if (await timingSafeEqualStrings(candidateHash, enr.token_hash)) {
				const runnerId =
					url.searchParams.get("runnerId")?.trim() ||
					`rn_${enr.os}_${crypto.randomUUID().slice(0, 8)}`;
				this.ctx.storage.sql.exec(
					"UPDATE enroll_tokens SET used_at = ?, used_by_runner_id = ? WHERE id = ?",
					nowIso,
					runnerId,
					enr.id,
				);
				return {
					ok: true,
					runnerId,
					os: enr.os,
					trust: enr.trust,
					name: enr.name ?? `${enr.os}-${runnerId.slice(-4)}`,
					tokenHash: enr.token_hash,
				};
			}
		}

		// 3. Check shared bootstrap secret if configured (for automated ephemeral VMs)
		if (this.env.RUNNER_BOOTSTRAP_SECRET) {
			if (await timingSafeEqualStrings(rawToken, this.env.RUNNER_BOOTSTRAP_SECRET)) {
				const rawOs = url.searchParams.get("os") ?? "linux";
				const rawTrust = url.searchParams.get("trust") ?? "ephemeral-vm";
				if (!VALID_RUNNER_OS.has(rawOs as RunnerOs)) {
					return { ok: false, error: `Invalid runner os parameter: ${rawOs}` };
				}
				if (!VALID_RUNNER_TRUST.has(rawTrust as TrustMode)) {
					return { ok: false, error: `Invalid runner trust parameter: ${rawTrust}` };
				}
				const osParam = rawOs as RunnerOs;
				const trustParam = rawTrust as TrustMode;
				const runnerId =
					url.searchParams.get("runnerId")?.trim() ||
					`rn_${osParam}_${crypto.randomUUID().slice(0, 8)}`;
				return {
					ok: true,
					runnerId,
					os: osParam,
					trust: trustParam,
					name: url.searchParams.get("name") ?? runnerId,
					tokenHash: candidateHash,
				};
			}
		}

		return { ok: false, error: "Invalid or expired runner token" };
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return Response.json({ error: "WebSocket upgrade required" }, { status: 426 });
		}

		const auth = await this.authenticateRunnerWebSocket(request);
		if (!auth.ok || !auth.runnerId) {
			return Response.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
		}

		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO runners (id, name, os, trust, os_control, token_hash, status, heartbeat_at, connected_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?)
			 ON CONFLICT(id) DO UPDATE SET status = 'online', heartbeat_at = excluded.heartbeat_at`,
			auth.runnerId,
			auth.name ?? auth.runnerId,
			auth.os ?? "linux",
			auth.trust ?? "ephemeral-vm",
			auth.trust === "personal" ? "standard" : "root-daemon",
			auth.tokenHash ?? "",
			now,
			now,
		);

		const pair = new WebSocketPair();
		const client = pair[0];
		const server = pair[1];
		this.ctx.acceptWebSocket(server, [auth.runnerId]);
		this.liveHeartbeats.set(auth.runnerId, now);
		const initialAttachment: RunnerSocketAttachment = {
			runnerId: auth.runnerId,
			heartbeatAt: now,
			lastSqlSyncMs: Date.now(),
		};
		server.serializeAttachment(initialAttachment);
		server.send(
			JSON.stringify({
				jsonrpc: "2.0",
				method: "cloud.welcome",
				params: { runnerId: auth.runnerId, connectedAt: now },
			}),
		);

		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message !== "string") return;
		const attachment = ws.deserializeAttachment() as RunnerSocketAttachment | null;
		const runnerId = attachment?.runnerId ?? this.ctx.getTags(ws)[0];
		if (!runnerId) return;

		let msg: {
			jsonrpc?: string;
			id?: string | number;
			method?: string;
			params?: Record<string, unknown>;
			result?: unknown;
			error?: { code?: number; message?: string };
		};
		try {
			msg = JSON.parse(message) as typeof msg;
		} catch {
			return;
		}

		// Handle JSON-RPC response to cloud-initiated RPC
		if (msg.id !== undefined && msg.method === undefined) {
			if (typeof msg.id === "string" && msg.id.startsWith("rpc_acp_")) {
				const binding = this.ctx.storage.sql
					.exec<{ run_id: string; project_id: string; lease_id: string }>(
						"SELECT run_id,project_id,lease_id FROM acp_dispatches WHERE rpc_id = ? AND runner_id = ?",
						msg.id,
						runnerId,
					)
					.toArray()[0];
				if (!binding) return;
				const reply = msg.result as Record<string, unknown> | undefined;
				const active = this.getRunner(runnerId)?.lease;
				let outcome: "end_turn" | "cancelled" | "rpc_error" | "incomplete" | "lease_lost" =
					"incomplete";
				if (active?.id !== binding.lease_id || active.projectId !== binding.project_id) {
					outcome = "lease_lost";
				} else if (msg.error !== undefined) {
					outcome = "rpc_error";
				} else if (msg.jsonrpc === "2.0" && reply?.runId === binding.run_id) {
					if (reply.cancelled === true || reply.stopReason === "cancelled") {
						outcome = "cancelled";
					} else if (
						reply.ok === true &&
						reply.stopReason === "end_turn" &&
						(reply.cancelled === undefined || reply.cancelled === false)
					) {
						outcome = "end_turn";
					}
				}
				await this.env.RUN_DO.getByName(binding.run_id).settleAcp({
					runId: binding.run_id,
					runnerId,
					projectId: binding.project_id,
					outcome,
				});
				this.ctx.storage.sql.exec("DELETE FROM acp_dispatches WHERE rpc_id = ?", msg.id);
				return;
			}
			const waiter = this.pendingRpcWaiters.get(String(msg.id));
			if (waiter) {
				this.pendingRpcWaiters.delete(String(msg.id));
				if (msg.error) {
					waiter.reject(new Error(msg.error.message ?? "Runner RPC error"));
				} else {
					waiter.resolve(msg.result);
				}
			}
			return;
		}

		const now = new Date().toISOString();
		if (msg.method === "runner.hello" && msg.params) {
			const p = msg.params;
			const hwObj =
				p.hardware && typeof p.hardware === "object" && !Array.isArray(p.hardware)
					? (p.hardware as Record<string, unknown>)
					: null;
			const osVersion =
				typeof p.osVersion === "string"
					? p.osVersion
					: typeof hwObj?.osVersion === "string"
						? hwObj.osVersion
						: null;
			const tccReady =
				typeof p.tccReady === "boolean"
					? p.tccReady
						? 1
						: 0
					: typeof hwObj?.tccReady === "boolean"
						? hwObj.tccReady
							? 1
							: 0
						: null;
			const hardwareStr =
				typeof p.hardware === "string" ? p.hardware : hwObj ? JSON.stringify(hwObj) : null;
			const vncUrl =
				typeof p.vncUrl === "string"
					? p.vncUrl
					: typeof p.vncAccessUrl === "string"
						? p.vncAccessUrl
						: null;
			// Never allow runner.hello to self-escalate trust or os_control on a personal runner
			const safeOsControl =
				p.osControl === "root-daemon" || p.osControl === "standard" ? p.osControl : null;
			const capsJson = Array.isArray(p.capabilities) ? JSON.stringify(p.capabilities) : null;
			this.ctx.storage.sql.exec(
				`UPDATE runners SET
				   name = COALESCE(?, name),
				   os = COALESCE(?, os),
				   os_version = COALESCE(?, os_version),
				   arch = COALESCE(?, arch),
				   os_control = CASE WHEN trust = 'personal' THEN 'standard' ELSE COALESCE(?, os_control) END,
				   capabilities_json = COALESCE(?, capabilities_json),
				   hardware = COALESCE(?, hardware),
				   tcc_ready = COALESCE(?, tcc_ready),
				   vnc_url = COALESCE(?, vnc_url),
				   status = CASE WHEN EXISTS(SELECT 1 FROM leases WHERE runner_id = ?) THEN 'busy' ELSE 'online' END,
				   heartbeat_at = ?
				 WHERE id = ?`,
				typeof p.name === "string" ? p.name : null,
				typeof p.os === "string" && VALID_RUNNER_OS.has(p.os as RunnerOs) ? p.os : null,
				osVersion,
				typeof p.arch === "string" ? p.arch : null,
				safeOsControl,
				capsJson,
				hardwareStr,
				tccReady,
				vncUrl,
				runnerId,
				now,
				runnerId,
			);
			this.liveHeartbeats.set(runnerId, now);
			ws.serializeAttachment({
				runnerId,
				heartbeatAt: now,
				lastCapsJson: capsJson ?? attachment?.lastCapsJson ?? null,
				lastTccReady: tccReady ?? attachment?.lastTccReady ?? null,
				lastVncUrl: vncUrl ?? attachment?.lastVncUrl ?? null,
				lastSqlSyncMs: Date.now(),
			} satisfies RunnerSocketAttachment);
			if (msg.id !== undefined) {
				ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, runnerId } }));
			}
			return;
		}

		if (
			(msg.method === "acp.event" || msg.method === "job.event" || msg.method === "run.progress") &&
			msg.params
		) {
			const runId = typeof msg.params.runId === "string" ? msg.params.runId : "";
			if (runId) {
				let eventType =
					msg.method === "run.progress"
						? "run.progress"
						: typeof msg.params.eventType === "string"
							? msg.params.eventType
							: msg.method;
				if (msg.method !== "run.progress" && eventType.startsWith("run.")) eventType = msg.method;
				const payload =
					eventType === "session/launcher-return"
						? { runId, payload: launcherMetrics(msg.params.payload) }
						: msg.params;
				await this.env.RUN_DO.getByName(runId).appendRunnerEvent(
					runnerId,
					eventType,
					JSON.stringify(payload),
				);
			}
			if (msg.id !== undefined) {
				ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
			}
			return;
		}

		if (msg.method === "runner.heartbeat") {
			const p = msg.params ?? {};
			const nowMs = Date.now();
			const capsJson = Array.isArray(p.capabilities) ? JSON.stringify(p.capabilities) : null;
			const tccReady = typeof p.tccReady === "boolean" ? (p.tccReady ? 1 : 0) : null;
			const vncUrl =
				typeof p.vncUrl === "string"
					? p.vncUrl
					: typeof p.vncAccessUrl === "string"
						? p.vncAccessUrl
						: null;

			this.liveHeartbeats.set(runnerId, now);
			const metadataChanged =
				(capsJson !== null && capsJson !== attachment?.lastCapsJson) ||
				(tccReady !== null && tccReady !== attachment?.lastTccReady) ||
				(vncUrl !== null && vncUrl !== attachment?.lastVncUrl);
			const syncDue =
				!attachment?.lastSqlSyncMs ||
				nowMs - attachment.lastSqlSyncMs >= HEARTBEAT_SQL_SYNC_INTERVAL_MS;

			let nextSyncMs = attachment?.lastSqlSyncMs ?? nowMs;
			if (metadataChanged || syncDue) {
				this.ctx.storage.sql.exec(
					`UPDATE runners SET
					   heartbeat_at = ?,
					   capabilities_json = COALESCE(?, capabilities_json),
					   tcc_ready = COALESCE(?, tcc_ready),
					   vnc_url = COALESCE(?, vnc_url)
					 WHERE id = ?`,
					now,
					capsJson,
					tccReady,
					vncUrl,
					runnerId,
				);
				nextSyncMs = nowMs;
			}

			ws.serializeAttachment({
				runnerId,
				heartbeatAt: now,
				lastCapsJson: capsJson ?? attachment?.lastCapsJson ?? null,
				lastTccReady: tccReady ?? attachment?.lastTccReady ?? null,
				lastVncUrl: vncUrl ?? attachment?.lastVncUrl ?? null,
				lastSqlSyncMs: nextSyncMs,
			} satisfies RunnerSocketAttachment);

			if (msg.id !== undefined) {
				ws.send(
					JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, serverTime: now } }),
				);
			}
		}
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		await this.handleRunnerDisconnect(ws);
		try {
			ws.close(code, reason);
		} catch {
			// Already closed
		}
	}

	override async webSocketError(ws: WebSocket): Promise<void> {
		await this.handleRunnerDisconnect(ws);
	}

	private async handleRunnerDisconnect(ws: WebSocket): Promise<void> {
		const attachment = ws.deserializeAttachment() as RunnerSocketAttachment | null;
		const runnerId = attachment?.runnerId ?? this.ctx.getTags(ws)[0];
		if (!runnerId) return;

		// Ignore stale socket closes if a newer WebSocket for the same runner is already connected
		const otherSockets = this.ctx.getWebSockets(runnerId).filter((s) => s !== ws);
		if (otherSockets.length > 0) return;

		const lastHb = this.liveHeartbeats.get(runnerId) ?? attachment?.heartbeatAt;
		this.liveHeartbeats.delete(runnerId);

		const activeLease = this.ctx.storage.sql
			.exec<{
				lease_id: string;
				job_id: string;
				holder: string;
				feature_ref: string;
				project_id?: string | null;
			}>(
				"SELECT lease_id, job_id, holder, feature_ref, project_id FROM leases WHERE runner_id = ? LIMIT 1",
				runnerId,
			)
			.toArray()[0];
		const runnerRow = this.ctx.storage.sql
			.exec<{ name: string }>("SELECT name FROM runners WHERE id = ? LIMIT 1", runnerId)
			.toArray()[0];

		// Disconnect expiry: mark offline and immediately release any active lease held on this runner
		this.ctx.storage.sql.exec("DELETE FROM leases WHERE runner_id = ?", runnerId);
		if (lastHb) {
			this.ctx.storage.sql.exec(
				"UPDATE runners SET status = 'offline', heartbeat_at = ? WHERE id = ?",
				lastHb,
				runnerId,
			);
		} else {
			this.ctx.storage.sql.exec("UPDATE runners SET status = 'offline' WHERE id = ?", runnerId);
		}

		if (activeLease) {
			await this.notifyRunnerDropped({
				runnerId,
				runnerName: runnerRow?.name ?? runnerId,
				leaseId: activeLease.lease_id,
				jobId: activeLease.job_id,
				holder: activeLease.holder,
				featureRef: activeLease.feature_ref,
				projectId: activeLease.project_id ?? undefined,
				reason: "websocket_closed",
			});
		}
	}
}
