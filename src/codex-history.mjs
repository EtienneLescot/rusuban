import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { acpEnv, connectCodex, initializeCodex } from "./acp.mjs";
import { homePath } from "./home.mjs";

export const conversationId = (id, provider) => (provider === "codex" ? `codex-${id}` : id);

const ID = /^[\w-]{1,128}$/;
const MAX_RESULT = 2048;
const cut = (s, size) => (s.length > size ? `${s.slice(0, size)}…` : s);
const text = (value) => (typeof value === "string" ? value : "");
const resultText = (content) =>
	(Array.isArray(content) ? content : [])
		.map((part) => text(part?.content?.text) || text(part?.text))
		.filter(Boolean)
		.join("\n");

// Translate replayed ACP messages into the reader's existing text and tool entries. ACP sends
// text and tool output in chunks, and may finish tools in an order different from their starts.
function transcriptOf(row, file) {
	const fd = fs.openSync(file, "wx", 0o600);
	const hash = crypto.createHash("sha256");
	const write = (value) => {
		const line = `${JSON.stringify(value)}\n`;
		hash.update(line);
		fs.writeSync(fd, line);
	};
	const tools = new Map();
	let message;
	const flush = () => {
		if (!message) return;
		write({
			type: message.role,
			message: { role: message.role, content: message.text },
		});
		message = null;
	};
	const showTool = ({ name, input, output, error }) => {
		if (!name) return;
		write({
			type: "assistant",
			message: { content: [{ type: "tool_use", name, input }] },
		});
		if (output)
			write({
				type: "user",
				message: {
					content: [{ type: "tool_result", content: cut(output, MAX_RESULT), is_error: error }],
				},
			});
		if (output && !error && /\bgh pr create\b/i.test(text(input?.command || input?.description))) {
			for (const link of output.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g))
				write({
					type: "pr-link",
					prRepository: link[1],
					prNumber: Number(link[2]),
					prUrl: link[0],
				});
		}
	};
	write({
		cwd: row.cwd,
		entrypoint: "codex",
		type: "ai-title",
		aiTitle: cut(text(row.title), 100),
	});
	const update = (u) => {
		const kind = u.sessionUpdate;
		if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
			const role = kind === "user_message_chunk" ? "user" : "assistant";
			const part = u.content?.type === "text" ? text(u.content.text) : "";
			if (message && (message.role !== role || message.id !== u.messageId)) flush();
			message ??= { role, id: u.messageId, text: "" };
			message.text += part;
		} else if (kind === "session_info_update" && u.title) {
			write({ type: "ai-title", aiTitle: cut(text(u.title), 100) });
		} else if (kind === "tool_call" || kind === "tool_call_update") {
			flush();
			const tool = tools.get(u.toolCallId) ?? { output: "" };
			if (kind === "tool_call" || u.title || u.kind) {
				tool.name ??= u.kind ?? "Tool";
				tool.input ??= u.rawInput ?? { description: u.title ?? "" };
			}
			const delta =
				text(u._meta?.terminal_output_delta?.data) || text(u._meta?.terminal_output?.data);
			tool.output = cut(tool.output + delta, MAX_RESULT);
			if (["completed", "failed"].includes(u.status) || u._meta?.terminal_exit) {
				tool.output =
					tool.output ||
					resultText(u.content) ||
					(typeof u.rawOutput === "string" ? u.rawOutput : "");
				tool.error = u.status === "failed";
				showTool(tool);
				tools.delete(u.toolCallId);
			} else tools.set(u.toolCallId, tool);
		}
	};
	return {
		update,
		close() {
			try {
				flush();
				for (const tool of tools.values()) showTool(tool);
				return hash.digest("hex");
			} finally {
				fs.closeSync(fd);
			}
		},
	};
}

// Read-only replay leaves even a conversation open in Codex Desktop available for the dashboard.
// The cache lives with Rusuban. A failed replay keeps the last full file and can retry next pass.
export async function scanCodex({ related, runs, previous, command, now }) {
	const files = {};
	const dir = homePath("hub/codex");
	let client;
	let pending;
	let error;
	try {
		client = connectCodex({
			command,
			env: acpEnv(),
			onUpdate: ({ sessionId, update }) => {
				if (pending && sessionId === pending.id) pending.transcript.update(update);
			},
		});
		const info = await initializeCodex(client);
		if (!info._meta?.sessionRead?.supported)
			throw new Error("The Codex ACP adapter does not support read-only history.");
		const seen = new Set();
		const listed = new Map();
		let cursor;
		do {
			const page = await client.request("session/list", cursor ? { cursor } : {});
			for (const row of page.sessions ?? [])
				if (ID.test(row.sessionId ?? "") && related(row)) listed.set(row.sessionId, row);
			cursor = page.nextCursor;
			if (cursor && seen.has(cursor)) throw new Error("Codex ACP repeated a history page.");
			seen.add(cursor);
		} while (cursor);
		for (const [id, r] of runs)
			if (!listed.has(id) && ID.test(id) && r.cwd)
				listed.set(id, { sessionId: id, cwd: r.cwd, updatedAt: r.endedAt ?? r.startedAt });
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const [id, row] of listed) {
			const file = path.join(dir, `${id}.jsonl`);
			const prior = previous[file];
			const run = runs.get(id);
			const stamp = JSON.stringify([row.cwd, row.updatedAt, row.title, run?.state, run?.endedAt]);
			const updatedAt = Number.isFinite(Date.parse(row.updatedAt)) ? row.updatedAt : null;
			const mtime = Date.parse(updatedAt ?? "") || 0;
			const current = prior?.stamp === stamp && fs.existsSync(file);
			if (current && now - mtime >= 120_000 && run?.state !== "running") {
				files[file] = prior;
				continue;
			}
			const tmp = `${file}.tmp-${process.pid}`;
			try {
				await fs.promises.rm(tmp, { force: true });
				const transcript = transcriptOf(row, tmp);
				pending = { id, transcript };
				let hash;
				try {
					await client.request("_session/read", { sessionId: id, cwd: row.cwd });
				} finally {
					pending = null;
					hash = transcript.close();
				}
				const same = hash === prior?.hash && fs.existsSync(file);
				if (!same) await fs.promises.rename(tmp, file);
				files[file] = {
					id,
					stamp,
					mtime,
					hash,
					firstAt: prior?.firstAt ?? run?.startedAt ?? updatedAt,
					revision: same ? prior.revision : (prior?.revision ?? 0) + 1,
				};
			} catch (e) {
				// A just-started or deleted session can be missing from the thread store.
				if (e.code !== -32002) {
					if (prior) files[file] = prior;
					error ??= e.message;
				}
			} finally {
				await fs.promises.rm(tmp, { force: true });
			}
		}
		for (const file of Object.keys(previous))
			if (!files[file] && path.dirname(file) === dir) await fs.promises.rm(file, { force: true });
	} catch (e) {
		return { files: { ...previous, ...files }, error: e.message };
	} finally {
		await client?.close();
	}
	return { files, error: error ?? null };
}
