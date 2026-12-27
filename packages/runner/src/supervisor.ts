import os from "node:os";
import { AcpLauncher } from "./acp-launcher.js";
import type { ExecFn } from "./capabilities.js";
import { DEFAULT_KILL_GRACE_MS, defaultExec, detectCapabilities } from "./capabilities.js";
import { signRunnerPayload } from "./crypto.js";
import { resetEnv } from "./env-reset.js";
import { type FetchLike, installBuild } from "./installer.js";
import { defaultIpcEndpoint, IpcClient } from "./ipc.js";
import { performOtaUpdate } from "./ota.js";
import {
	type AcpStartParams,
	createWireError,
	createWireNotification,
	createWireSuccess,
	type InstallBuildParams,
	type JsonRpcId,
	type OsControlMode,
	type OtaUpdateParams,
	type ResetEnvParams,
	type RunnerCapabilities,
	type RunnerToolName,
	type RunProgressParams,
	type SupervisorExecParams,
	safeParseWireMessage,
	type TrustMode,
	type VncTunnelParams,
} from "./protocol-bridge.js";
import { runRefractCapture } from "./refract-runner.js";
import { assertRootControlAllowed } from "./trust.js";
import { VncTunnelManager } from "./vnc-tunnel.js";

const DEFAULT_PROGRESS_THROTTLE_MS = 5_000;
const TERMINAL_PROGRESS_PHASES = new Set(["completed", "failed", "cancelled"]);
const NOTIFICATION_CAPABLE_METHODS = new Set(["acp.cancel", "job.abort"]);

export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(
		type: "close",
		listener: (event: { code?: number; reason?: string }) => void,
	): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (
	url: string,
	options?: { headers?: Record<string, string> },
) => WebSocketLike;

export interface SupervisorConfig {
	coordinatorWssUrl: string;
	runnerId?: string;
	runnerName: string;
	runnerToken: string;
	runnerSecret?: string;
	trust: TrustMode;
	osControl?: OsControlMode;
	otaPublicKeyPem?: string;
	otaExpectedTeamId?: string;
	allowDevAdhocOta?: boolean;
	runnerVersion?: string;
	ipcEndpoint?: string;
	heartbeatIntervalMs?: number;
	progressThrottleMs?: number;
	cancelGraceMs?: number;
	reconnectBaseMs?: number;
	reconnectMaxMs?: number;
	exec?: ExecFn;
	fetch?: FetchLike;
	webSocketFactory?: WebSocketFactory;
	ipcClient?: IpcClient;
	acpLauncher?: AcpLauncher;
	vncTunnel?: VncTunnelManager;
}

interface ActiveSupervisorRun {
	runId: string;
	projectId?: string;
	leaseId?: string;
	kind: "acp" | "refract" | "e2e-computer-use" | "other";
	abortController: AbortController;
	cancelled: boolean;
}

interface RunProgressThrottleState {
	lastSentAt: number;
	lastPhase: string;
	pending?: RunProgressParams;
	timer: ReturnType<typeof setTimeout> | null;
}

function defaultWebSocketFactory(
	url: string,
	options?: { headers?: Record<string, string> },
): WebSocketLike {
	// Node 22+ exposes global WebSocket (undici supports headers via 2nd arg or query/auth)
	const WS = globalThis.WebSocket as unknown as new (
		url: string,
		protocolsOrOptions?: unknown,
	) => WebSocketLike;
	return new WS(url, options);
}

function capabilitiesToTags(caps: RunnerCapabilities): string[] {
	const tags: string[] = [];
	if (caps.display.available) tags.push("display", "desktop-qa");
	if (caps.webcam.available) tags.push("webcam");
	if (caps.mic.available) tags.push("mic");
	if (caps.gpu.length > 0) tags.push("gpu");
	if (caps.tools.refract.available) tags.push("refract");
	if (caps.tools.ffmpeg.available) tags.push("ffmpeg");
	if (caps.tools["cua-driver"].available) tags.push("cua-driver");
	if (caps.tools.tart.available) tags.push("tart");
	if (caps.tools.codex.available) tags.push("acp-codex");
	if (caps.tools.claude.available) tags.push("acp-claude");
	if (caps.tools.antigravity.available) tags.push("acp-antigravity");
	if (caps.tools.opencode.available) tags.push("acp-opencode");
	if (caps.tools.cloudflared.available) tags.push("cloudflared");
	return tags;
}

function availableToolNames(caps: RunnerCapabilities): string[] {
	return (Object.keys(caps.tools) as RunnerToolName[]).filter((k) => caps.tools[k].available);
}

export class RusubanSupervisor {
	private ws: WebSocketLike | null = null;
	private stopped = false;
	private reconnectAttempt = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private activeLeaseId: string | null = null;
	private sequenceCounter = 0;
	private lastCapabilities: RunnerCapabilities | null = null;
	private activeRuns = new Map<string, ActiveSupervisorRun>();
	private progressStates = new Map<string, RunProgressThrottleState>();

	private readonly exec: ExecFn;
	private readonly fetchImpl: FetchLike;
	private readonly wsFactory: WebSocketFactory;
	private readonly ipcClient: IpcClient;
	private readonly acpLauncher: AcpLauncher;
	private readonly vncTunnel: VncTunnelManager;
	private readonly cancelGraceMs: number;

	constructor(private readonly config: SupervisorConfig) {
		this.cancelGraceMs = config.cancelGraceMs ?? DEFAULT_KILL_GRACE_MS;
		this.exec = config.exec ?? defaultExec;
		this.fetchImpl = config.fetch ?? globalThis.fetch;
		this.wsFactory = config.webSocketFactory ?? defaultWebSocketFactory;
		this.ipcClient = config.ipcClient ?? new IpcClient(config.ipcEndpoint ?? defaultIpcEndpoint());
		this.acpLauncher = config.acpLauncher ?? new AcpLauncher({ cancelGraceMs: this.cancelGraceMs });
		this.vncTunnel = config.vncTunnel ?? new VncTunnelManager();
	}

	private getRunnerId(): string {
		return this.config.runnerId ?? `${this.config.runnerName}-${os.hostname()}`;
	}

	getActiveLeaseId(): string | null {
		return this.activeLeaseId;
	}

	async collectCapabilities(): Promise<RunnerCapabilities> {
		const caps = await detectCapabilities({
			exec: this.exec,
			env: this.config.osControl
				? { ...process.env, RUSUBAN_OS_CONTROL: this.config.osControl }
				: process.env,
			probeTcc: async () => {
				try {
					return await this.ipcClient.call<{
						screenRecording: boolean;
						accessibility: boolean;
					}>("tcc.status", {}, 2000);
				} catch {
					return {
						screenRecording: process.platform !== "darwin",
						accessibility: process.platform !== "darwin",
					};
				}
			},
		});
		this.lastCapabilities = caps;
		return caps;
	}

	buildAuthHeaders(): Record<string, string> {
		const timestamp = String(Date.now());
		const headers: Record<string, string> = {
			Authorization: `Bearer ${this.config.runnerToken}`,
			"X-Rusuban-Runner": this.config.runnerName,
			"X-Rusuban-Timestamp": timestamp,
		};
		if (this.config.runnerSecret) {
			headers["X-Rusuban-Signature"] = signRunnerPayload(
				`${this.config.runnerName}:${timestamp}`,
				this.config.runnerSecret,
			);
		}
		return headers;
	}

	async start(): Promise<void> {
		this.stopped = false;
		await this.connectOnce();
	}

	async connectOnce(): Promise<void> {
		if (this.stopped) return;
		const caps = await this.collectCapabilities();
		const wsUrl = new URL(this.config.coordinatorWssUrl);
		const headers = this.buildAuthHeaders();
		wsUrl.searchParams.set("runner", this.config.runnerName);
		wsUrl.searchParams.set("ts", headers["X-Rusuban-Timestamp"] ?? "");
		if (headers["X-Rusuban-Signature"]) {
			wsUrl.searchParams.set("sig", headers["X-Rusuban-Signature"]);
		}

		const ws = this.wsFactory(wsUrl.toString(), { headers });
		this.ws = ws;

		ws.addEventListener("open", () => {
			this.reconnectAttempt = 0;
			this.sendJson(
				createWireNotification("runner.hello", {
					runnerId: this.getRunnerId(),
					name: this.config.runnerName,
					os: caps.os,
					arch: caps.arch,
					trust: this.config.trust,
					osControl: caps.osControl,
					capabilities: capabilitiesToTags(caps),
					runnerVersion: this.config.runnerVersion ?? "0.1.0",
					hardware: {
						cpu: `${caps.cpu.model} (${caps.cpu.cores} cores)`,
						gpu: caps.gpu[0],
						display: caps.display.available,
						webcam: caps.webcam.available,
						mic: caps.mic.available,
						tccReady: caps.tccReady.screenRecording && caps.tccReady.accessibility,
						tools: availableToolNames(caps),
					},
				}),
			);
			this.startHeartbeat();
		});

		ws.addEventListener("message", (event) => {
			const text = typeof event.data === "string" ? event.data : String(event.data);
			void this.handleIncomingMessage(text);
		});

		ws.addEventListener("close", () => {
			this.stopHeartbeat();
			if (this.ws === ws) this.ws = null;
			if (!this.stopped) this.scheduleReconnect();
		});

		ws.addEventListener("error", () => {
			// close listener handles backoff reconnect
		});
	}

	private startHeartbeat(): void {
		this.stopHeartbeat();
		const intervalMs = this.config.heartbeatIntervalMs ?? 15_000;
		this.heartbeatTimer = setInterval(() => {
			this.sendJson(
				createWireNotification("runner.heartbeat", {
					runnerId: this.getRunnerId(),
					status: this.activeLeaseId ? "busy" : "online",
					heartbeatAt: new Date().toISOString(),
					activeLeaseId: this.activeLeaseId,
					capabilities: this.lastCapabilities
						? capabilitiesToTags(this.lastCapabilities)
						: undefined,
				}),
			);
		}, intervalMs);
		this.heartbeatTimer.unref?.();
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private clearProgressTimer(runId: string): void {
		const state = this.progressStates.get(runId);
		if (!state) return;
		if (state.timer) {
			clearTimeout(state.timer);
			state.timer = null;
		}
		this.progressStates.delete(runId);
	}

	private clearAllProgressTimers(): void {
		for (const state of this.progressStates.values()) {
			if (state.timer) {
				clearTimeout(state.timer);
				state.timer = null;
			}
		}
		this.progressStates.clear();
	}

	/**
	 * Throttles and emits `run.progress` notifications back to Rusuban Cloud over WebSocket.
	 * - Emits immediately on first milestone, on phase transitions, on terminal phases
	 *   (`completed`, `failed`, `cancelled`), or once `progressThrottleMs` has elapsed.
	 * - Coalesces bursts within `progressThrottleMs` into a single trailing emit.
	 * - Never synthesizes periodic heartbeats, so a genuinely frozen job stops emitting
	 *   and triggers the cloud stall watchdog.
	 */
	emitRunProgress(
		input: Omit<RunProgressParams, "runnerId" | "at"> & { at?: string },
		options: { force?: boolean } = {},
	): void {
		if (!input.runId) return;

		const params: RunProgressParams = {
			runId: input.runId,
			...(input.projectId ? { projectId: input.projectId } : {}),
			runnerId: this.getRunnerId(),
			phase: input.phase,
			message: input.message,
			...(input.step ? { step: input.step } : {}),
			...(input.percent !== undefined ? { percent: input.percent } : {}),
			at: input.at ?? new Date().toISOString(),
		};

		const isTerminal = TERMINAL_PROGRESS_PHASES.has(params.phase);
		const throttleMs = this.config.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
		const existing = this.progressStates.get(params.runId);
		const now = Date.now();

		const shouldEmitNow =
			options.force === true ||
			isTerminal ||
			!existing ||
			existing.lastPhase !== params.phase ||
			throttleMs <= 0 ||
			now - existing.lastSentAt >= throttleMs;

		if (shouldEmitNow) {
			if (existing?.timer) {
				clearTimeout(existing.timer);
				existing.timer = null;
			}
			this.sendJson(createWireNotification("run.progress", params));
			if (isTerminal) {
				this.progressStates.delete(params.runId);
			} else {
				this.progressStates.set(params.runId, {
					lastSentAt: now,
					lastPhase: params.phase,
					timer: null,
				});
			}
			return;
		}

		existing.pending = params;
		if (!existing.timer) {
			const delay = Math.max(1, throttleMs - (now - existing.lastSentAt));
			existing.timer = setTimeout(() => {
				existing.timer = null;
				const next = existing.pending;
				existing.pending = undefined;
				if (!next) return;
				const activeRun = this.activeRuns.get(next.runId);
				if (activeRun?.cancelled) return;
				this.sendJson(createWireNotification("run.progress", next));
				existing.lastSentAt = Date.now();
				existing.lastPhase = next.phase;
			}, delay);
			existing.timer.unref?.();
		}
	}

	private async cancelActiveRun(input: {
		runId: string;
		leaseId?: string;
		reason?: string;
		method: "acp.cancel" | "job.abort";
	}): Promise<{ cancelled: boolean; leaseCleared: boolean }> {
		const { runId, leaseId, reason, method } = input;
		const activeRun = this.activeRuns.get(runId);

		let cancelled = false;
		if (activeRun) {
			activeRun.cancelled = true;
			activeRun.abortController.abort(reason ?? `Cancelled via ${method}`);
			cancelled = true;
		}

		const acpCancelled = await this.acpLauncher.cancel(runId, reason);
		if (acpCancelled) {
			cancelled = true;
		}

		const targetLeaseId = leaseId ?? activeRun?.leaseId;
		let leaseCleared = false;
		if (targetLeaseId && this.activeLeaseId === targetLeaseId) {
			this.activeLeaseId = null;
			leaseCleared = true;
		}

		this.clearProgressTimer(runId);
		this.emitRunProgress(
			{
				runId,
				projectId: activeRun?.projectId,
				phase: "cancelled",
				step: method,
				message: reason ? `Run cancelled: ${reason}` : `Run cancelled via ${method}`,
			},
			{ force: true },
		);

		return { cancelled, leaseCleared };
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer || this.stopped) return;
		const base = this.config.reconnectBaseMs ?? 1000;
		const max = this.config.reconnectMaxMs ?? 30_000;
		const exp = Math.min(max, base * 2 ** this.reconnectAttempt);
		const jitter = Math.round(exp * 0.2 * Math.random());
		const delay = exp + jitter;
		this.reconnectAttempt += 1;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this.connectOnce();
		}, delay);
		this.reconnectTimer.unref?.();
	}

	sendJson(payload: unknown): void {
		if (this.ws && this.ws.readyState === 1) {
			this.ws.send(JSON.stringify(payload));
		}
	}

	async handleIncomingMessage(raw: string): Promise<void> {
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(raw);
		} catch {
			this.sendJson(createWireError(null, -32700, "Parse error"));
			return;
		}

		// First validate known protocol wire messages, while also supporting extended supervisor methods
		// (supervisor.reset_env, supervisor.vnc_tunnel, qa.run_refract) cleanly.
		const wireCheck = safeParseWireMessage(parsedJson);
		const msg = parsedJson as {
			jsonrpc?: string;
			id?: JsonRpcId;
			method?: string;
			params?: Record<string, unknown>;
		};

		if (msg.jsonrpc !== "2.0" || !msg.method) {
			if (!wireCheck.ok && msg.id !== undefined) {
				this.sendJson(createWireError(msg.id, -32600, wireCheck.error));
			}
			return;
		}

		if (msg.id === undefined) {
			if (NOTIFICATION_CAPABLE_METHODS.has(msg.method)) {
				try {
					await this.dispatchMethod(msg.method, msg.params ?? {});
				} catch {
					// Notifications must not produce JSON-RPC error responses
				}
			}
			return;
		}

		try {
			const result = await this.dispatchMethod(msg.method, msg.params ?? {});
			this.sendJson(createWireSuccess(msg.id, result));
		} catch (error) {
			const err = error as { code?: number; message?: string };
			this.sendJson(
				createWireError(
					msg.id,
					typeof err.code === "number" ? err.code : -32000,
					err.message ?? String(error),
				),
			);
		}
	}

	async dispatchMethod(method: string, params: Record<string, unknown>): Promise<unknown> {
		const caps = this.lastCapabilities ?? (await this.collectCapabilities());

		switch (method) {
			case "desktop.rpc": {
				if (typeof params.leaseId === "string") {
					this.activeLeaseId = params.leaseId;
				}
				return this.ipcClient.call("desktop.rpc", params, 60_000);
			}

			case "supervisor.install_build": {
				assertRootControlAllowed(this.config.trust, method, caps.osControl);
				const sha = String(params.sha256 ?? params.expectedSha256 ?? "");
				const installParams: InstallBuildParams = {
					artifactUrl: String(params.artifactUrl ?? ""),
					expectedSha256: sha,
					packageType: params.packageType as InstallBuildParams["packageType"],
					appName: typeof params.appName === "string" ? params.appName : undefined,
					expectedTeamId:
						typeof params.expectedTeamId === "string" ? params.expectedTeamId : undefined,
					expectedBundleId:
						typeof params.expectedBundleId === "string" ? params.expectedBundleId : undefined,
				};
				return installBuild(this.config.trust, installParams, {
					os: caps.os,
					exec: this.exec,
					fetch: this.fetchImpl,
				});
			}

			case "supervisor.reset_env": {
				assertRootControlAllowed(this.config.trust, method, caps.osControl);
				return resetEnv(this.config.trust, params as unknown as ResetEnvParams, {
					exec: this.exec,
					arch: caps.arch,
				});
			}

			case "supervisor.ota_update": {
				assertRootControlAllowed(this.config.trust, method, caps.osControl);
				// Security: pin publicKeyPem, expectedTeamId, and allowDevAdhoc from local daemon
				// config — never trust OTA verification keys or TCC-bypass flags from wire RPC params.
				const otaParams: OtaUpdateParams = {
					bundleUrl: String(params.bundleUrl ?? ""),
					expectedSha256: String(params.sha256 ?? params.expectedSha256 ?? ""),
					signatureBase64:
						typeof params.signature === "string"
							? params.signature
							: typeof params.signatureBase64 === "string"
								? params.signatureBase64
								: undefined,
					publicKeyPem: this.config.otaPublicKeyPem,
					targetDir: typeof params.targetDir === "string" ? params.targetDir : undefined,
					expectedTeamId: this.config.otaExpectedTeamId,
					allowDevAdhoc: Boolean(this.config.allowDevAdhocOta),
					restart: params.restart === true,
				};
				return performOtaUpdate(this.config.trust, otaParams, {
					os: caps.os,
					exec: this.exec,
					fetch: this.fetchImpl,
				});
			}

			case "supervisor.vnc_tunnel": {
				assertRootControlAllowed(this.config.trust, method, caps.osControl);
				return this.vncTunnel.handle(this.config.trust, params as unknown as VncTunnelParams);
			}

			case "supervisor.exec": {
				assertRootControlAllowed(this.config.trust, method, caps.osControl);
				const execParams = params as unknown as SupervisorExecParams;
				if (!execParams.command) {
					throw new Error("supervisor.exec requires command");
				}
				return this.exec(execParams.command, execParams.args ?? [], {
					timeoutMs: execParams.timeoutMs ?? 60_000,
					env: execParams.env ? { ...process.env, ...execParams.env } : process.env,
				});
			}

			case "acp.start": {
				const runId = String(params.runId ?? "");
				const projectId = typeof params.projectId === "string" ? params.projectId : undefined;
				const leaseId = typeof params.leaseId === "string" ? params.leaseId : undefined;
				const acpParams: AcpStartParams = {
					runId,
					projectId,
					leaseId,
					harness: (params.harness as AcpStartParams["harness"]) ?? "codex",
					repoDir: String(params.repoDir ?? params.repoUrl ?? ""),
					ref:
						typeof params.branch === "string" ? params.branch : (params.ref as string | undefined),
					worktreeDir: typeof params.worktreeDir === "string" ? params.worktreeDir : undefined,
					prompt: String(params.prompt ?? ""),
					role: (params.role as AcpStartParams["role"]) ?? "dev",
					mcpUrl: String(params.mcpUrl ?? ""),
					mcpBearerToken: String(params.mcpToken ?? params.mcpBearerToken ?? ""),
					model: typeof params.model === "string" ? params.model : undefined,
				};
				const activeRun: ActiveSupervisorRun = {
					runId,
					projectId,
					leaseId,
					kind: "acp",
					abortController: new AbortController(),
					cancelled: false,
				};
				if (runId) {
					this.activeRuns.set(runId, activeRun);
				}
				if (leaseId) {
					this.activeLeaseId = leaseId;
				}
				try {
					return await this.acpLauncher.run(acpParams, {
						exec: this.exec,
						onEvent: (ev) => {
							this.sendJson(
								createWireNotification("acp.event", {
									runId: ev.runId,
									sequence: ++this.sequenceCounter,
									eventType: ev.type,
									payload: ev.payload,
									timestamp: new Date().toISOString(),
								}),
							);
						},
						onProgress: (milestone) => {
							if (activeRun.cancelled) return;
							this.emitRunProgress({
								runId: milestone.runId,
								projectId,
								phase: milestone.phase,
								message: milestone.message,
								step: milestone.step,
								percent: milestone.percent,
							});
						},
					});
				} finally {
					if (runId && this.activeRuns.get(runId) === activeRun) {
						this.activeRuns.delete(runId);
					}
					if (leaseId && this.activeLeaseId === leaseId) {
						this.activeLeaseId = null;
					}
				}
			}

			case "acp.cancel": {
				const runId = typeof params.runId === "string" ? params.runId.trim() : "";
				if (!runId) {
					throw Object.assign(new Error("acp.cancel requires a non-empty runId"), { code: -32602 });
				}
				const reason = typeof params.reason === "string" ? params.reason : undefined;
				const { cancelled, leaseCleared } = await this.cancelActiveRun({
					runId,
					reason,
					method: "acp.cancel",
				});
				return { cancelled, runId, leaseCleared };
			}

			case "job.abort": {
				const runId = typeof params.runId === "string" ? params.runId.trim() : "";
				if (!runId) {
					throw Object.assign(new Error("job.abort requires a non-empty runId"), { code: -32602 });
				}
				const leaseId = typeof params.leaseId === "string" ? params.leaseId : undefined;
				const reason = typeof params.reason === "string" ? params.reason : undefined;
				const { cancelled, leaseCleared } = await this.cancelActiveRun({
					runId,
					leaseId,
					reason,
					method: "job.abort",
				});
				return {
					aborted: cancelled || leaseCleared,
					cancelled,
					runId,
					...(leaseId ? { leaseId } : {}),
					leaseCleared,
				};
			}

			case "qa.run_refract": {
				const runId = typeof params.runId === "string" ? params.runId : undefined;
				const projectId = typeof params.projectId === "string" ? params.projectId : undefined;
				const leaseId = typeof params.leaseId === "string" ? params.leaseId : undefined;
				const activeRun: ActiveSupervisorRun | null = runId
					? {
							runId,
							projectId,
							leaseId,
							kind: "refract",
							abortController: new AbortController(),
							cancelled: false,
						}
					: null;
				if (runId && activeRun) {
					this.activeRuns.set(runId, activeRun);
				}
				if (leaseId) {
					this.activeLeaseId = leaseId;
				}
				try {
					return await runRefractCapture(
						{
							runId,
							projectId,
							leaseId,
							projectDir: String(params.projectDir ?? ""),
							outputDir: String(params.outputDir ?? ""),
							platform: (params.platform as RunnerCapabilities["os"] | undefined) ?? caps.os,
							sequences: Boolean(params.sequences),
							states: typeof params.states === "string" ? params.states : undefined,
							filter: typeof params.filter === "string" ? params.filter : undefined,
							uploadUrls: params.uploadUrls as Record<string, string> | undefined,
						},
						{
							exec: this.exec,
							fetch: this.fetchImpl,
							signal: activeRun?.abortController.signal,
							killGraceMs: this.cancelGraceMs,
							onProgress: runId
								? (milestone) => {
										if (activeRun?.cancelled) return;
										this.emitRunProgress({
											runId,
											projectId,
											phase: milestone.phase,
											message: milestone.message,
											step: milestone.step,
											percent: milestone.percent,
										});
									}
								: undefined,
						},
					);
				} finally {
					if (runId && activeRun && this.activeRuns.get(runId) === activeRun) {
						this.activeRuns.delete(runId);
					}
					if (leaseId && this.activeLeaseId === leaseId) {
						this.activeLeaseId = null;
					}
				}
			}

			case "job.dispatch": {
				const jobId = String(params.jobId ?? "");
				const runId = String(params.runId ?? "");
				const leaseId = typeof params.leaseId === "string" ? params.leaseId : undefined;
				const projectId = typeof params.projectId === "string" ? params.projectId : undefined;
				const kind = String(params.kind ?? "");
				const payload =
					typeof params.payload === "object" && params.payload !== null
						? (params.payload as Record<string, unknown>)
						: {};
				if (leaseId) {
					this.activeLeaseId = leaseId;
				}
				if (runId) {
					this.emitRunProgress({
						runId,
						projectId,
						phase: "starting",
						step: `job.${kind || "dispatch"}`,
						message: `Dispatched ${kind || "job"} (${jobId || runId})`,
					});
				}
				try {
					if (kind === "acp") {
						const res = (await this.dispatchMethod("acp.start", {
							...payload,
							runId,
							...(projectId ? { projectId } : {}),
							...(leaseId ? { leaseId } : {}),
						})) as { ok?: boolean; cancelled?: boolean; stopReason?: string };
						const status =
							res.cancelled || res.stopReason === "cancelled"
								? "cancelled"
								: res.ok
									? "passed"
									: "failed";
						this.sendJson(
							createWireNotification("job.result", {
								jobId,
								runId,
								status,
								finishedAt: new Date().toISOString(),
							}),
						);
						return res;
					}
					if (kind === "refract") {
						const res = (await this.dispatchMethod("qa.run_refract", {
							...payload,
							runId,
							...(projectId ? { projectId } : {}),
							...(leaseId ? { leaseId } : {}),
						})) as { ok?: boolean; cancelled?: boolean };
						const status = res.cancelled ? "cancelled" : res.ok ? "passed" : "failed";
						this.sendJson(
							createWireNotification("job.result", {
								jobId,
								runId,
								status,
								finishedAt: new Date().toISOString(),
							}),
						);
						return res;
					}
					if (kind === "e2e-computer-use") {
						const activeRun: ActiveSupervisorRun | null = runId
							? {
									runId,
									projectId,
									leaseId,
									kind: "e2e-computer-use",
									abortController: new AbortController(),
									cancelled: false,
								}
							: null;
						if (runId && activeRun) {
							this.activeRuns.set(runId, activeRun);
							this.emitRunProgress({
								runId,
								projectId,
								phase: "running",
								step: "desktop.rpc",
								message: "Executing desktop QA action",
							});
						}
						try {
							const res = await this.ipcClient.call("desktop.rpc", payload, 60_000);
							if (runId && !activeRun?.cancelled) {
								this.emitRunProgress({
									runId,
									projectId,
									phase: "completed",
									step: "desktop.rpc",
									percent: 100,
									message: "Desktop QA action completed",
								});
							}
							return res;
						} finally {
							if (runId && activeRun && this.activeRuns.get(runId) === activeRun) {
								this.activeRuns.delete(runId);
							}
						}
					}
					throw new Error(`Unsupported job.dispatch kind: ${kind}`);
				} finally {
					if (leaseId && this.activeLeaseId === leaseId) {
						this.activeLeaseId = null;
					}
				}
			}

			default:
				throw Object.assign(new Error(`Unknown supervisor method: ${method}`), { code: -32601 });
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.stopHeartbeat();
		this.clearAllProgressTimers();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		for (const activeRun of this.activeRuns.values()) {
			activeRun.cancelled = true;
			activeRun.abortController.abort("supervisor shutting down");
		}
		await this.acpLauncher.cancelAll("supervisor shutting down");
		this.activeRuns.clear();
		this.activeLeaseId = null;
		this.vncTunnel.stopInternal();
		this.ipcClient.close();
		this.ws?.close(1000, "supervisor shutting down");
		this.ws = null;
	}
}
