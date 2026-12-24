import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { computeBufferSha256 } from "./crypto.js";
import type { DesktopDriver } from "./drivers/types.js";
import { RusubanGuiAgent } from "./gui-agent.js";
import { RusubanSupervisor, type WebSocketLike } from "./supervisor.js";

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

	it("reconnects once per lost socket, even when a refused handshake fires error without close (Node 22)", async () => {
		const sockets: MockWebSocket[] = [];
		const supervisor = new RusubanSupervisor({
			coordinatorWssUrl: "wss://cloud.example.com/ws/runner",
			runnerName: "reconnect-qa",
			runnerToken: "tok",
			trust: "dedicated-qa",
			reconnectBaseMs: 1,
			reconnectMaxMs: 5,
			exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			webSocketFactory: () => {
				const ws = new MockWebSocket();
				sockets.push(ws);
				return ws;
			},
		});
		const waitForSockets = async (count: number) => {
			for (let i = 0; i < 200 && sockets.length < count; i++) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal(sockets.length, count);
		};

		try {
			await supervisor.start();
			// Node 22: error only.
			sockets[0]?.emit("error", {});
			await waitForSockets(2);
			// Node 24: error, then close.
			sockets[1]?.emit("error", {});
			sockets[1]?.emit("close", {});
			await waitForSockets(3);
			// A late close from a replaced socket must not drop the live one.
			sockets[2]?.emit("open");
			sockets[0]?.emit("close", {});
			await new Promise((r) => setTimeout(r, 100));
			assert.equal(sockets.length, 3);
			assert.ok(sockets[2]?.sent.some((m) => m.includes("runner.hello")));
		} finally {
			await supervisor.stop();
		}
	}, 20_000);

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
});
