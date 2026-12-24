import os from "node:os";
import { AcpLauncher } from "./acp-launcher.js";
import type { ExecFn } from "./capabilities.js";
import { defaultExec, detectCapabilities } from "./capabilities.js";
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
	type SupervisorExecParams,
	safeParseWireMessage,
	type TrustMode,
	type VncTunnelParams,
} from "./protocol-bridge.js";
import { runRefractCapture } from "./refract-runner.js";
import { assertRootControlAllowed } from "./trust.js";
import { VncTunnelManager } from "./vnc-tunnel.js";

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
	reconnectBaseMs?: number;
	reconnectMaxMs?: number;
	exec?: ExecFn;
	fetch?: FetchLike;
	webSocketFactory?: WebSocketFactory;
	ipcClient?: IpcClient;
	acpLauncher?: AcpLauncher;
	vncTunnel?: VncTunnelManager;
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

	private readonly exec: ExecFn;
	private readonly fetchImpl: FetchLike;
	private readonly wsFactory: WebSocketFactory;
	private readonly ipcClient: IpcClient;
	private readonly acpLauncher: AcpLauncher;
	private readonly vncTunnel: VncTunnelManager;

	constructor(private readonly config: SupervisorConfig) {
		this.exec = config.exec ?? defaultExec;
		this.fetchImpl = config.fetch ?? globalThis.fetch;
		this.wsFactory = config.webSocketFactory ?? defaultWebSocketFactory;
		this.ipcClient = config.ipcClient ?? new IpcClient(config.ipcEndpoint ?? defaultIpcEndpoint());
		this.acpLauncher = config.acpLauncher ?? new AcpLauncher();
		this.vncTunnel = config.vncTunnel ?? new VncTunnelManager();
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
					runnerId: this.config.runnerId ?? `${this.config.runnerName}-${os.hostname()}`,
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
			const runnerId = this.config.runnerId ?? `${this.config.runnerName}-${os.hostname()}`;
			this.sendJson(
				createWireNotification("runner.heartbeat", {
					runnerId,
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
		// (supervisor.reset_env, supervisor.vnc_tunnel, qa.run_refract, acp.cancel) cleanly.
		const wireCheck = safeParseWireMessage(parsedJson);
		const msg = parsedJson as {
			jsonrpc?: string;
			id?: JsonRpcId;
			method?: string;
			params?: Record<string, unknown>;
		};

		if (msg.jsonrpc !== "2.0" || !msg.method || msg.id === undefined) {
			if (!wireCheck.ok && msg.id !== undefined) {
				this.sendJson(createWireError(msg.id, -32600, wireCheck.error));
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
				const acpParams: AcpStartParams = {
					runId: String(params.runId ?? ""),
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
				return this.acpLauncher.run(acpParams, {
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
				});
			}

			case "acp.cancel": {
				return { cancelled: await this.acpLauncher.cancel(String(params.runId ?? "")) };
			}

			case "qa.run_refract": {
				return runRefractCapture(
					{
						projectDir: String(params.projectDir ?? ""),
						outputDir: String(params.outputDir ?? ""),
						platform: (params.platform as RunnerCapabilities["os"] | undefined) ?? caps.os,
						sequences: Boolean(params.sequences),
						states: typeof params.states === "string" ? params.states : undefined,
						filter: typeof params.filter === "string" ? params.filter : undefined,
						uploadUrls: params.uploadUrls as Record<string, string> | undefined,
					},
					{ exec: this.exec, fetch: this.fetchImpl },
				);
			}

			case "job.dispatch": {
				const jobId = String(params.jobId ?? "");
				const runId = String(params.runId ?? "");
				const kind = String(params.kind ?? "");
				const payload =
					typeof params.payload === "object" && params.payload !== null
						? (params.payload as Record<string, unknown>)
						: {};
				if (kind === "acp") {
					const res = await this.dispatchMethod("acp.start", { ...payload, runId });
					this.sendJson(
						createWireNotification("job.result", {
							jobId,
							runId,
							status: "passed",
							finishedAt: new Date().toISOString(),
						}),
					);
					return res;
				}
				if (kind === "refract") {
					const res = await this.dispatchMethod("qa.run_refract", payload);
					this.sendJson(
						createWireNotification("job.result", {
							jobId,
							runId,
							status: (res as { ok?: boolean }).ok ? "passed" : "failed",
							finishedAt: new Date().toISOString(),
						}),
					);
					return res;
				}
				if (kind === "e2e-computer-use") {
					return this.ipcClient.call("desktop.rpc", payload, 60_000);
				}
				throw new Error(`Unsupported job.dispatch kind: ${kind}`);
			}

			default:
				throw Object.assign(new Error(`Unknown supervisor method: ${method}`), { code: -32601 });
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.stopHeartbeat();
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		this.vncTunnel.stopInternal();
		this.ipcClient.close();
		this.ws?.close(1000, "supervisor shutting down");
		this.ws = null;
	}
}
