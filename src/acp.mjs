import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import readline from "node:readline";

const require = createRequire(import.meta.url);
export const ACP_START_MS = 30_000;

export function codexCommand(...args) {
	try {
		return [process.execPath, require.resolve("@agentclientprotocol/codex-acp"), ...args];
	} catch {
		throw new Error(
			"The Codex ACP adapter is missing. Reinstall Rusuban with npm optional dependencies enabled.",
		);
	}
}

export function codexCliCommand(...args) {
	const [, adapter] = codexCommand();
	const cli = createRequire(adapter).resolve("@openai/codex/bin/codex.js");
	return [process.execPath, cli, ...args];
}

// ACP over stdio uses one JSON-RPC message per line. Updates and agent requests may arrive
// while a request is outstanding, including during session setup and history replay.
export function connectCodex({
	command = codexCommand(),
	cwd,
	env = process.env,
	onUpdate,
	onPermission,
	onStderr,
} = {}) {
	const [exe, ...args] = command;
	const child = spawn(exe, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	const pending = new Map();
	let next = 0;
	let ended;
	const fail = (error) => {
		ended ??= error;
		for (const { reject } of pending.values()) reject(ended);
		pending.clear();
	};
	child.on("error", fail);
	child.stdin.on("error", fail);
	child.stderr.setEncoding("utf8").on("data", (chunk) => onStderr?.(chunk));
	const closed = new Promise((resolve) => {
		child.on("close", (code, signal) => {
			fail(new Error(`The Codex ACP adapter exited (${signal ?? code}).`));
			resolve();
		});
	});
	const send = (msg) => {
		if (!ended && !child.stdin.destroyed && !child.stdin.writableEnded)
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
	};
	const answer = async ({ id, method, params }) => {
		if (method === "session/request_permission") {
			let optionId;
			try {
				optionId = await onPermission?.(params);
			} catch {
				// A permission the host cannot check is cancelled.
			}
			send({
				id,
				result: {
					outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
				},
			});
		} else
			send({ id, error: { code: -32601, message: `Unsupported ACP client method: ${method}` } });
	};
	readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
		if (!line.trim()) return;
		try {
			const msg = JSON.parse(line);
			if (msg.jsonrpc !== "2.0") throw new Error("The Codex ACP adapter sent invalid JSON-RPC.");
			if (msg.method) {
				if (msg.id != null) void answer(msg);
				else if (msg.method === "session/update") onUpdate?.(msg.params);
				return;
			}
			const request = pending.get(msg.id);
			if (!request) return;
			pending.delete(msg.id);
			if (msg.error) request.reject(Object.assign(new Error(msg.error.message), msg.error));
			else request.resolve(msg.result);
		} catch (error) {
			fail(error);
		}
	});
	return {
		request(method, params, timeout = ACP_START_MS) {
			if (ended) return Promise.reject(ended);
			const id = ++next;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(id);
					reject(new Error(`Codex ACP timed out during ${method}.`));
				}, timeout);
				pending.set(id, {
					resolve: (v) => {
						clearTimeout(timer);
						resolve(v);
					},
					reject: (e) => {
						clearTimeout(timer);
						reject(Object.assign(new Error(e.message), e, { method }));
					},
				});
				send({ id, method, params });
			});
		},
		notify(method, params) {
			send({ method, params });
		},
		async close() {
			child.stdin.end();
			// Closing stdin lets the adapter flush the transcript and stop Codex itself.
			const kill = setTimeout(() => child.kill(), 3000);
			await closed;
			clearTimeout(kill);
		},
	};
}

export async function initializeCodex(client) {
	const info = await client.request("initialize", {
		protocolVersion: 1,
		clientInfo: { name: "rusuban", version: "0.1.0" },
		clientCapabilities: {
			session: { cursors: {}, notices: {} },
			_meta: { jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } } },
		},
	});
	if (info?.protocolVersion !== 1) throw new Error("The Codex adapter does not support ACP v1.");
	return info;
}

// Rusuban supplies the executable and session options for the adapter.
// Codex reads its auth and the owner's Codex config through CODEX_HOME as it does in the terminal.
export function acpEnv(env = process.env) {
	const safe = { ...env, NO_BROWSER: "1" };
	for (const key of [
		"CODEX_PATH",
		"CODEX_CONFIG",
		"DEFAULT_AUTH_REQUEST",
		"INITIAL_AGENT_MODE",
		"MODEL_PROVIDER",
		"APP_SERVER_LOGS",
	])
		delete safe[key];
	return safe;
}
