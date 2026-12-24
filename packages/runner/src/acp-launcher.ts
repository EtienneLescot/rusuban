import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import type { ExecFn } from "./capabilities.js";
import { defaultExec } from "./capabilities.js";
import { type AcpStartParams, isForbiddenFr091Tool } from "./protocol-bridge.js";

const require = createRequire(import.meta.url);
export const ACP_START_TIMEOUT_MS = 30_000;

export type AnyAcpHarness = AcpStartParams["harness"];

export interface AcpPermissionOption {
	optionId: string;
	kind?: string;
	name?: string;
}

export interface AcpPermissionRequest {
	toolCall?: {
		title?: string;
		kind?: string;
		rawInput?: {
			server?: string;
			tool?: string;
			command?: string;
		};
	};
	options?: AcpPermissionOption[];
}

export interface AcpClient {
	request<T = Record<string, unknown>>(
		method: string,
		params?: Record<string, unknown>,
		timeoutMs?: number,
	): Promise<T>;
	notify(method: string, params?: Record<string, unknown>): void;
	close(): Promise<void>;
}

export function sanitizeAcpEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const safe: NodeJS.ProcessEnv = { ...env, NO_BROWSER: "1" };
	for (const key of [
		"CODEX_PATH",
		"CODEX_CONFIG",
		"DEFAULT_AUTH_REQUEST",
		"INITIAL_AGENT_MODE",
		"MODEL_PROVIDER",
		"APP_SERVER_LOGS",
	]) {
		delete safe[key];
	}
	return safe;
}

export function resolveAcpCommand(
	harness: AnyAcpHarness,
	overrides: Partial<Record<AnyAcpHarness, string[]>> = {},
): string[] {
	const custom = overrides[harness];
	if (custom && custom.length > 0) return custom;

	if (harness === "codex" || harness === "codex-acp") {
		try {
			const resolved = require.resolve("@agentclientprotocol/codex-acp");
			return [process.execPath, resolved];
		} catch {
			return ["codex-acp"];
		}
	}
	if (harness === "antigravity" || harness === "agy") {
		return ["agy", "acp"];
	}
	if (harness === "opencode") {
		return ["opencode", "acp"];
	}
	if (harness === "claude" || harness === "claude-acp") {
		try {
			const resolved = require.resolve("@agentclientprotocol/claude-agent-acp");
			return [process.execPath, resolved];
		} catch {
			return ["claude-agent-acp"];
		}
	}
	throw new Error(`Unsupported ACP harness: ${String(harness)}`);
}

function isBlockedFr091Name(rawName: string): boolean {
	const trimmed = rawName.trim();
	if (!trimmed) return false;
	const candidates = new Set<string>([trimmed]);
	for (const sep of ["__", ":", "/"]) {
		const parts = trimmed.split(sep);
		const last = parts.at(-1);
		if (last) candidates.add(last);
	}
	for (const candidate of candidates) {
		if (isForbiddenFr091Tool(candidate) || candidate === "decision_answer") {
			return true;
		}
	}
	return false;
}

export function evaluatePermissionPolicy(
	params: AcpPermissionRequest,
	autoApproveSafeTools = true,
): string | undefined {
	const options = params.options ?? [];
	const toolName = params.toolCall?.rawInput?.tool;
	const title = params.toolCall?.title;
	if ((toolName && isBlockedFr091Name(toolName)) || (title && isBlockedFr091Name(title))) {
		return undefined; // FR-091: agents can never self-approve cards or waivers
	}
	if (!autoApproveSafeTools) {
		return undefined;
	}
	const allow =
		options.find((opt) => opt.kind === "allow_once") ??
		options.find((opt) => opt.kind === "allow_always");
	return allow?.optionId;
}

export interface ConnectAcpOptions {
	command: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	onUpdate?: (params: Record<string, unknown>) => void;
	onPermission?: (params: AcpPermissionRequest) => Promise<string | undefined> | string | undefined;
	onStderr?: (chunk: string) => void;
}

export function connectAcp(options: ConnectAcpOptions): AcpClient {
	const [exe, ...args] = options.command;
	if (!exe) throw new Error("ACP command must not be empty.");

	const needsWinShell =
		process.platform === "win32" && !exe.toLowerCase().endsWith(".exe") && exe !== process.execPath;
	const child: ChildProcess = spawn(exe, args, {
		cwd: options.cwd,
		env: options.env ?? sanitizeAcpEnv(),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		shell: needsWinShell,
	});

	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (err: Error) => void }
	>();
	let nextId = 0;
	let ended: Error | undefined;

	const failAll = (error: Error) => {
		ended ??= error;
		for (const entry of pending.values()) {
			entry.reject(ended);
		}
		pending.clear();
	};

	child.on("error", failAll);
	child.stdin?.on("error", failAll);
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		options.onStderr?.(chunk);
	});

	const closed = new Promise<void>((resolve) => {
		child.on("close", (code, signal) => {
			failAll(new Error(`ACP adapter exited (${signal ?? code ?? "unknown"}).`));
			resolve();
		});
	});

	const send = (payload: Record<string, unknown>) => {
		if (!ended && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
		}
	};

	const handleIncomingRequest = async (msg: {
		id: number | string;
		method: string;
		params?: Record<string, unknown>;
	}) => {
		if (msg.method === "session/request_permission") {
			let optionId: string | undefined;
			try {
				optionId = await options.onPermission?.((msg.params ?? {}) as AcpPermissionRequest);
			} catch {
				optionId = undefined;
			}
			send({
				id: msg.id,
				result: {
					outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
				},
			});
			return;
		}
		send({
			id: msg.id,
			error: { code: -32601, message: `Unsupported ACP client method: ${msg.method}` },
		});
	};

	if (child.stdout) {
		readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
			if (!line.trim()) return;
			try {
				const msg = JSON.parse(line) as {
					jsonrpc?: unknown;
					id?: number | string;
					method?: string;
					params?: Record<string, unknown>;
					result?: unknown;
					error?: { code?: number; message?: string };
				};
				if (msg.jsonrpc !== "2.0") {
					throw new Error("ACP adapter emitted invalid JSON-RPC 2.0 frame.");
				}
				if (msg.method) {
					if (msg.id !== undefined) {
						void handleIncomingRequest({
							id: msg.id,
							method: msg.method,
							params: msg.params,
						});
					} else if (msg.method === "session/update") {
						options.onUpdate?.(msg.params ?? {});
					}
					return;
				}
				if (typeof msg.id === "number") {
					const req = pending.get(msg.id);
					if (!req) return;
					pending.delete(msg.id);
					if (msg.error) {
						req.reject(Object.assign(new Error(msg.error.message ?? "ACP error"), msg.error));
					} else {
						req.resolve(msg.result);
					}
				}
			} catch (err) {
				failAll(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	return {
		request<T = Record<string, unknown>>(
			method: string,
			params?: Record<string, unknown>,
			timeoutMs = ACP_START_TIMEOUT_MS,
		): Promise<T> {
			if (ended) return Promise.reject(ended);
			const id = ++nextId;
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`ACP request timed out during ${method}`));
				}, timeoutMs);
				pending.set(id, {
					resolve: (val) => {
						clearTimeout(timer);
						resolve(val as T);
					},
					reject: (err) => {
						clearTimeout(timer);
						reject(err);
					},
				});
				send({ id, method, params });
			});
		},
		notify(method: string, params?: Record<string, unknown>) {
			send({ method, params });
		},
		async close() {
			child.stdin?.end();
			const killTimer = setTimeout(() => child.kill("SIGTERM"), 3000);
			await closed;
			clearTimeout(killTimer);
		},
	};
}

export interface AcpLauncherDeps {
	exec?: ExecFn;
	commandOverrides?: Partial<Record<AnyAcpHarness, string[]>>;
	connect?: typeof connectAcp;
	onEvent?: (event: { runId: string; type: string; payload: Record<string, unknown> }) => void;
}

const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export async function prepareIsolatedWorktree(
	repoDir: string,
	runId: string,
	ref = "HEAD",
	explicitWorktreeDir?: string,
	exec: ExecFn = defaultExec,
): Promise<string> {
	if (!SAFE_RUN_ID_RE.test(runId) || runId.includes("..")) {
		throw new Error(`Invalid runId for worktree isolation: "${runId}"`);
	}
	const baseDir = path.resolve(path.dirname(repoDir), ".rusuban-worktrees");
	const worktreeDir = explicitWorktreeDir
		? path.resolve(explicitWorktreeDir)
		: path.resolve(baseDir, runId);
	if (!explicitWorktreeDir && !worktreeDir.startsWith(`${baseDir}${path.sep}`)) {
		throw new Error(`Worktree path escapes isolated root: "${worktreeDir}"`);
	}
	const res = await exec("git", ["-C", repoDir, "worktree", "add", "--detach", worktreeDir, ref]);
	if (res.code !== 0) {
		throw new Error(`Failed to prepare isolated git worktree: ${res.stderr}`);
	}
	return worktreeDir;
}

export interface AcpRunResult {
	ok: boolean;
	runId: string;
	sessionId: string;
	worktreeDir: string;
	stopReason?: string;
	updatesCount: number;
	stderr: string;
}

export class AcpLauncher {
	private activeSessions = new Map<string, AcpClient>();

	async run(params: AcpStartParams, deps: AcpLauncherDeps = {}): Promise<AcpRunResult> {
		const exec = deps.exec ?? defaultExec;
		const connect = deps.connect ?? connectAcp;

		const worktreeDir = params.worktreeDir
			? params.worktreeDir
			: await prepareIsolatedWorktree(params.repoDir, params.runId, params.ref, undefined, exec);

		const command = resolveAcpCommand(params.harness, deps.commandOverrides);
		let updatesCount = 0;
		let stderrBuf = "";

		const client = connect({
			command,
			cwd: worktreeDir,
			env: sanitizeAcpEnv(),
			onStderr: (chunk) => {
				stderrBuf = (stderrBuf + chunk).slice(-8192);
			},
			onUpdate: (update) => {
				updatesCount += 1;
				deps.onEvent?.({
					runId: params.runId,
					type: "session/update",
					payload: { role: params.role, update },
				});
			},
			onPermission: (req) => {
				const chosen = evaluatePermissionPolicy(req, params.autoApproveSafeTools ?? true);
				deps.onEvent?.({
					runId: params.runId,
					type: "session/permission",
					payload: {
						tool: req.toolCall?.rawInput?.tool ?? req.toolCall?.title ?? "unknown",
						decision: chosen ? "approved" : "denied",
						optionId: chosen ?? null,
					},
				});
				return chosen;
			},
		});

		this.activeSessions.set(params.runId, client);

		try {
			const init = await client.request<{ protocolVersion?: number }>("initialize", {
				protocolVersion: 1,
				clientInfo: { name: "rusuban-runner", version: "0.1.0" },
				clientCapabilities: {
					fs: { readTextFile: true, writeTextFile: true },
					terminal: true,
				},
			});
			if (init.protocolVersion !== 1) {
				throw new Error(
					`ACP harness returned unsupported protocolVersion: ${String(init.protocolVersion)}`,
				);
			}

			const session = await client.request<{ sessionId: string }>("session/new", {
				cwd: worktreeDir,
				mcpServers: [
					{
						type: "http",
						name: "rusuban",
						url: params.mcpUrl,
						headers: [
							{ name: "Authorization", value: `Bearer ${params.mcpBearerToken}` },
							{ name: "X-Rusuban-Role", value: params.role },
						],
					},
				],
			});

			if (params.model?.trim()) {
				try {
					await client.request("session/set_model", {
						sessionId: session.sessionId,
						modelId: params.model.trim(),
					});
					deps.onEvent?.({
						runId: params.runId,
						type: "session/model",
						payload: { model: params.model.trim(), applied: true },
					});
				} catch (err) {
					deps.onEvent?.({
						runId: params.runId,
						type: "session/model",
						payload: {
							model: params.model.trim(),
							applied: false,
							warning: err instanceof Error ? err.message : String(err),
						},
					});
				}
			}

			const promptRes = await client.request<{ stopReason?: string }>(
				"session/prompt",
				{
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: params.prompt }],
				},
				params.timeoutMs ?? 30 * 60_000,
			);

			return {
				ok: true,
				runId: params.runId,
				sessionId: session.sessionId,
				worktreeDir,
				stopReason: promptRes.stopReason ?? "end_turn",
				updatesCount,
				stderr: stderrBuf,
			};
		} finally {
			this.activeSessions.delete(params.runId);
			await client.close();
		}
	}

	async cancel(runId: string): Promise<boolean> {
		const client = this.activeSessions.get(runId);
		if (!client) return false;
		await client.close();
		this.activeSessions.delete(runId);
		return true;
	}
}
