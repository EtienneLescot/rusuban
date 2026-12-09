import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ACP_START_MS, acpEnv, codexCliCommand, connectCodex, initializeCodex } from "./acp.mjs";
import { codexDenial, recordCodexDenial } from "./codex-policy.mjs";
import { DESKTOP_QA_MCP, desktopQaToolOf } from "./desktop-qa.mjs";

const BIN = fileURLToPath(new URL("../bin/rusuban.mjs", import.meta.url));
const short = (v, n = 200) =>
	String(typeof v === "string" ? v : JSON.stringify(v ?? ""))
		.replace(/\r?\n/g, " ⏎ ")
		.slice(0, n);
const clock = () => new Date().toLocaleTimeString("en-GB", { hour12: false });

export function codexCli(args, { stdio = "inherit", env = process.env, cwd, timeout } = {}) {
	const [exe, ...command] = codexCliCommand(...args);
	return execFileSync(exe, command, { stdio, env: acpEnv(env), cwd, timeout, windowsHide: true });
}

export function codexModel(id) {
	const match = /^([^[\]]+)(?:\[([^[\]]+)\])?$/.exec(id);
	if (!match) throw new Error(`Invalid Codex model ${id}. Use a model id or model[effort].`);
	return { id: match[1], effort: match[2] };
}

const optionOf = (session, category) =>
	session.configOptions?.find((option) => option.category === category || option.id === category);

async function setOption(request, session, category, value) {
	const option = optionOf(session, category);
	if (!option) throw new Error(`Codex ACP offers no ${category} setting.`);
	if (option.currentValue === value) return session;
	const updated = await request("session/set_config_option", {
		sessionId: session.sessionId,
		configId: option.id,
		value,
	});
	const next = { ...session, ...updated };
	if (optionOf(next, category)?.currentValue !== value)
		throw new Error(`Codex ACP did not select ${category} ${value}.`);
	return next;
}

export async function listCodexModels({ cwd = process.cwd(), command } = {}) {
	const client = connectCodex({ command, env: acpEnv() });
	try {
		await initializeCodex(client);
		const options = await client.request("session/options", { cwd });
		const model = optionOf(options, "model");
		return (model?.options ?? [])
			.flatMap((option) => option.options ?? [option])
			.map(({ value, name }) => ({ id: value, name }));
	} finally {
		await client.close();
	}
}

const shQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const psQuote = (s) => `'${s.replaceAll("'", "''")}'`;
const hookCommand =
	process.platform === "win32"
		? `& ${psQuote(process.execPath)} ${psQuote(BIN)} _codex-guard`
		: `${shQuote(process.execPath)} ${shQuote(BIN)} _codex-guard`;

async function verifyGuard(request, cwd) {
	const hooks = await request("_codex/hooks/list", { cwd });
	const hook = hooks.hooks?.find(
		(h) =>
			h.enabled &&
			h.eventName === "preToolUse" &&
			h.command === hookCommand &&
			h.source === "sessionFlags",
	);
	if (!hook) throw new Error("Codex did not load Rusuban's permissions hook.");
	if (hook.trustStatus === "trusted") return;
	// Only the hook injected above is trusted. The adapter checks its hash again before recording it.
	const result = await request("_codex/hooks/trust", {
		cwd,
		hooks: [{ key: hook.key, currentHash: hook.currentHash }],
	});
	if (!result.trusted) throw new Error("Codex could not activate Rusuban's permissions hook.");
}

function disabledServers(env, cwd, readOnly) {
	const defaults = { rusuban: { enabled: false, command: process.execPath } };
	if (!readOnly) return defaults;
	// Use the owner's authentication and history while preventing configured MCP servers from
	// starting. The CLI can list synthetic entries that are already disabled, such as codex_app.
	const configured = JSON.parse(
		codexCli(["mcp", "list", "--json"], { env, cwd, stdio: "pipe", timeout: ACP_START_MS }),
	);
	const disabled = configured
		.filter(({ enabled }) => enabled)
		.map(({ name, transport }) => {
			if (transport?.type === "stdio") return [name, { enabled: false, command: process.execPath }];
			if (transport?.type === "streamable_http")
				return [name, { enabled: false, url: "http://127.0.0.1:1" }];
			throw new Error(`Could not disable the Codex MCP server ${name} for this read-only run.`);
		});
	return {
		...(configured.some(({ name }) => name === "rusuban") ? {} : defaults),
		...Object.fromEntries(disabled),
	};
}

function codexRunEnv(env, mode, wrapper, servers) {
	return {
		...acpEnv(env),
		CODEX_PATH: wrapper,
		INITIAL_AGENT_MODE: mode,
		CODEX_CONFIG: JSON.stringify({
			features: {
				hooks: true,
				multi_agent: false,
				multi_agent_v2: false,
				plugins: false,
				apps: false,
				computer_use: false,
				in_app_browser: false,
				browser_use: false,
				code_mode: false,
			},
			mcp_servers: servers,
			...(mode !== "agent-full-access" && { web_search: "disabled" }),
			hooks: { PreToolUse: [{ hooks: [{ type: "command", command: hookCommand, timeout: 20 }] }] },
		}),
	};
}

const failureOf = (meta) => meta?.jetbrains?.air?.sessionFailure;
const limitMessage = (s) => /usage limit|rate limit|hit your limit|too many requests/i.test(s);
// ACP removes the wrapper for POSIX shells. Windows command approvals can still carry the
// PowerShell launcher and the literal script argument that Codex provided.
function approvalCommand(command) {
	const powershell =
		/^(?:"[^"\r\n]*[\\/](?:powershell|pwsh)\.exe"|(?:powershell|pwsh)(?:\.exe)?)\s+-Command\s+'((?:[^']|'')*)'$/i.exec(
			command,
		);
	return powershell ? powershell[1].replaceAll("''", "'") : command;
}

async function closeCodex(client, control) {
	if (!client) return;
	if (control) fs.writeFileSync(path.join(control, "codex.stop"), "");
	await client.close();
	if (!control) return;
	const deadline = Date.now() + 4000;
	while (fs.readdirSync(control).some((name) => /^codex-backend-\d+\.active$/.test(name))) {
		if (Date.now() >= deadline) throw new Error("The Codex App Server did not stop.");
		await delay(80);
	}
}

export async function runCodex({
	prompt,
	cwd,
	workDir,
	resume,
	forkOf,
	logFile,
	model,
	maxMinutes = 150,
	env,
	command,
	wrapper,
	policy,
	mcpServers = [],
	onSession,
	onStep,
}) {
	const { id: modelId, effort } = codexModel(model);
	const deadline = Date.now() + maxMinutes * 60_000;
	const log = fs.openSync(logFile, "a");
	const line = (text) => fs.writeSync(log, `${clock()}  ${text}\n`);
	const denials = path.join(path.dirname(logFile), "codex-denials.jsonl");
	const policyFile = path.join(path.dirname(logFile), "codex-policy.json");
	const control = command ? null : path.dirname(wrapper);
	let client;
	let sessionId;
	let prompting = false;
	let failure;
	let answer = "";
	let finalAnswer = "";
	let step = "";
	let summary;
	let code = -1;
	let limited = false;
	const hasDesktopQa = mcpServers.some((server) => server.name === DESKTOP_QA_MCP);
	const desktopQaCalls = new Map();
	const flushStep = () => {
		if (step.trim()) line(short(step.trim(), 1000));
		step = "";
	};
	try {
		fs.writeFileSync(policyFile, JSON.stringify({ ...policy, userHome: os.homedir(), denials }), {
			mode: 0o600,
		});
		const mode =
			policy.mode === "read-only"
				? "read-only"
				: policy.mode === "bypass"
					? "agent-full-access"
					: "workspace-write";
		const safeEnv = codexRunEnv(
			{
				...env,
				RUSUBAN_CODEX_POLICY: policyFile,
				...(control && { RUSUBAN_CODEX_CONTROL: control }),
			},
			mode,
			wrapper,
			disabledServers(env, path.dirname(wrapper), mode === "read-only" && !command),
		);
		client = connectCodex({
			command,
			// Keep the adapter and its App Server out of the worker's worktree. The ACP
			// session supplies the actual cwd, and Windows can remove the worktree on close.
			cwd: path.dirname(wrapper),
			env: safeEnv,
			onUpdate: (event) => {
				if (!prompting || event?.sessionId !== sessionId) return;
				const update = event.update;
				if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
					answer += update.content.text;
					if (update._meta?.jetbrains?.air?.phase === "final_answer")
						finalAnswer += update.content.text;
					step += update.content.text;
					if (step.trim()) onStep?.(short(step.trim()), false);
					if (step.includes("\n") || step.length > 1000) flushStep();
				} else if (update.sessionUpdate === "tool_call") {
					const desktopTool = hasDesktopQa && desktopQaToolOf(update);
					if (desktopTool) desktopQaCalls.set(update.toolCallId, desktopTool);
					flushStep();
					if (answer && !answer.endsWith("\n")) answer += "\n";
					line(`→ ${short(update.title ?? update.kind ?? "tool")}`);
					onStep?.(`using ${update.kind ?? "a tool"}`, true);
				} else if (update.sessionUpdate === "tool_call_update") {
					if (["completed", "failed"].includes(update.status))
						desktopQaCalls.delete(update.toolCallId);
				}
				const incident = failureOf(update._meta);
				if (incident?.severity === "error") failure = incident.title;
				if (update.sessionUpdate === "notice" && update.message) line(short(update.message));
			},
			onPermission: async (request) => {
				const call = request.toolCall ?? {};
				const input = call.rawInput;
				const desktopTool = desktopQaCalls.get(call.toolCallId);
				const allowed = request.options?.find((option) => option.kind === "allow_once");
				// An allowed shell command may need networking. Never grant a persistent approval,
				// a broader permission request, or an approval from another session.
				let why = "Rusuban does not grant this permission.";
				if (
					prompting &&
					request.sessionId === sessionId &&
					allowed &&
					desktopTool &&
					!input?.additionalPermissions
				) {
					desktopQaCalls.delete(call.toolCallId);
					why = await codexDenial(
						policy,
						`mcp__${DESKTOP_QA_MCP}__${desktopTool}`,
						input,
						cwd,
						env.RUSUBAN_RUN,
					);
					if (!why) return allowed.optionId;
				}
				if (
					prompting &&
					request.sessionId === sessionId &&
					typeof input?.command === "string" &&
					!input.additionalPermissions &&
					allowed
				) {
					why = await codexDenial(
						policy,
						"Bash",
						{ command: approvalCommand(input.command) },
						input.cwd ?? cwd,
						env.RUSUBAN_RUN,
					);
					if (!why) return allowed.optionId;
				}
				recordCodexDenial(denials, call.kind ?? "permission", input?.command ?? call.title, why);
				const rejected = request.options?.filter((option) => option.kind === "reject_once") ?? [];
				return (rejected.find((option) => option.optionId === "decline") ?? rejected[0])?.optionId;
			},
			onStderr: (s) => line(`[stderr] ${short(s, 1000)}`),
		});
		const request = (method, params, timeout = ACP_START_MS) => {
			const left = deadline - Date.now();
			if (left <= 0) throw new Error("The Codex run reached its time limit.");
			return client.request(method, params, Math.min(left, timeout));
		};
		const info = await initializeCodex({ request });
		await verifyGuard(request, path.dirname(wrapper));
		const canResume = info.agentCapabilities?.sessionCapabilities?.resume;
		const method = forkOf
			? "session/fork"
			: resume
				? canResume
					? "session/resume"
					: "session/load"
				: "session/new";
		let session = await request(method, {
			cwd,
			mcpServers,
			...(workDir && { additionalDirectories: [workDir] }),
			...(resume && { sessionId: resume }),
		});
		sessionId = session?.sessionId ?? (resume && !forkOf ? resume : null);
		if (!sessionId || (forkOf && sessionId === resume))
			throw new Error("Codex ACP did not open the requested session.");
		session = await setOption(request, { ...session, sessionId }, "mode", mode);
		session = await setOption(request, session, "model", modelId);
		if (effort) session = await setOption(request, session, "reasoning_effort", effort);
		onSession?.(sessionId, effort ? `${modelId}[${effort}]` : modelId);
		prompting = true;
		const result = await request(
			"session/prompt",
			{
				sessionId,
				prompt: [{ type: "text", text: prompt }],
			},
			maxMinutes * 60_000,
		);
		if (result.stopReason !== "end_turn") throw new Error(`Codex stopped: ${result.stopReason}.`);
		const incident = failureOf(result._meta);
		if (incident?.severity === "error" || failure) throw new Error(incident?.title ?? failure);
		code = 0;
		summary = finalAnswer.trim() || answer.trim() || "No final answer: see the log.";
	} catch (error) {
		const detail =
			typeof error.data?.details === "string" ? error.data.details.trim().split("\n")[0] : null;
		summary =
			error.code === -32000
				? "Codex is not signed in. Run rusuban codex login."
				: `${error.method ? `${error.method}: ` : ""}${detail ?? error.message}`;
		limited = limitMessage(summary);
		if (prompting) client?.notify("session/cancel", { sessionId });
		line(summary);
	} finally {
		prompting = false;
		if (sessionId) await client?.request("session/close", { sessionId }, 4000).catch(() => {});
		try {
			await closeCodex(client, control);
		} catch (error) {
			line(error.message);
			if (code === 0) {
				code = -1;
				summary = error.message;
			}
		} finally {
			flushStep();
			fs.closeSync(log);
		}
	}
	let refused = [];
	if (fs.existsSync(denials)) {
		refused = fs.readFileSync(denials, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
		for (const denial of refused)
			fs.appendFileSync(
				logFile,
				`${clock()}  denied: ${denial.tool} ${denial.input} (${denial.reason})\n`,
			);
	}
	return { code, summary, denials: refused, limited };
}
