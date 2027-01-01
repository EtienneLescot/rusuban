import { DurableObject } from "cloudflare:workers";
import type { CloudEnv } from "../types/env.js";

export type RpcJsonLeaf = string | number | boolean | null | undefined;
export type RpcJsonObject = Record<
	string,
	RpcJsonLeaf | RpcJsonLeaf[] | Record<string, RpcJsonLeaf>
>;

export type RunStatus = "queued" | "running" | "PASS" | "WARN" | "FAIL" | "STALLED" | "cancelled";

export const TERMINAL_RUN_STATUSES = new Set<RunStatus>([
	"PASS",
	"WARN",
	"FAIL",
	"STALLED",
	"cancelled",
]);

export const DEFAULT_STALL_TIMEOUT_SEC = 300;
const MIN_WAIT_TIMEOUT_MS = 500;
const MAX_WAIT_TIMEOUT_MS = 25_000;

export interface RunSummary {
	id: string;
	projectId: string;
	featureRef: string;
	runnerId?: string;
	engine: "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";
	title: string;
	status: RunStatus;
	satisfactionScore?: number;
	durationSec: number;
	summary: RpcJsonObject;
	startedAt: string;
	finishedAt?: string;
	stallTimeoutSec: number;
	autoCancelOnStall: boolean;
	lastActivityAt: string;
}

export interface RunEventRecord {
	seq: number;
	eventType: string;
	payload: RpcJsonObject;
	createdAt: string;
}

export interface WaitForEventResult {
	woke: boolean;
	timedOut: boolean;
	terminal: boolean;
	summary: RunSummary | null;
	events: RunEventRecord[];
	latestSeq: number;
}

/**
 * RunDO (sharded one per run via `env.RUN_DO.getByName(runId)`):
 * - Streams live ACP/QA events via WebSocket Hibernation or SSE and persists run summaries.
 * - Enforces a stall watchdog via Durable Object alarms (zero polling).
 * - Supports reactive `waitForEvent` backed purely by in-memory Promise resolvers woken
 *   immediately by `appendEvent`, `completeRun`, `cancelRun`, and `alarm()`.
 */
export class RunDO extends DurableObject<CloudEnv> {
	private eventWaiters = new Set<() => void>();
	private keyedWaiters = new Map<string, () => void>();

	constructor(ctx: DurableObjectState, env: CloudEnv) {
		super(ctx, env);
		this.ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS run_meta (
					id TEXT PRIMARY KEY,
					project_id TEXT NOT NULL,
					feature_ref TEXT NOT NULL,
					runner_id TEXT,
					engine TEXT NOT NULL,
					title TEXT NOT NULL,
					status TEXT NOT NULL,
					satisfaction_score REAL,
					duration_sec REAL NOT NULL DEFAULT 0,
					summary_json TEXT NOT NULL DEFAULT '{}',
					started_at TEXT NOT NULL,
					finished_at TEXT,
					stall_timeout_sec INTEGER NOT NULL DEFAULT 300,
					auto_cancel_on_stall INTEGER NOT NULL DEFAULT 1,
					last_activity_at TEXT
				);
				CREATE TABLE IF NOT EXISTS run_events (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					event_type TEXT NOT NULL,
					payload_json TEXT NOT NULL,
					created_at TEXT NOT NULL
				);
			`);
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE run_meta ADD COLUMN stall_timeout_sec INTEGER NOT NULL DEFAULT 300",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE run_meta ADD COLUMN auto_cancel_on_stall INTEGER NOT NULL DEFAULT 1",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec("ALTER TABLE run_meta ADD COLUMN last_activity_at TEXT");
			} catch {
				// Column already exists on upgraded DO instances
			}
		});
	}

	private wakeAllWaiters(): void {
		if (this.eventWaiters.size === 0) return;
		const waiters = Array.from(this.eventWaiters);
		this.eventWaiters.clear();
		this.keyedWaiters.clear();
		for (const wake of waiters) {
			wake();
		}
	}

	private buildRunUrl(projectId: string, runId: string): string {
		const domain = this.env.RUSUBAN_DOMAIN || "localhost";
		return `https://${domain}/?project=${encodeURIComponent(projectId)}&run=${encodeURIComponent(runId)}`;
	}

	async initRun(
		input: Omit<
			RunSummary,
			| "durationSec"
			| "summary"
			| "startedAt"
			| "stallTimeoutSec"
			| "autoCancelOnStall"
			| "lastActivityAt"
		> & {
			summary?: RpcJsonObject;
			stallTimeoutSec?: number;
			autoCancelOnStall?: boolean;
		},
	): Promise<RunSummary> {
		const now = new Date().toISOString();
		const summaryJson = JSON.stringify(input.summary ?? {});
		const stallTimeoutSec = Math.max(
			1,
			Math.min(86_400, Math.floor(input.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC)),
		);
		const autoCancelOnStall = input.autoCancelOnStall === false ? 0 : 1;

		this.ctx.storage.sql.exec(
			`INSERT INTO run_meta (
				id, project_id, feature_ref, runner_id, engine, title, status, satisfaction_score,
				duration_sec, summary_json, started_at, stall_timeout_sec, auto_cancel_on_stall, last_activity_at
			)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   status = excluded.status,
			   runner_id = COALESCE(excluded.runner_id, run_meta.runner_id),
			   title = excluded.title,
			   stall_timeout_sec = excluded.stall_timeout_sec,
			   auto_cancel_on_stall = excluded.auto_cancel_on_stall,
			   last_activity_at = excluded.last_activity_at`,
			input.id,
			input.projectId,
			input.featureRef,
			input.runnerId ?? null,
			input.engine,
			input.title,
			input.status,
			input.satisfactionScore ?? null,
			summaryJson,
			now,
			stallTimeoutSec,
			autoCancelOnStall,
			now,
		);
		const meta = this.getSummary();
		if (!meta) {
			throw new Error(`Run ${input.id} missing after init`);
		}
		if (meta.status === "running" || meta.status === "queued") {
			await this.ctx.storage.setAlarm(Date.now() + stallTimeoutSec * 1000);
		}
		await this.persistToD1(meta);
		return meta;
	}

	async appendEvent(
		eventType: string,
		payload: RpcJsonObject | string,
		options?: { skipAlarmReset?: boolean; preserveLastActivity?: boolean },
	): Promise<RunEventRecord> {
		const normalizedPayload: RpcJsonObject =
			typeof payload === "string" ? (JSON.parse(payload) as RpcJsonObject) : payload;
		const now = new Date().toISOString();
		const row = this.ctx.storage.sql
			.exec<{ seq: number }>(
				"INSERT INTO run_events (event_type, payload_json, created_at) VALUES (?, ?, ?) RETURNING seq",
				eventType,
				JSON.stringify(normalizedPayload),
				now,
			)
			.one();

		let shouldRescheduleMs: number | null = null;
		if (!options?.preserveLastActivity) {
			this.ctx.storage.sql.exec("UPDATE run_meta SET last_activity_at = ?", now);
		}
		if (!options?.skipAlarmReset) {
			const metaRow = this.ctx.storage.sql
				.exec<{ status: RunStatus; stall_timeout_sec: number }>(
					"SELECT status, stall_timeout_sec FROM run_meta LIMIT 1",
				)
				.toArray()[0];
			if (metaRow && metaRow.status === "running") {
				const timeoutSec = Math.max(1, metaRow.stall_timeout_sec || DEFAULT_STALL_TIMEOUT_SEC);
				shouldRescheduleMs = Date.now() + timeoutSec * 1000;
			}
		}

		if (shouldRescheduleMs !== null) {
			await this.ctx.storage.setAlarm(shouldRescheduleMs);
		}

		const record: RunEventRecord = {
			seq: row.seq,
			eventType,
			payload: normalizedPayload,
			createdAt: now,
		};
		const frame = JSON.stringify({ type: "run.event", event: record });
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(frame);
			} catch {
				// Ignore closed socket
			}
		}
		this.wakeAllWaiters();
		return record;
	}

	/** Accept only the first correlated terminal result for this active ACP turn. */
	async settleAcp(input: {
		runId: string;
		runnerId: string;
		projectId: string;
		outcome:
			| "end_turn"
			| "cancelled"
			| "dispatch_failed"
			| "rpc_error"
			| "incomplete"
			| "lease_lost";
	}): Promise<void> {
		const current = this.getSummary();
		if (
			current?.engine !== "acp" ||
			current.status !== "running" ||
			current.id !== input.runId ||
			current.runnerId !== input.runnerId ||
			current.projectId !== input.projectId
		)
			return;
		// Both terminal writers set status synchronously before their first await.
		if (input.outcome === "cancelled") {
			await this.cancelRun("runner_cancelled");
			return;
		}
		await this.completeRun({
			status: input.outcome === "end_turn" ? "PASS" : "FAIL",
			durationSec: Math.max(0, (Date.now() - Date.parse(current.startedAt)) / 1000),
			summary: { outcome: input.outcome },
		});
	}

	async appendRunnerEvent(runnerId: string, type: string, json: string): Promise<void> {
		const current = this.getSummary();
		if (
			current?.engine === "acp" &&
			((current.runnerId && current.runnerId !== runnerId) || current.status !== "running")
		)
			return;
		await this.appendEvent(type, json);
	}

	async completeRun(input: {
		status: "PASS" | "WARN" | "FAIL" | "cancelled";
		satisfactionScore?: number;
		durationSec: number;
		summary?: RpcJsonObject;
	}): Promise<RunSummary | null> {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`UPDATE run_meta
			 SET status = ?, satisfaction_score = COALESCE(?, satisfaction_score),
			     duration_sec = ?, summary_json = COALESCE(?, summary_json),
			     finished_at = ?, last_activity_at = ?`,
			input.status,
			input.satisfactionScore ?? null,
			input.durationSec,
			input.summary ? JSON.stringify(input.summary) : null,
			now,
			now,
		);
		await this.ctx.storage.deleteAlarm();
		const meta = this.getSummary();
		if (meta) {
			await this.appendEvent(
				"run.completed",
				{
					status: meta.status,
					durationSec: meta.durationSec,
					satisfactionScore: meta.satisfactionScore,
				},
				{ skipAlarmReset: true },
			);
			await this.persistToD1(meta);
			this.wakeAllWaiters();

			if (meta.status === "PASS" || meta.status === "WARN" || meta.status === "FAIL") {
				const eventType = meta.status === "FAIL" ? "run.failed" : "run.completed";
				try {
					await this.env.PROJECT_DO.getByName(meta.projectId).dispatchProjectNotification({
						eventType,
						title:
							meta.status === "FAIL"
								? `Run failed: ${meta.title}`
								: `Run completed (${meta.status}): ${meta.title}`,
						summary: `Run ${meta.id} (${meta.featureRef}) finished with status ${meta.status} in ${meta.durationSec.toFixed(1)}s.`,
						url: this.buildRunUrl(meta.projectId, meta.id),
						payload: {
							runId: meta.id,
							featureRef: meta.featureRef,
							status: meta.status,
							engine: meta.engine,
							durationSec: meta.durationSec,
							...(meta.runnerId ? { runnerId: meta.runnerId } : {}),
							...(meta.satisfactionScore !== undefined
								? { satisfactionScore: meta.satisfactionScore }
								: {}),
						},
					});
				} catch {
					// Best-effort outbound notification
				}
			}
		}
		return meta;
	}

	async cancelRun(reason?: string): Promise<RunSummary | null> {
		const existing = this.getSummary();
		if (!existing) return null;
		if (TERMINAL_RUN_STATUSES.has(existing.status) && existing.status !== "STALLED") {
			return existing;
		}
		const nowMs = Date.now();
		const now = new Date(nowMs).toISOString();
		const startedMs = Date.parse(existing.startedAt);
		const computedDuration = Number.isFinite(startedMs)
			? Math.max(0, Math.round(((nowMs - startedMs) / 1000) * 10) / 10)
			: existing.durationSec;
		const nextSummary: RpcJsonObject = {
			...existing.summary,
			...(reason ? { cancelReason: reason } : {}),
		};

		this.ctx.storage.sql.exec(
			`UPDATE run_meta
			 SET status = 'cancelled', duration_sec = ?, summary_json = ?, finished_at = ?, last_activity_at = ?`,
			computedDuration,
			JSON.stringify(nextSummary),
			now,
			now,
		);
		await this.ctx.storage.deleteAlarm();
		const meta = this.getSummary();
		if (meta) {
			await this.appendEvent(
				"run.cancelled",
				{
					reason: reason ?? "cancelled",
					runnerId: meta.runnerId ?? null,
				},
				{ skipAlarmReset: true },
			);
			await this.persistToD1(meta);
			this.wakeAllWaiters();
		}
		return meta;
	}

	/**
	 * Reactive long-poll RPC backed purely by in-memory Promise resolvers.
	 * Zero polling loops and zero SQLite reads while parked; wakes immediately when
	 * `appendEvent`, `completeRun`, `cancelRun`, or `alarm()` fires.
	 */
	async waitForEvent(
		afterSeq = 0,
		timeoutMs = 20_000,
		waiterId?: string,
	): Promise<WaitForEventResult> {
		const clampedTimeoutMs = Math.max(
			MIN_WAIT_TIMEOUT_MS,
			Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(timeoutMs)),
		);

		const readSnapshot = () => {
			const summary = this.getSummary();
			const events = this.listEvents(afterSeq, 50);
			const terminal = summary !== null && TERMINAL_RUN_STATUSES.has(summary.status);
			const latestSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? afterSeq) : afterSeq;
			return { summary, events, terminal, latestSeq };
		};

		const initial = readSnapshot();
		if (initial.terminal || initial.events.length > 0) {
			return {
				woke: true,
				timedOut: false,
				...initial,
			};
		}

		const timedOut = await new Promise<boolean>((resolve) => {
			let settled = false;
			const cleanup = () => {
				clearTimeout(timer);
				this.eventWaiters.delete(onWake);
				if (waiterId && this.keyedWaiters.get(waiterId) === onWake) {
					this.keyedWaiters.delete(waiterId);
				}
			};
			const onWake = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(false);
			};
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(true);
			}, clampedTimeoutMs);
			this.eventWaiters.add(onWake);
			if (waiterId) {
				this.keyedWaiters.set(waiterId, onWake);
			}
		});

		const final = readSnapshot();
		const hasUpdate = final.terminal || final.events.length > 0;
		return {
			woke: hasUpdate,
			timedOut: timedOut && !hasUpdate,
			...final,
		};
	}

	/**
	 * Cancels an in-flight `waitForEvent` waiter when a sibling run wins a `Promise.race`.
	 */
	cancelWaiter(waiterId: string): void {
		const wake = this.keyedWaiters.get(waiterId);
		if (wake) {
			wake();
		}
	}

	override async alarm(): Promise<void> {
		const meta = this.getSummary();
		if (meta?.status !== "running") {
			return;
		}

		const nowMs = Date.now();
		const lastActivityMs = Date.parse(meta.lastActivityAt || meta.startedAt);
		const thresholdMs = Math.max(1, meta.stallTimeoutSec) * 1000;
		const elapsedMs = Number.isFinite(lastActivityMs) ? nowMs - lastActivityMs : thresholdMs;

		if (elapsedMs < thresholdMs) {
			const remainingMs = Math.max(100, thresholdMs - elapsedMs);
			await this.ctx.storage.setAlarm(nowMs + remainingMs);
			return;
		}

		const nowIso = new Date(nowMs).toISOString();
		const startedMs = Date.parse(meta.startedAt);
		const computedDuration = Number.isFinite(startedMs)
			? Math.max(0, Math.round(((nowMs - startedMs) / 1000) * 10) / 10)
			: meta.durationSec;
		const nextSummary: RpcJsonObject = {
			...meta.summary,
			reason: `No progress event for ${meta.stallTimeoutSec}s (last activity ${meta.lastActivityAt})`,
			stallTimeoutSec: meta.stallTimeoutSec,
			lastActivityAt: meta.lastActivityAt,
		};

		this.ctx.storage.sql.exec(
			`UPDATE run_meta
			 SET status = 'STALLED', finished_at = ?, duration_sec = ?, summary_json = ?`,
			nowIso,
			computedDuration,
			JSON.stringify(nextSummary),
		);

		const stalledMeta = this.getSummary();
		await this.appendEvent(
			"run.stalled",
			{
				runnerId: meta.runnerId ?? null,
				stallTimeoutSec: meta.stallTimeoutSec,
				lastActivityAt: meta.lastActivityAt,
			},
			{ skipAlarmReset: true, preserveLastActivity: true },
		);
		if (stalledMeta) {
			await this.persistToD1(stalledMeta);
		}
		this.wakeAllWaiters();

		if (meta.runnerId && meta.autoCancelOnStall) {
			try {
				await this.env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
					runnerId: meta.runnerId,
					method: "acp.cancel",
					params: { runId: meta.id, reason: "stall_timeout" },
					timeoutMs: 5_000,
				});
			} catch {
				// Best-effort cancellation on runner
			}
		}

		try {
			await this.env.PROJECT_DO.getByName(meta.projectId).dispatchProjectNotification({
				eventType: "run.stalled",
				title: `Run stalled: ${meta.title}`,
				summary: `Run ${meta.id} (${meta.featureRef}) had no activity for ${meta.stallTimeoutSec}s (last activity ${meta.lastActivityAt}).`,
				url: this.buildRunUrl(meta.projectId, meta.id),
				payload: {
					runId: meta.id,
					featureRef: meta.featureRef,
					status: "STALLED",
					runnerId: meta.runnerId ?? null,
					stallTimeoutSec: meta.stallTimeoutSec,
					lastActivityAt: meta.lastActivityAt,
				},
			});
		} catch {
			// Best-effort outbound notification
		}
	}

	getSummary(): RunSummary | null {
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				project_id: string;
				feature_ref: string;
				runner_id: string | null;
				engine: RunSummary["engine"];
				title: string;
				status: RunStatus;
				satisfaction_score: number | null;
				duration_sec: number;
				summary_json: string;
				started_at: string;
				finished_at: string | null;
				stall_timeout_sec: number | null;
				auto_cancel_on_stall: number | null;
				last_activity_at: string | null;
			}>("SELECT * FROM run_meta LIMIT 1")
			.toArray();
		const row = rows[0];
		if (!row) return null;
		return {
			id: row.id,
			projectId: row.project_id,
			featureRef: row.feature_ref,
			runnerId: row.runner_id ?? undefined,
			engine: row.engine,
			title: row.title,
			status: row.status,
			satisfactionScore: row.satisfaction_score ?? undefined,
			durationSec: row.duration_sec,
			summary: JSON.parse(row.summary_json) as RpcJsonObject,
			startedAt: row.started_at,
			finishedAt: row.finished_at ?? undefined,
			stallTimeoutSec: row.stall_timeout_sec ?? DEFAULT_STALL_TIMEOUT_SEC,
			autoCancelOnStall: (row.auto_cancel_on_stall ?? 1) === 1,
			lastActivityAt: row.last_activity_at ?? row.started_at,
		};
	}

	listEvents(afterSeq = 0, limit = 200): RunEventRecord[] {
		const rows = this.ctx.storage.sql
			.exec<{ seq: number; event_type: string; payload_json: string; created_at: string }>(
				"SELECT seq, event_type, payload_json, created_at FROM run_events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
				afterSeq,
				limit,
			)
			.toArray();
		return rows.map((r) => ({
			seq: r.seq,
			eventType: r.event_type,
			payload: JSON.parse(r.payload_json) as RpcJsonObject,
			createdAt: r.created_at,
		}));
	}

	private async persistToD1(meta: RunSummary): Promise<void> {
		try {
			await this.env.PROJECT_DO.getByName(meta.projectId).upsertRunSummary({
				id: meta.id,
				featureRef: meta.featureRef,
				...(meta.runnerId ? { runnerId: meta.runnerId } : {}),
				engine: meta.engine,
				title: meta.title,
				status: meta.status,
				...(meta.satisfactionScore !== undefined
					? { satisfactionScore: meta.satisfactionScore }
					: {}),
				durationSec: meta.durationSec,
				summary: meta.summary,
				startedAt: meta.startedAt,
				...(meta.finishedAt ? { finishedAt: meta.finishedAt } : {}),
			});
		} catch {
			// Best-effort ProjectDO run index sync
		}
		try {
			await this.env.DB.prepare(
				`INSERT INTO runs (id, project_id, feature_ref, runner_id, engine, title, status, satisfaction_score, duration_sec, summary_json, started_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   status = excluded.status,
				   satisfaction_score = excluded.satisfaction_score,
				   duration_sec = excluded.duration_sec,
				   summary_json = excluded.summary_json,
				   finished_at = excluded.finished_at`,
			)
				.bind(
					meta.id,
					meta.projectId,
					meta.featureRef,
					meta.runnerId ?? null,
					meta.engine,
					meta.title,
					meta.status,
					meta.satisfactionScore ?? null,
					meta.durationSec,
					JSON.stringify(meta.summary),
					meta.startedAt,
					meta.finishedAt ?? null,
				)
				.run();
		} catch {
			// Best-effort D1 sync; DO SQLite remains source of truth
		}
	}

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.headers.get("Upgrade") === "websocket") {
			const pair = new WebSocketPair();
			const client = pair[0];
			const server = pair[1];
			this.ctx.acceptWebSocket(server);
			const sinceSeq = Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0;
			const backlog = this.listEvents(sinceSeq, 100);
			server.send(
				JSON.stringify({ type: "run.backlog", summary: this.getSummary(), events: backlog }),
			);
			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname.endsWith("/events")) {
			const sinceSeq = Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0;
			const events = this.listEvents(sinceSeq, 200);
			const encoder = new TextEncoder();
			const stream = new ReadableStream({
				start(controller) {
					for (const ev of events) {
						controller.enqueue(
							encoder.encode(
								`id: ${ev.seq}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev)}\n\n`,
							),
						);
					}
					controller.close();
				},
			});
			return new Response(stream, {
				headers: {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-cache",
				},
			});
		}

		return Response.json({ summary: this.getSummary(), events: this.listEvents() });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message === "string" && message === "ping") {
			ws.send("pong");
		}
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		ws.close(code, reason);
	}
}
