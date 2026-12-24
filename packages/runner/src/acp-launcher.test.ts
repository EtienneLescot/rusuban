import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
	AcpLauncher,
	evaluatePermissionPolicy,
	prepareIsolatedWorktree,
	resolveAcpCommand,
} from "./acp-launcher.js";

describe("AcpLauncher with real stdio JSON-RPC ACP adapter", () => {
	it("injects role-scoped MCP config, streams updates, and enforces FR-091 permissions", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-acp-test-"));
		const worktreeDir = path.join(tmpDir, "wt");
		await fsp.mkdir(worktreeDir, { recursive: true });

		const fakeAdapterPath = path.join(tmpDir, "fake-acp.mjs");
		await fsp.writeFile(
			fakeAdapterPath,
			`
import readline from "node:readline";

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let savedSessionConfig = null;
let pendingPromptId = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    savedSessionConfig = msg.params;
    send({ id: msg.id, result: { sessionId: "sess-123" } });
    return;
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    send({
      method: "session/update",
      params: { sessionId: "sess-123", update: { sessionUpdate: "agent_message_chunk", text: "Checking..." } },
    });
    // Ask permission for safe tool AND forbidden FR-091 tool
    send({
      id: "perm-safe",
      method: "session/request_permission",
      params: {
        toolCall: { title: "Run tests", rawInput: { server: "rusuban", tool: "qa_run_refract" } },
        options: [{ optionId: "opt-allow", kind: "allow_once" }],
      },
    });
    send({
      id: "perm-fr091",
      method: "session/request_permission",
      params: {
        toolCall: { title: "Self-approve", rawInput: { server: "rusuban", tool: "decision_approve_card" } },
        options: [{ optionId: "opt-allow", kind: "allow_once" }],
      },
    });
    return;
  }
  if (msg.id === "perm-fr091" && msg.result) {
    send({
      method: "session/update",
      params: {
        sessionId: "sess-123",
        mcpServersCount: savedSessionConfig.mcpServers.length,
        mcpRoleHeader: savedSessionConfig.mcpServers[0].headers.find((h) => h.name === "X-Rusuban-Role")?.value,
        fr091Outcome: msg.result.outcome.outcome,
      },
    });
    send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`,
			"utf8",
		);

		try {
			const events: Array<{ runId: string; type: string; payload: Record<string, unknown> }> = [];
			const launcher = new AcpLauncher();
			const result = await launcher.run(
				{
					runId: "run-acp-1",
					harness: "codex",
					repoDir: tmpDir,
					worktreeDir,
					prompt: "Verify timeline scrubbing",
					role: "qa-critic",
					mcpUrl: "https://cloud.example.com/mcp",
					mcpBearerToken: "mcp-tok-secret",
				},
				{
					commandOverrides: { codex: [process.execPath, fakeAdapterPath] },
					onEvent: (ev) => events.push(ev),
				},
			);

			assert.equal(result.ok, true);
			assert.equal(result.sessionId, "sess-123");
			assert.equal(result.stopReason, "end_turn");
			assert.equal(result.updatesCount, 2);

			const permEvents = events.filter((e) => e.type === "session/permission");
			assert.equal(permEvents.length, 2);
			assert.equal(permEvents[0]?.payload.decision, "approved");
			assert.equal(permEvents[1]?.payload.decision, "denied");

			const lastUpdate = events.filter((e) => e.type === "session/update").at(-1)?.payload
				.update as Record<string, unknown>;
			assert.equal(lastUpdate.mcpServersCount, 1);
			assert.equal(lastUpdate.mcpRoleHeader, "qa-critic");
			assert.equal(lastUpdate.fr091Outcome, "cancelled");
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("blocks MCP-prefixed FR-091 tools and rejects path traversal in runId", async () => {
		const allowOpt = [{ optionId: "opt-allow", kind: "allow_once" }];
		assert.equal(
			evaluatePermissionPolicy({
				toolCall: { rawInput: { tool: "mcp__rusuban__decision_approve_card" } },
				options: allowOpt,
			}),
			undefined,
		);
		assert.equal(
			evaluatePermissionPolicy({
				toolCall: { rawInput: { tool: "rusuban:waiver_grant" } },
				options: allowOpt,
			}),
			undefined,
		);
		assert.equal(
			evaluatePermissionPolicy({
				toolCall: { title: "rusuban/rc_grant_waiver" },
				options: allowOpt,
			}),
			undefined,
		);
		assert.equal(
			evaluatePermissionPolicy({
				toolCall: { rawInput: { tool: "mcp__rusuban__qa_run_refract" } },
				options: allowOpt,
			}),
			"opt-allow",
		);

		await assert.rejects(
			() => prepareIsolatedWorktree("/tmp/repo", "../../etc/pwn"),
			/Invalid runId/,
		);
		await assert.rejects(
			() => prepareIsolatedWorktree("/tmp/repo", "run/../../escape"),
			/Invalid runId/,
		);
	});

	it("resolves antigravity (agy), claude, codex, and opencode ACP commands cleanly", () => {
		assert.deepEqual(resolveAcpCommand("antigravity"), ["agy", "acp"]);
		assert.deepEqual(resolveAcpCommand("agy"), ["agy", "acp"]);
		assert.deepEqual(resolveAcpCommand("opencode"), ["opencode", "acp"]);
		assert.ok(resolveAcpCommand("codex").length >= 1);
		assert.ok(resolveAcpCommand("claude").length >= 1);
	});
});
