// Codex ACP marks every session root trusted for editor use. Rusuban runs on checkouts with
// content from GitHub, so keep Codex's project settings and hooks out of automated sessions.
// The adapter still owns the ACP connection and all session operations.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { codexCliCommand } from "./acp.mjs";

const threadMethods = new Set(["thread/start", "thread/resume", "thread/fork"]);
export function untrustProject(message) {
	if (message?.method === "config/read" && message.params?.cwd)
		return { ...message, params: { ...message.params, cwd: null } };
	if (!threadMethods.has(message?.method)) return message;
	const params = message.params;
	const cwd = params?.cwd;
	if (typeof cwd !== "string" || !cwd) throw new Error("Missing Codex thread working directory.");
	const config = params.config ?? {};
	const roots = new Set([cwd, fs.realpathSync(cwd), ...Object.keys(config.projects ?? {})]);
	return {
		...message,
		params: {
			...params,
			config: {
				...config,
				project_root_markers: [],
				projects: Object.fromEntries([...roots].map((dir) => [dir, { trust_level: "untrusted" }])),
			},
		},
	};
}

export async function serveGuardedCodex(args) {
	if (args[0] !== "app-server" || !process.env.RUSUBAN_RUN)
		throw new Error("This Codex server is for a Rusuban run.");
	const [exe, ...command] = codexCliCommand(...args);
	const child = spawn(exe, command, {
		stdio: ["pipe", "inherit", "inherit"],
		windowsHide: true,
	});
	const exit = new Promise((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});
	child.stdin.on("error", () => {});
	const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	const closeInput = () => {
		lines.close();
		process.stdin.pause();
	};
	child.on("exit", closeInput);
	// On Windows the adapter starts this proxy through a .cmd shim. Closing the adapter's
	// pipes can leave the App Server behind that shim, along with a thread's writer lock.
	const control = process.env.RUSUBAN_CODEX_CONTROL;
	const active = control && path.join(control, `codex-backend-${process.pid}.active`);
	if (active) fs.writeFileSync(active, "");
	const stop =
		control &&
		setInterval(() => {
			if (fs.existsSync(path.join(control, "codex.stop"))) closeInput();
		}, 100);
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			const parsed = JSON.parse(line);
			const allowed = untrustProject(parsed);
			const outgoing = allowed === parsed ? line : JSON.stringify(allowed);
			await new Promise((resolve, reject) =>
				child.stdin.write(`${outgoing}\n`, (error) => (error ? reject(error) : resolve())),
			);
		}
	} finally {
		clearInterval(stop);
		child.stdin.end();
		const force = setTimeout(() => {
			if (child.exitCode != null || child.signalCode != null || !child.pid) return;
			if (process.platform === "win32")
				execFile(
					"taskkill",
					["/PID", String(child.pid), "/T", "/F"],
					{ windowsHide: true },
					() => {},
				);
			else child.kill();
		}, 1500);
		try {
			process.exitCode = (await exit) ?? 1;
		} finally {
			clearTimeout(force);
			if (active) fs.rmSync(active, { force: true });
		}
	}
}
