import fs from "node:fs";
import readline from "node:readline";

const trace = process.env.FAKE_ACP_TRACE;
const send = (payload) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
const options = [
	{ id: "mode", category: "mode", currentValue: "agent" },
	{ id: "model", category: "model", currentValue: "agent-default" },
	{ id: "reasoning_effort", currentValue: "medium" },
];
let sessionId;
let prompt;
let desktopQa;
const update = (kind, fields) =>
	send({
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: kind, ...fields } },
	});
const message = (role, text, messageId) =>
	update(`${role}_message_chunk`, { messageId, content: { type: "text", text } });
const approval = (id, command, additionalPermissions) =>
	send({
		id,
		method: "session/request_permission",
		params: {
			sessionId,
			toolCall: {
				toolCallId: id,
				...((command || additionalPermissions) && { rawInput: { command, additionalPermissions } }),
			},
			options: [
				{ kind: "allow_once", optionId: "allow_once" },
				{ kind: "allow_always", optionId: "always" },
				{ kind: "reject_once", optionId: "cancel" },
				{ kind: "reject_once", optionId: "decline" },
			],
		},
	});
const desktopCall = (id, server, additionalPermissions) => {
	update("tool_call", {
		toolCallId: id,
		kind: "execute",
		title: `${server}: screenshot`,
		rawInput: { server, tool: "screenshot", arguments: {} },
		_meta: { is_mcp_tool_call: true },
	});
	approval(id, null, additionalPermissions);
};
for await (const line of readline.createInterface({ input: process.stdin })) {
	const req = JSON.parse(line);
	fs.appendFileSync(trace, `${JSON.stringify(req)}\n`);
	let result;
	switch (req.method) {
		case "initialize":
			result = { protocolVersion: 1, _meta: { sessionRead: { supported: true } } };
			break;
		case "_codex/hooks/list": {
			const { hooks } = JSON.parse(process.env.CODEX_CONFIG || "{}");
			result = {
				hooks: process.env.FAKE_ACP_NO_GUARD
					? []
					: [
							{
								key: "guard",
								currentHash: "test-hash",
								enabled: true,
								source: "sessionFlags",
								eventName: "preToolUse",
								command: hooks?.PreToolUse[0].hooks[0].command,
								trustStatus: "untrusted",
							},
						],
			};
			break;
		}
		case "_codex/hooks/trust":
			result = { trusted: req.params.hooks[0].currentHash === "test-hash" };
			break;
		case "session/list":
			result = req.params.cursor
				? {
						sessions: [
							{
								sessionId: "native",
								title: "Work on #7",
								cwd: process.env.FAKE_ACP_PROJECT,
								updatedAt: "2026-12-03T08:30:00Z",
							},
						],
					}
				: {
						nextCursor: "page2",
						sessions: [{ sessionId: "outside", cwd: `${process.env.FAKE_ACP_PROJECT}-other` }],
					};
			break;
		case "_session/read":
			sessionId = req.params.sessionId;
			message("user", "Work on #7", "user");
			message("agent", "The code ", "assistant");
			message("agent", "is ready ✓.", "assistant");
			result = {};
			break;
		case "session/new":
		case "session/load":
		case "session/fork":
			sessionId = req.method === "session/load" ? req.params.sessionId : "rusuban-session";
			desktopQa = req.params.mcpServers?.some((server) => server.name === "rusuban_desktop_qa");
			if (req.method === "session/load") message("agent", "This is old history.", "old");
			result = { sessionId, configOptions: options };
			break;
		case "session/set_config_option":
			if (!process.env.FAKE_ACP_REJECT_MODEL || req.params.configId !== "model")
				options.find((item) => item.id === req.params.configId).currentValue = req.params.value;
			result = { configOptions: options };
			break;
		case "session/prompt":
			if (process.env.FAKE_ACP_LIMIT) {
				result = {
					stopReason: "end_turn",
					_meta: {
						jetbrains: {
							air: {
								sessionFailure: { severity: "error", title: "You've hit your usage limit." },
							},
						},
					},
				};
				break;
			}
			prompt = req.id;
			message("agent", "Working…", "commentary");
			update("tool_call", { toolCallId: "tool", kind: "execute", title: "Checking the project" });
			if (desktopQa) desktopCall("desktop-1", "rusuban_desktop_qa");
			else approval("permission-1", "gh pr merge 7");
			continue;
		case "session/close":
			result = {};
			break;
		default:
			if (req.id === "permission-1") approval("permission-2", "gh issue view 7");
			if (req.id === "desktop-1") desktopCall("desktop-2", "another_server");
			if (req.id === "desktop-2")
				desktopCall("desktop-3", "rusuban_desktop_qa", { network: { enabled: true } });
			if (req.id === "permission-2" || req.id === "desktop-3") {
				update("agent_message_chunk", {
					content: { type: "text", text: "Codex completed the run ✓." },
					_meta: { jetbrains: { air: { phase: "final_answer" } } },
				});
				send({ id: prompt, result: { stopReason: "end_turn" } });
			}
			continue;
	}
	send({ id: req.id, result });
}
