import { describe, expect, it } from "vitest";
import {
	acpHarnessCapability,
	createWireError,
	createWireNotification,
	createWireRequest,
	createWireSuccess,
	normalizeAcpHarness,
	parseWireMessage,
	resolveEffectiveAcpSelection,
	safeParseWireMessage,
	WIRE_METHODS,
} from "./index.js";

const NOW = "2026-12-23T10:00:00Z";
const SHA = "a".repeat(64);

describe("WSS JSON-RPC 2.0 Wire Protocol", () => {
	it("parses all 14 wire methods cleanly", () => {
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
			createWireRequest(4, "job.abort", {
				runId: "run-1",
				leaseId: "lease-1",
				reason: "Watchdog stall timeout exceeded",
			}),
			createWireNotification("run.progress", {
				runId: "run-1",
				projectId: "sample-app",
				runnerId: "runner-1",
				phase: "running",
				message: "Streaming ACP output",
				step: "session/update",
				percent: 45,
				at: NOW,
			}),
			createWireRequest(5, "desktop.rpc", {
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
			createWireRequest(6, "supervisor.exec", {
				leaseId: "lease-1",
				runId: "run-1",
				command: "ffmpeg",
				args: ["-version"],
			}),
			createWireRequest(7, "supervisor.install_build", {
				projectId: "sample-app",
				releaseTag: "v2.6.0-rc.2",
				platform: "macos",
				artifactUrl: "https://releases.example.test/v2.6.0-rc.2/SampleApp.dmg",
				sha256: SHA,
				packageType: "dmg",
				silent: true,
			}),
			createWireRequest(8, "supervisor.ota_update", {
				version: "0.2.0",
				bundleUrl: "https://cloud.example.test/runner/0.2.0.tar.gz",
				sha256: SHA,
				preserveTcc: true,
			}),
			createWireRequest(9, "acp.start", {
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
			createWireRequest(10, "acp.cancel", {
				runId: "run-2",
				reason: "Cancelled by Rusuban Cloud watchdog",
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

		// Validate run.progress, acp.cancel, and job.abort edge cases
		expect(
			safeParseWireMessage({
				jsonrpc: "2.0",
				method: "run.progress",
				params: {
					runId: "run-1",
					runnerId: "runner-1",
					phase: "running",
					message: "ok",
					percent: 101,
				},
			}).ok,
		).toBe(false);
		expect(
			safeParseWireMessage({
				jsonrpc: "2.0",
				id: 11,
				method: "acp.cancel",
				params: { runId: "" },
			}).ok,
		).toBe(false);
		expect(
			safeParseWireMessage({
				jsonrpc: "2.0",
				id: 12,
				method: "job.abort",
				params: {},
			}).ok,
		).toBe(false);
	});

	it("supports antigravity (agy) harness aliases and deterministic ACP selection cascade", () => {
		expect(normalizeAcpHarness("agy")).toBe("antigravity");
		expect(normalizeAcpHarness("Antigravity")).toBe("antigravity");
		expect(normalizeAcpHarness("claude-agent-acp")).toBe("claude");
		expect(normalizeAcpHarness("codex-acp")).toBe("codex");
		expect(normalizeAcpHarness("unknown-harness")).toBeNull();
		expect(acpHarnessCapability("antigravity")).toBe("acp-antigravity");

		const agyStart = createWireRequest(9, "acp.start", {
			runId: "run-agy-1",
			projectId: "sample-app",
			harness: "antigravity",
			role: "dev",
			mcpUrl: "https://cloud.example.test/mcp",
			mcpToken: "tok_secret",
			repoUrl: "https://git.example.test/org/repo.git",
			branch: "main",
			prompt: "Implement feature",
			model: "gemini-4-neon",
		});
		expect(parseWireMessage(agyStart).kind).toBe("request");

		const config = {
			defaultHarness: "claude" as const,
			defaultModel: "claude-sonnet",
			roleHarnesses: { "qa-critic": "antigravity" as const },
			roleModels: { "qa-critic": "gemini-4-neon" },
			fallbackOrder: ["claude" as const, "codex" as const, "antigravity" as const],
			featureOverrides: {
				"#42": { harness: "codex" as const, model: "gpt-5-codex" },
			},
		};

		// 1. Explicit wins over everything
		const explicit = resolveEffectiveAcpSelection({
			config,
			featureRef: "#42",
			role: "qa-critic",
			explicitHarness: "agy",
			runnerCapabilities: ["acp-antigravity", "acp-codex"],
		});
		expect(explicit.harness).toBe("antigravity");
		expect(explicit.harnessSource).toBe("explicit");
		expect(explicit.runnerSupportsHarness).toBe(true);
		expect(explicit.fallbackUsed).toBe(false);

		// 2. Per-feature override wins over role and project default
		const feat = resolveEffectiveAcpSelection({
			config,
			featureRef: "#42",
			role: "dev",
			runnerCapabilities: ["acp-codex", "acp-claude"],
		});
		expect(feat.harness).toBe("codex");
		expect(feat.harnessSource).toBe("feature-override");
		expect(feat.model).toBe("gpt-5-codex");
		expect(feat.modelSource).toBe("feature-override");

		// 3. Role default wins over project default
		const roleSel = resolveEffectiveAcpSelection({
			config,
			featureRef: "#99",
			role: "qa-critic",
			runnerCapabilities: ["acp-antigravity"],
		});
		expect(roleSel.harness).toBe("antigravity");
		expect(roleSel.harnessSource).toBe("role-default");
		expect(roleSel.model).toBe("gemini-4-neon");

		// 4. Automatic fallback when implicit harness is missing on runner
		const fb = resolveEffectiveAcpSelection({
			config,
			featureRef: "#99",
			role: "qa-critic",
			runnerCapabilities: ["acp-codex"],
		});
		expect(fb.harness).toBe("codex");
		expect(fb.requestedHarness).toBe("antigravity");
		expect(fb.harnessSource).toBe("fallback");
		expect(fb.fallbackUsed).toBe(true);
		expect(fb.runnerSupportsHarness).toBe(true);

		// 5. Explicit harness never silently falls back if runner lacks it
		const explicitMissing = resolveEffectiveAcpSelection({
			config,
			featureRef: "#99",
			role: "dev",
			explicitHarness: "antigravity",
			runnerCapabilities: ["acp-codex"],
		});
		expect(explicitMissing.harness).toBe("antigravity");
		expect(explicitMissing.fallbackUsed).toBe(false);
		expect(explicitMissing.runnerSupportsHarness).toBe(false);
	});
});
