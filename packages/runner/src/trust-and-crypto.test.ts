import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import type { ExecFn } from "./capabilities.js";
import { computeBufferSha256 } from "./crypto.js";
import { resetEnv } from "./env-reset.js";
import { installBuild, Sha256MismatchError } from "./installer.js";
import { performOtaUpdate } from "./ota.js";
import { assertRootControlAllowed, TrustViolationError } from "./trust.js";
import { VncTunnelManager } from "./vnc-tunnel.js";

function makeBinaryResponse(bytes: Uint8Array): Response {
	return new Response(Buffer.from(bytes), { status: 200 });
}

describe("trust guardrails, SHA-256 install, OTA, Tart reset, and VNC tunnel", () => {
	it("refuses all privileged supervisor actions on personal machines", async () => {
		assert.throws(
			() => assertRootControlAllowed("personal", "supervisor.exec"),
			TrustViolationError,
		);

		await assert.rejects(
			() =>
				installBuild("personal", {
					artifactUrl: "https://example.com/app.dmg",
					expectedSha256: "a".repeat(64),
				}),
			TrustViolationError,
		);

		await assert.rejects(
			() => resetEnv("personal", { mode: "profile", profileDirs: ["/tmp/p"] }),
			TrustViolationError,
		);

		await assert.rejects(
			() =>
				performOtaUpdate("personal", {
					bundleUrl: "https://example.com/ota.tar.gz",
					expectedSha256: "b".repeat(64),
				}),
			TrustViolationError,
		);

		const tunnel = new VncTunnelManager();
		await assert.rejects(() => tunnel.handle("personal", { action: "start" }), TrustViolationError);
	});

	it("installBuild refuses installation when SHA-256 mismatches", async () => {
		const payload = Buffer.from("corrupted-dmg-payload");
		const wrongSha = "0".repeat(64);
		let execCalled = false;

		await assert.rejects(
			() =>
				installBuild(
					"dedicated-qa",
					{
						artifactUrl: "https://artifacts.example.com/builds/DemoApp.dmg",
						expectedSha256: wrongSha,
					},
					{
						os: "macos",
						fetch: async () => makeBinaryResponse(payload),
						exec: async () => {
							execCalled = true;
							return { code: 0, stdout: "", stderr: "" };
						},
					},
				),
			Sha256MismatchError,
		);
		assert.equal(execCalled, false);
	});

	it("installBuild rejects path traversal in appName and artifact filenames", async () => {
		for (const badName of ["../etc/cron.d/pwn", "foo/../../bar", "sub/dir.app", "-flag"]) {
			await assert.rejects(
				() =>
					installBuild("dedicated-qa", {
						artifactUrl: "https://artifacts.example.com/builds/DemoApp.dmg",
						expectedSha256: "a".repeat(64),
						appName: badName,
					}),
				/Unsafe appName/,
			);
		}
	});

	it("installBuild verifies SHA-256 and runs hdiutil/ditto/codesign/spctl on macOS DMG", async () => {
		const payload = Buffer.from("valid-dmg-payload");
		const sha256 = computeBufferSha256(payload);
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-inst-test-"));

		try {
			const exec: ExecFn = async (cmd, args) => {
				calls.push({ cmd, args });
				if (cmd === "/usr/bin/hdiutil" && args[0] === "attach") {
					const mnt = args[args.length - 1];
					if (mnt) await fsp.mkdir(path.join(mnt, "DemoApp.app"), { recursive: true });
				}
				return { code: 0, stdout: "", stderr: "" };
			};

			const res = await installBuild(
				"dedicated-qa",
				{
					artifactUrl: "https://artifacts.example.com/builds/DemoApp.dmg",
					expectedSha256: sha256,
					appName: "DemoApp.app",
					expectedTeamId: "TEAM123456",
					expectedBundleId: "com.example.demoapp",
				},
				{
					os: "macos",
					tmpRoot,
					fetch: async () => makeBinaryResponse(payload),
					exec,
				},
			);

			assert.equal(res.ok, true);
			assert.equal(res.sha256, sha256);
			assert.equal(res.signatureVerified, true);
			assert.ok(calls.some((c) => c.cmd === "/usr/bin/hdiutil" && c.args[0] === "attach"));
			assert.ok(calls.some((c) => c.cmd === "/usr/bin/ditto"));
			assert.ok(calls.some((c) => c.cmd === "/usr/bin/codesign"));
			assert.ok(calls.some((c) => c.cmd === "/usr/sbin/spctl"));
			assert.ok(calls.some((c) => c.cmd === "/usr/bin/hdiutil" && c.args[0] === "detach"));
		} finally {
			await fsp.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	it("performOtaUpdate verifies Ed25519 signature and rejects ad-hoc macOS GUI app", async () => {
		const bundleBytes = Buffer.from("fake-tar-gz-bundle");
		const sha256 = computeBufferSha256(bundleBytes);
		const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
		const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const signatureBase64 = crypto
			.sign(null, Buffer.from(sha256, "utf8"), privateKey)
			.toString("base64");
		const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-ota-test-"));

		try {
			const execAdhoc: ExecFn = async (cmd, args) => {
				if (cmd === "tar") {
					const staging = args[args.indexOf("-C") + 1];
					if (staging) {
						await fsp.mkdir(path.join(staging, "RusubanRunnerGUI.app"), { recursive: true });
					}
					return { code: 0, stdout: "", stderr: "" };
				}
				if (cmd === "/usr/bin/codesign" && args[0] === "-dvvv") {
					return {
						code: 0,
						stdout: "",
						stderr: "Identifier=org.rusuban.runner.gui\nSignature=adhoc\n",
					};
				}
				return { code: 0, stdout: "", stderr: "" };
			};

			await assert.rejects(
				() =>
					performOtaUpdate(
						"dedicated-qa",
						{
							bundleUrl: "https://artifacts.example.com/ota/runner.tar.gz",
							expectedSha256: sha256,
							signatureBase64,
							publicKeyPem,
							targetDir: path.join(tmpRoot, "target"),
						},
						{
							os: "macos",
							tmpRoot,
							fetch: async () => makeBinaryResponse(bundleBytes),
							exec: execAdhoc,
						},
					),
				/ad-hoc signed GUI app/,
			);

			await assert.rejects(
				() =>
					performOtaUpdate(
						"dedicated-qa",
						{
							bundleUrl: "https://artifacts.example.com/ota/runner.tar.gz",
							expectedSha256: sha256,
							publicKeyPem,
							targetDir: path.join(tmpRoot, "target"),
						},
						{
							os: "macos",
							tmpRoot,
							fetch: async () => makeBinaryResponse(bundleBytes),
							exec: async () => ({ code: 0, stdout: "", stderr: "" }),
						},
					),
				/signatureBase64 is missing/,
			);

			const execDevId: ExecFn = async (cmd, args) => {
				if (cmd === "tar") {
					const staging = args[args.indexOf("-C") + 1];
					if (staging) {
						await fsp.mkdir(path.join(staging, "RusubanRunnerGUI.app"), { recursive: true });
					}
					return { code: 0, stdout: "", stderr: "" };
				}
				if (cmd === "/usr/bin/codesign" && args[0] === "-dvvv") {
					return {
						code: 0,
						stdout: "",
						stderr: "Identifier=org.rusuban.runner.gui\nTeamIdentifier=TEAM123456\n",
					};
				}
				return { code: 0, stdout: "", stderr: "" };
			};

			const okRes = await performOtaUpdate(
				"dedicated-qa",
				{
					bundleUrl: "https://artifacts.example.com/ota/runner.tar.gz",
					expectedSha256: sha256,
					signatureBase64,
					publicKeyPem,
					expectedTeamId: "TEAM123456",
					targetDir: path.join(tmpRoot, "target"),
				},
				{
					os: "macos",
					tmpRoot,
					fetch: async () => makeBinaryResponse(bundleBytes),
					exec: execDevId,
				},
			);
			assert.equal(okRes.ok, true);
			assert.equal(okRes.signatureVerified, true);
			assert.equal(okRes.tccPreserved, true);
		} finally {
			await fsp.rm(tmpRoot, { recursive: true, force: true });
		}
	});

	it("resetEnv executes Tart clone/run/ip/stop/delete on Apple Silicon", async () => {
		const commands: string[][] = [];
		const exec: ExecFn = async (cmd, args) => {
			commands.push([cmd, ...args]);
			if (args[0] === "ip") return { code: 0, stdout: "192.168.64.12\n", stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};

		const started = await resetEnv(
			"ephemeral-vm",
			{
				mode: "tart-ephemeral",
				tartBaseImage: "ghcr.io/cirruslabs/macos-sequoia-base:latest",
				tartVmName: "qa-run-42",
				headless: true,
			},
			{ exec, platform: "darwin", arch: "arm64" },
		);

		assert.equal(started.ok, true);
		assert.equal(started.vmIp, "192.168.64.12");
		assert.ok(commands.some((c) => c[1] === "clone" && c[3] === "qa-run-42"));
		assert.ok(commands.some((c) => c[1] === "run" && c[2] === "--no-graphics"));

		const stopped = await resetEnv(
			"ephemeral-vm",
			{ mode: "tart-ephemeral", tartVmName: "qa-run-42", tartAction: "stop-delete" },
			{ exec, platform: "darwin", arch: "arm64" },
		);
		assert.equal(stopped.ok, true);
		assert.ok(commands.some((c) => c[1] === "delete" && c[2] === "qa-run-42"));
	});

	it("VncTunnelManager binds strictly to loopback 127.0.0.1 and stops cleanly", async () => {
		const spawnedArgs: string[][] = [];
		let killed = false;
		const manager = new VncTunnelManager((_cmd, args) => {
			spawnedArgs.push(args);
			const fakeProc = new EventEmitter() as EventEmitter & {
				killed: boolean;
				kill: () => boolean;
			};
			fakeProc.killed = false;
			fakeProc.kill = () => {
				fakeProc.killed = true;
				killed = true;
				fakeProc.emit("exit", 0);
				return true;
			};
			return fakeProc as unknown as import("node:child_process").ChildProcess;
		});

		const started = await manager.handle("dedicated-qa", {
			action: "start",
			protocol: "vnc",
			localPort: 5900,
			hostname: "vnc-mac-1.example.com",
			ttlSeconds: 600,
		});
		assert.equal(started.running, true);
		assert.equal(started.localEndpoint, "127.0.0.1:5900");
		assert.ok(spawnedArgs[0]?.includes("tcp://127.0.0.1:5900"));

		const stopped = await manager.handle("dedicated-qa", { action: "stop" });
		assert.equal(stopped.running, false);
		assert.equal(killed, true);
	});
});
