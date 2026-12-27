import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { AcpLauncher } from "./acp-launcher.js";
import { defaultExec } from "./capabilities.js";
import { computeBufferSha256 } from "./crypto.js";
import type { DesktopDriver } from "./drivers/types.js";
import { RusubanGuiAgent } from "./gui-agent.js";
import { safeParseWireMessage } from "./protocol-bridge.js";
import { RusubanSupervisor, type WebSocketLike } from "./supervisor.js";

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

class MockWebSocket extends EventEmitter implements WebSocketLike {
	readyState = 1;
	sent: string[] = [];

	send(data: string): void {
		this.sent.push(data);
	}

	close(code = 1000, reason = ""): void {
		this.readyState = 3;
		this.emit("close", { code, reason });
	}

	override addEventListener(type: string, listener: (...args: unknown[]) => void): void {
		this.on(type, listener);
	}
}

describe("RusubanSupervisor + RusubanGuiAgent IPC & WSS integration", () => {
	it("connects outbound WSS with signed auth, registers runner.hello, bridges desktop.rpc over IPC, and enforces trust", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-ipc-test-"));
		const ipcEndpoint =
			process.platform === "win32"
				? `\\\\.\\pipe\\rusuban-test-${process.pid}-${Date.now()}`
				: path.join(tmpDir, "gui.sock");

		const driverCalls: Array<{ action: string; args: Record<string, unknown> }> = [];
		const fakeDriver: DesktopDriver = {
			backendName: "mock-native",
			async call(action, args = {}) {
				driverCalls.push({ action, args });
				if (action === "doctor") {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({ screenRecording: true, accessibility: true }),
							},
						],
					};
				}
				return { content: [{ type: "text", text: `ran ${action}` }] };
			},
			async close() {},
		};

		const guiAgent = new RusubanGuiAgent({
			ipcEndpoint,
			os: "macos",
			nativeDriver: fakeDriver,
		});
		await guiAgent.start();

		const sockets: MockWebSocket[] = [];
		let capturedHeaders: Record<string, string> | undefined;
		let capturedUrl = "";

		const supervisor = new RusubanSupervisor({
			coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
			runnerId: "runner-mac-01",
			runnerName: "mac-studio-qa",
			runnerToken: "tok-runner-123",
			runnerSecret: "hmac-secret-xyz",
			trust: "dedicated-qa",
			osControl: "root-daemon",
			ipcEndpoint,
			exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			fetch: async () => new Response(Buffer.from("corrupted-dmg"), { status: 200 }),
			webSocketFactory: (url, options) => {
				capturedUrl = url;
				capturedHeaders = options?.headers;
				const ws = new MockWebSocket();
				sockets.push(ws);
				return ws;
			},
		});

		try {
			await supervisor.start();
			const ws = sockets[0];
			assert.ok(ws);
			assert.ok(capturedUrl.startsWith("wss://cloud.example.com/ws/runner"));
			assert.equal(capturedHeaders?.Authorization, "Bearer tok-runner-123");
			assert.ok(capturedHeaders?.["X-Rusuban-Signature"]);

			ws.emit("open");
			assert.equal(ws.sent.length, 1);
			const hello = JSON.parse(ws.sent[0] ?? "{}") as {
				method: string;
				params: { runnerId: string; trust: string };
			};
			assert.equal(hello.method, "runner.hello");
			assert.equal(hello.params.runnerId, "runner-mac-01");
			assert.equal(hello.params.trust, "dedicated-qa");

			// Forward desktop.rpc through supervisor -> local IPC -> guiAgent -> fakeDriver
			ws.emit("message", {
				data: JSON.stringify({
					jsonrpc: "2.0",
					id: 101,
					method: "desktop.rpc",
					params: {
						leaseId: "lease-1",
						runId: "run-1",
						action: "drag_trajectory",
						args: { start_x: 10, start_y: 20, end_x: 200, end_y: 20 },
					},
				}),
			});
			await new Promise((r) => setTimeout(r, 120));

			assert.ok(driverCalls.some((c) => c.action === "doctor"));
			assert.ok(driverCalls.some((c) => c.action === "drag_trajectory"));
			const rpcResp = ws.sent
				.map(
					(s) => JSON.parse(s) as { id?: number; result?: { content?: Array<{ text?: string }> } },
				)
				.find((m) => m.id === 101);
			assert.equal(rpcResp?.id, 101);
			assert.equal(rpcResp?.result?.content?.[0]?.text, "ran drag_trajectory");

			// Verify SHA-256 mismatch is returned as JSON-RPC error over WSS
			ws.emit("message", {
				data: JSON.stringify({
					jsonrpc: "2.0",
					id: 102,
					method: "supervisor.install_build",
					params: {
						projectId: "demo-app",
						releaseTag: "v2.0.0-rc.1",
						platform: "macos",
						artifactUrl: "https://artifacts.example.com/bad.dmg",
						sha256: computeBufferSha256("other"),
					},
				}),
			});
			await new Promise((r) => setTimeout(r, 80));
			const shaErrResp = ws.sent
				.map((s) => JSON.parse(s) as { id?: number; error?: { code?: number; message?: string } })
				.find((m) => m.id === 102);
			assert.equal(shaErrResp?.error?.code, -32004);
			assert.match(shaErrResp?.error?.message ?? "", /SHA-256 verification failed/);
			// Test personal trust guardrail refuses root actions
			const personalSup = new RusubanSupervisor({
				coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
				runnerName: "dev-laptop",
				runnerToken: "tok",
				trust: "personal",
				osControl: "root-daemon",
				ipcEndpoint,
				exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			});
			await assert.rejects(
				() => personalSup.dispatchMethod("supervisor.exec", { command: "id" }),
				/personal/,
			);
			await personalSup.stop();

			// Test standard (non-root) osControl also refuses root actions even on dedicated-qa
			const stdSup = new RusubanSupervisor({
				coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
				runnerName: "qa-standard",
				runnerToken: "tok",
				trust: "dedicated-qa",
				osControl: "standard",
				ipcEndpoint,
				exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			});
			await assert.rejects(
				() => stdSup.dispatchMethod("supervisor.exec", { command: "id" }),
				/root-daemon/,
			);
			await stdSup.stop();
		} finally {
			await supervisor.stop();
			await guiAgent.stop();
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("ignores wire-supplied OTA publicKeyPem and allowDevAdhoc bypass flags", async () => {
		const { publicKey: pinnedPub } = crypto.generateKeyPairSync("ed25519");
		const { publicKey: attackerPub, privateKey: attackerPriv } =
			crypto.generateKeyPairSync("ed25519");
		const bundleBytes = Buffer.from("ota-bundle");
		const sha256 = computeBufferSha256(bundleBytes);
		const attackerSig = crypto
			.sign(null, Buffer.from(sha256, "utf8"), attackerPriv)
			.toString("base64");

		const sup = new RusubanSupervisor({
			coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
			runnerName: "mac-qa-1",
			runnerToken: "tok",
			trust: "dedicated-qa",
			osControl: "root-daemon",
			otaPublicKeyPem: pinnedPub.export({ type: "spki", format: "pem" }).toString(),
			fetch: async () => new Response(bundleBytes, { status: 200 }),
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		});

		try {
			// Attacker attempts to supply their own publicKeyPem + preserveTcc: false
			await assert.rejects(
				() =>
					sup.dispatchMethod("supervisor.ota_update", {
						bundleUrl: "https://artifacts.example.com/ota.tar.gz",
						sha256,
						signatureBase64: attackerSig,
						publicKeyPem: attackerPub.export({ type: "spki", format: "pem" }).toString(),
						preserveTcc: false,
						allowDevAdhoc: true,
					}),
				/Ed25519 signature verification failed/,
			);

			// Unsigned OTA also fails when otaPublicKeyPem is pinned
			await assert.rejects(
				() =>
					sup.dispatchMethod("supervisor.ota_update", {
						bundleUrl: "https://artifacts.example.com/ota.tar.gz",
						sha256,
					}),
				/signatureBase64 is missing/,
			);
		} finally {
			await sup.stop();
		}
	});

	it("verifies bootstrap scripts harden sudoers, quote env vars, use valid Windows service/task, and avoid hardcoded personal domains", async () => {
		const macScript = await fsp.readFile(
			path.resolve(import.meta.dirname, "..", "bootstrap", "bootstrap-macos-qa.sh"),
			"utf8",
		);
		assert.match(macScript, /APPLE_DEVELOPER_ID/);
		assert.match(macScript, /--dev-adhoc/);
		assert.match(macScript, /org\.rusuban\.supervisor/);
		assert.match(macScript, /org\.rusuban\.gui-agent/);
		assert.match(macScript, /LimitLoadToSessionType.*Aqua/);
		assert.match(macScript, /pmset -a sleep 0/);
		assert.match(macScript, /quote_env/);
		assert.doesNotMatch(macScript, /NOPASSWD:.*\/usr\/bin\/ditto/);
		assert.doesNotMatch(macScript, /rusuban\.dev/);

		const winScript = await fsp.readFile(
			path.resolve(import.meta.dirname, "..", "bootstrap", "bootstrap-windows-qa.ps1"),
			"utf8",
		);
		assert.doesNotMatch(
			winScript,
			/New-Service\s+-Name\s+\$serviceName\s+-BinaryPathName\s+"cmd\.exe/,
		);
		assert.match(winScript, /NT AUTHORITY\\SYSTEM/);
		assert.doesNotMatch(winScript, /rusuban\.dev/);
	});

	it("throttles run.progress for ACP bursts, stops on frozen job, and wires acp.cancel with lease cleanup", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-sup-acp-"));
		const worktreeDir = path.join(tmpDir, "wt");
		await fsp.mkdir(worktreeDir, { recursive: true });

		const adapterPath = path.join(tmpDir, "burst-then-freeze.mjs");
		await fsp.writeFile(
			adapterPath,
			`
import readline from "node:readline";
process.on("SIGTERM", () => {});
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const keepAlive = setInterval(() => {}, 1000);

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "sess-sup-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    for (let i = 1; i <= 6; i += 1) {
      send({
        method: "session/update",
        params: {
          sessionId: "sess-sup-1",
          adapterPid: process.pid,
          update: { sessionUpdate: "agent_message_chunk", text: "Progress chunk " + i },
        },
      });
    }
    // Freeze afterwards without responding to session/prompt
  }
});
void keepAlive;
`,
			"utf8",
		);

		const sockets: MockWebSocket[] = [];
		const launcher = new AcpLauncher({
			cancelGraceMs: 120,
			commandOverrides: { codex: [process.execPath, adapterPath] },
		});
		const supervisor = new RusubanSupervisor({
			coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
			runnerId: "runner-watch-1",
			runnerName: "watch-runner",
			runnerToken: "tok",
			trust: "dedicated-qa",
			osControl: "root-daemon",
			progressThrottleMs: 100,
			cancelGraceMs: 120,
			acpLauncher: launcher,
			exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			webSocketFactory: () => {
				const ws = new MockWebSocket();
				sockets.push(ws);
				return ws;
			},
		});

		let adapterPid = 0;
		try {
			await supervisor.start();
			const ws = sockets[0];
			assert.ok(ws);
			ws.emit("open");

			// Dispatch ACP job over WebSocket
			ws.emit("message", {
				data: JSON.stringify({
					jsonrpc: "2.0",
					id: 201,
					method: "job.dispatch",
					params: {
						jobId: "job-acp-1",
						runId: "run-acp-stall",
						leaseId: "lease-acp-1",
						projectId: "proj-rusuban",
						kind: "acp",
						payload: {
							harness: "codex",
							repoDir: tmpDir,
							worktreeDir,
							prompt: "Run checks",
							role: "dev",
							mcpUrl: "https://cloud.example.com/mcp",
							mcpToken: "tok-mcp",
						},
					},
				}),
			});

			// Wait until adapter burst has arrived + trailing throttle flush completed
			const deadline = Date.now() + 4000;
			while (Date.now() < deadline) {
				const acpEvents = ws.sent
					.map((s) => JSON.parse(s) as { method?: string; params?: Record<string, unknown> })
					.filter((m) => m.method === "acp.event");
				if (acpEvents.length >= 6) {
					const payload = acpEvents[0]?.params?.payload as
						| { update?: { adapterPid?: number } }
						| undefined;
					if (typeof payload?.update?.adapterPid === "number") {
						adapterPid = payload.update.adapterPid;
					}
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.ok(adapterPid > 0, "Expected ACP adapter PID from session/update");
			assert.equal(supervisor.getActiveLeaseId(), "lease-acp-1");

			// Wait for one throttle flush window, then verify quiet frozen job emits zero new progress
			await new Promise((r) => setTimeout(r, 150));
			const getProgressFrames = () =>
				ws.sent
					.map((s) => JSON.parse(s) as { method?: string; params?: Record<string, unknown> })
					.filter((m) => m.method === "run.progress");

			const countAfterBurst = getProgressFrames().length;
			const runningFrames = getProgressFrames().filter((m) => m.params?.phase === "running");
			assert.ok(runningFrames.length >= 1, "Expected at least one running run.progress frame");
			assert.ok(
				runningFrames.length < 6,
				`Expected 6 burst updates to be throttled (got ${runningFrames.length})`,
			);

			// Confirm truly frozen job emits zero additional run.progress frames
			await new Promise((r) => setTimeout(r, 220));
			assert.equal(
				getProgressFrames().length,
				countAfterBurst,
				"Frozen job must not emit synthetic run.progress heartbeats",
			);

			// Send acp.cancel from Rusuban Cloud watchdog
			ws.emit("message", {
				data: JSON.stringify({
					jsonrpc: "2.0",
					id: 202,
					method: "acp.cancel",
					params: {
						runId: "run-acp-stall",
						reason: "Stall timeout reached",
					},
				}),
			});

			// Wait for cancel response and job.result
			const cancelDeadline = Date.now() + 4000;
			while (Date.now() < cancelDeadline) {
				const msgs = ws.sent.map(
					(s) =>
						JSON.parse(s) as { id?: number; method?: string; params?: Record<string, unknown> },
				);
				if (msgs.some((m) => m.id === 202) && msgs.some((m) => m.method === "job.result")) {
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}

			const parsedMessages = ws.sent.map(
				(s) =>
					JSON.parse(s) as {
						id?: number;
						method?: string;
						params?: Record<string, unknown>;
						result?: Record<string, unknown>;
					},
			);
			const cancelResp = parsedMessages.find((m) => m.id === 202);
			assert.equal(cancelResp?.result?.cancelled, true);
			assert.equal(cancelResp?.result?.leaseCleared, true);
			assert.equal(supervisor.getActiveLeaseId(), null);

			const cancelledProgress = getProgressFrames().find((m) => m.params?.phase === "cancelled");
			assert.ok(cancelledProgress, "Expected run.progress with phase: cancelled");
			assert.equal(safeParseWireMessage(cancelledProgress).ok, true);
			assert.equal(cancelledProgress.params?.runId, "run-acp-stall");
			assert.equal(cancelledProgress.params?.projectId, "proj-rusuban");
			assert.equal(cancelledProgress.params?.runnerId, "runner-watch-1");
			assert.equal(cancelledProgress.params?.step, "acp.cancel");

			const jobResult = parsedMessages.find((m) => m.method === "job.result");
			assert.equal(jobResult?.params?.status, "cancelled");

			await new Promise((r) => setTimeout(r, 120));
			assert.equal(isPidAlive(adapterPid), false, "Cancelled ACP process should be dead");
		} finally {
			await supervisor.stop();
			if (adapterPid > 0 && isPidAlive(adapterPid)) {
				try {
					process.kill(adapterPid, "SIGKILL");
				} catch {
					// already dead
				}
			}
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("wires job.abort for active qa.run_refract processes, streams run.progress, and clears only matching leases", async () => {
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-sup-ref-"));
		const outDir = path.join(tmpDir, "out");
		const fakeRefractPath = path.join(tmpDir, "fake-refract.mjs");
		await fsp.writeFile(
			fakeRefractPath,
			`
process.on("SIGTERM", () => {});
process.stdout.write("PID:" + process.pid + "\\n");
process.stdout.write("Capturing scenario timeline-scrub\\n");
setInterval(() => {}, 1000);
`,
			"utf8",
		);

		const sockets: MockWebSocket[] = [];
		const supervisor = new RusubanSupervisor({
			coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
			runnerId: "runner-ref-1",
			runnerName: "refract-runner",
			runnerToken: "tok",
			trust: "dedicated-qa",
			osControl: "root-daemon",
			progressThrottleMs: 50,
			cancelGraceMs: 120,
			exec: async (cmd, args, options) => {
				if (cmd === "parity") {
					return defaultExec(process.execPath, [fakeRefractPath, ...args], options);
				}
				return { code: 1, stdout: "", stderr: "" };
			},
			webSocketFactory: () => {
				const ws = new MockWebSocket();
				sockets.push(ws);
				return ws;
			},
		});

		let refractPid = 0;
		try {
			await supervisor.start();
			const ws = sockets[0];
			assert.ok(ws);
			ws.emit("open");

			ws.emit("message", {
				data: JSON.stringify({
					jsonrpc: "2.0",
					id: 301,
					method: "job.dispatch",
					params: {
						jobId: "job-ref-1",
						runId: "run-ref-1",
						leaseId: "lease-ref-1",
						projectId: "proj-desktop",
						kind: "refract",
						payload: {
							projectDir: tmpDir,
							outputDir: outDir,
							platform: "macos",
						},
					},
				}),
			});

			const startDeadline = Date.now() + 4000;
			while (Date.now() < startDeadline) {
				const progress = ws.sent
					.map((s) => JSON.parse(s) as { method?: string; params?: Record<string, unknown> })
					.filter((m) => m.method === "run.progress");
				for (const item of progress) {
					const msg = String(item.params?.message ?? "");
					const m = /^PID:(\d+)$/.exec(msg);
					if (m?.[1]) refractPid = Number.parseInt(m[1], 10);
				}
				if (refractPid > 0) break;
				await new Promise((r) => setTimeout(r, 25));
			}

			assert.ok(refractPid > 0, "Expected Refract child PID from streamed run.progress");
			assert.equal(supervisor.getActiveLeaseId(), "lease-ref-1");

			// Non-matching job.abort must NOT clear activeLeaseId for lease-ref-1
			const nonMatch = (await supervisor.dispatchMethod("job.abort", {
				runId: "other-run",
				leaseId: "other-lease",
				reason: "unrelated",
			})) as { aborted: boolean; leaseCleared: boolean };
			assert.equal(nonMatch.aborted, false);
			assert.equal(nonMatch.leaseCleared, false);
			assert.equal(supervisor.getActiveLeaseId(), "lease-ref-1");

			// Invalid params rejected with -32602
			await assert.rejects(
				() => supervisor.dispatchMethod("job.abort", {}),
				(err: unknown) => (err as { code?: number }).code === -32602,
			);
			await assert.rejects(
				() => supervisor.dispatchMethod("acp.cancel", { runId: "" }),
				(err: unknown) => (err as { code?: number }).code === -32602,
			);

			// Abort the active Refract run over WebSocket
			ws.emit("message", {
				data: JSON.stringify({
					jsonrpc: "2.0",
					id: 302,
					method: "job.abort",
					params: {
						runId: "run-ref-1",
						leaseId: "lease-ref-1",
						reason: "Stalled Refract capture",
					},
				}),
			});

			const abortDeadline = Date.now() + 4000;
			while (Date.now() < abortDeadline) {
				const msgs = ws.sent.map(
					(s) =>
						JSON.parse(s) as { id?: number; method?: string; params?: Record<string, unknown> },
				);
				if (msgs.some((m) => m.id === 302) && msgs.some((m) => m.method === "job.result")) {
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}

			const parsed = ws.sent.map(
				(s) =>
					JSON.parse(s) as {
						id?: number;
						method?: string;
						params?: Record<string, unknown>;
						result?: Record<string, unknown>;
					},
			);
			const abortResp = parsed.find((m) => m.id === 302);
			assert.equal(abortResp?.result?.aborted, true);
			assert.equal(abortResp?.result?.cancelled, true);
			assert.equal(abortResp?.result?.leaseCleared, true);
			assert.equal(supervisor.getActiveLeaseId(), null);

			const cancelledFrame = parsed.find(
				(m) =>
					m.method === "run.progress" &&
					m.params?.runId === "run-ref-1" &&
					m.params?.phase === "cancelled",
			);
			assert.ok(cancelledFrame, "Expected run.progress phase: cancelled for job.abort");
			assert.equal(safeParseWireMessage(cancelledFrame).ok, true);
			assert.equal(cancelledFrame.params?.step, "job.abort");
			assert.equal(cancelledFrame.params?.projectId, "proj-desktop");

			const jobResult = parsed.find((m) => m.method === "job.result");
			assert.equal(jobResult?.params?.status, "cancelled");

			await new Promise((r) => setTimeout(r, 120));
			assert.equal(isPidAlive(refractPid), false, "Aborted Refract child process should be dead");
		} finally {
			await supervisor.stop();
			if (refractPid > 0 && isPidAlive(refractPid)) {
				try {
					process.kill(refractPid, "SIGKILL");
				} catch {
					// already dead
				}
			}
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
