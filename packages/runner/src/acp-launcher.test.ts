import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import {
	AcpLauncher,
	type AcpProgressMilestone,
	evaluatePermissionPolicy,
	prepareIsolatedWorktree,
	resolveAcpCommand,
	terminateChildProcess,
} from "./acp-launcher.js";

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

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

	it("escalates SIGTERM -> grace -> SIGKILL cleanly when a process ignores SIGTERM", async () => {
		// 1. Cooperative child exits on SIGTERM -> SIGKILL never sent
		const coopSignals: string[] = [];
		const coopChild = Object.assign(new EventEmitter(), {
			pid: 42001,
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill(sig: NodeJS.Signals) {
				coopSignals.push(sig);
				if (sig === "SIGTERM") {
					this.signalCode = "SIGTERM";
					setTimeout(() => this.emit("exit", null, "SIGTERM"), 15);
				}
				return true;
			},
		}) as unknown as ChildProcess;

		const coopRes = await terminateChildProcess(coopChild, { graceMs: 120 });
		assert.equal(coopRes.exited, true);
		assert.equal(coopRes.signalUsed, "SIGTERM");
		assert.deepEqual(coopSignals, ["SIGTERM"]);

		// 2. Stubborn child ignores SIGTERM -> escalates to SIGKILL after graceMs
		const stubbornSignals: string[] = [];
		const stubbornChild = Object.assign(new EventEmitter(), {
			pid: 42002,
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill(sig: NodeJS.Signals) {
				stubbornSignals.push(sig);
				if (sig === "SIGKILL") {
					this.signalCode = "SIGKILL";
					setTimeout(() => this.emit("exit", null, "SIGKILL"), 10);
				}
				return true;
			},
		}) as unknown as ChildProcess;

		const startedAt = Date.now();
		const stubbornRes = await terminateChildProcess(stubbornChild, { graceMs: 80 });
		const elapsedMs = Date.now() - startedAt;
		assert.equal(stubbornRes.exited, true);
		assert.equal(stubbornRes.signalUsed, "SIGKILL");
		assert.deepEqual(stubbornSignals, ["SIGTERM", "SIGKILL"]);
		assert.ok(elapsedMs >= 60, `Expected grace delay before SIGKILL (got ${elapsedMs}ms)`);
	});

	it("emits progress milestones and cancels a hung ACP adapter + grandchild with zero orphans", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-acp-cancel-"));
		const worktreeDir = path.join(tmpDir, "wt");
		await fsp.mkdir(worktreeDir, { recursive: true });

		const hungAdapterPath = path.join(tmpDir, "hung-acp.mjs");
		await fsp.writeFile(
			hungAdapterPath,
			`
import { spawn } from "node:child_process";
import readline from "node:readline";

// Ignore SIGTERM on POSIX to verify grace -> SIGKILL fallback
process.on("SIGTERM", () => {});

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const keepAlive = setInterval(() => {}, 1000);
let grandchild = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "sess-hung" } });
    return;
  }
  if (msg.method === "session/prompt") {
    grandchild = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
      stdio: "ignore",
      windowsHide: true,
    });
    send({
      method: "session/update",
      params: {
        sessionId: "sess-hung",
        adapterPid: process.pid,
        grandchildPid: grandchild.pid,
        update: { sessionUpdate: "agent_message_chunk", text: "Spawning build worker" },
      },
    });
    // Deliberately never respond to session/prompt (simulates frozen ACP run)
  }
});
void keepAlive;
`,
			"utf8",
		);

		let adapterPid = 0;
		let grandchildPid = 0;
		const milestones: AcpProgressMilestone[] = [];
		const launcher = new AcpLauncher({ cancelGraceMs: 120 });

		try {
			let readyResolve!: () => void;
			const ready = new Promise<void>((resolve) => {
				readyResolve = resolve;
			});

			const runPromise = launcher.run(
				{
					runId: "run-hung-1",
					harness: "codex",
					repoDir: tmpDir,
					worktreeDir,
					prompt: "Hang until cancelled",
					role: "dev",
					mcpUrl: "https://cloud.example.com/mcp",
					mcpBearerToken: "tok",
				},
				{
					commandOverrides: { codex: [process.execPath, hungAdapterPath] },
					onEvent: (ev) => {
						if (ev.type === "session/update") {
							const update = ev.payload.update as { adapterPid?: number; grandchildPid?: number };
							if (typeof update.adapterPid === "number") adapterPid = update.adapterPid;
							if (typeof update.grandchildPid === "number") grandchildPid = update.grandchildPid;
							if (adapterPid > 0 && grandchildPid > 0) readyResolve();
						}
					},
					onProgress: (m) => milestones.push(m),
				},
			);

			await ready;
			assert.equal(launcher.hasActiveRun("run-hung-1"), true);
			assert.ok(isPidAlive(adapterPid));
			assert.ok(isPidAlive(grandchildPid));
			assert.ok(milestones.some((m) => m.phase === "starting"));
			assert.ok(
				milestones.some(
					(m) => m.phase === "running" && m.message.includes("Spawning build worker"),
				),
			);

			const cancelled = await launcher.cancel("run-hung-1", "Watchdog stall timeout");
			assert.equal(cancelled, true);

			const result = await runPromise;
			assert.equal(result.ok, false);
			assert.equal(result.cancelled, true);
			assert.equal(result.stopReason, "cancelled");
			assert.equal(launcher.hasActiveRun("run-hung-1"), false);

			// Allow brief OS reap window and verify zero orphan processes remain
			await new Promise((r) => setTimeout(r, 120));
			assert.equal(isPidAlive(adapterPid), false, "ACP adapter process should be terminated");
			assert.equal(isPidAlive(grandchildPid), false, "Grandchild process should not be orphaned");
		} finally {
			await launcher.cancelAll("test cleanup");
			for (const pid of [grandchildPid, adapterPid]) {
				if (pid > 0 && isPidAlive(pid)) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
