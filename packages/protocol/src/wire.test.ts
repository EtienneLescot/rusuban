import { describe, expect, it } from "vitest";
import {
	createWireError,
	createWireNotification,
	createWireRequest,
	createWireSuccess,
	parseWireMessage,
	safeParseWireMessage,
	WIRE_METHODS,
} from "./index.js";

const NOW = "2026-12-23T10:00:00Z";
const SHA = "a".repeat(64);

describe("WSS JSON-RPC 2.0 Wire Protocol", () => {
	it("parses all 11 outbound wire methods cleanly", () => {
		const calls = [
			createWireRequest(1, "runner.hello", {
				name: "Mac Cloud QA",
				os: "macos",
				arch: "arm64",
				trust: "dedicated-qa",
				osControl: "root-daemon",
				capabilities: ["desktop-qa", "refract", "tart"],
			}),
			createWireNotification("runner.heartbeat", {
				runnerId: "runner-1",
				status: "online",
				heartbeatAt: NOW,
			}),
			createWireRequest(2, "job.dispatch", {
				jobId: "job-1",
				runId: "run-1",
				leaseId: "lease-1",
				projectId: "sample-app",
				kind: "refract",
				payload: { suite: "sequences" },
			}),
			createWireNotification("job.event", {
				jobId: "job-1",
				runId: "run-1",
				sequence: 1,
				level: "info",
				message: "Capturing sequence",
				timestamp: NOW,
			}),
			createWireRequest(3, "job.result", {
				jobId: "job-1",
				runId: "run-1",
				status: "passed",
				bundleId: "bundle-1",
				finishedAt: NOW,
			}),
			createWireRequest(4, "desktop.rpc", {
				leaseId: "lease-1",
				runId: "run-1",
				action: "drag_trajectory",
				args: {
					points: [
						{ x: 100, y: 200, tMs: 0 },
						{ x: 400, y: 200, tMs: 500 },
					],
				},
			}),
			createWireRequest(5, "supervisor.exec", {
				leaseId: "lease-1",
				runId: "run-1",
				command: "ffmpeg",
				args: ["-version"],
			}),
			createWireRequest(6, "supervisor.install_build", {
				projectId: "sample-app",
				releaseTag: "v2.6.0-rc.2",
				platform: "macos",
				artifactUrl: "https://releases.example.test/v2.6.0-rc.2/SampleApp.dmg",
				sha256: SHA,
				packageType: "dmg",
				silent: true,
			}),
			createWireRequest(7, "supervisor.ota_update", {
				version: "0.2.0",
				bundleUrl: "https://cloud.example.test/runner/0.2.0.tar.gz",
				sha256: SHA,
				preserveTcc: true,
			}),
			createWireRequest(8, "acp.start", {
				runId: "run-2",
				projectId: "sample-app",
				harness: "codex",
				role: "dev",
				mcpUrl: "https://cloud.example.test/mcp",
				mcpToken: "tok_secret",
				repoUrl: "https://git.example.test/example-org/sample-app.git",
				branch: "fix/timeline-scrub",
				prompt: "Fix timeline scrub jitter",
			}),
			createWireNotification("acp.event", {
				runId: "run-2",
				sequence: 0,
				eventType: "session/update",
				payload: { text: "Inspecting timeline.tsx" },
				timestamp: NOW,
			}),
		];

		expect(calls.map((c) => c.method)).toEqual([...WIRE_METHODS]);

		for (const msg of calls) {
			const parsed = parseWireMessage(JSON.stringify(msg));
			expect(parsed.kind === "request" || parsed.kind === "notification").toBe(true);
		}
	});

	it("parses JSON-RPC success and error responses and rejects invalid payloads", () => {
		const okRes = parseWireMessage(createWireSuccess(1, { runnerId: "runner-1" }));
		expect(okRes.kind).toBe("response");

		const errRes = parseWireMessage(createWireError(5, -32001, "Personal trust refuses root exec"));
		expect(errRes.kind).toBe("error");

		expect(safeParseWireMessage("{bad json").ok).toBe(false);
		expect(safeParseWireMessage({ jsonrpc: "2.0", method: "unknown.method", params: {} }).ok).toBe(
			false,
		);
		expect(
			safeParseWireMessage({
				jsonrpc: "2.0",
				id: 1,
				method: "supervisor.install_build",
				params: {
					projectId: "sample-app",
					releaseTag: "v2.6.0-rc.2",
					platform: "macos",
					artifactUrl: "https://example.com/app.dmg",
					sha256: "not-a-sha256",
				},
			}).ok,
		).toBe(false);
		expect(
			safeParseWireMessage({
				jsonrpc: "2.0",
				id: 1,
				result: { ok: true },
				error: { code: -1, message: "bad" },
			}).ok,
		).toBe(false);
		expect(
			safeParseWireMessage({
				jsonrpc: "2.0",
				id: 1,
				method: "runner.heartbeat",
				params: { runnerId: "r-1", status: "online", heartbeatAt: NOW },
				result: {},
			}).ok,
		).toBe(false);
	});
});
