import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { CloudEnv } from "../src/types/env.js";

const cloudEnv = env as unknown as CloudEnv;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("Durable Objects: FleetCoordinatorDO, ProjectDO, RunDO", () => {
	it("authenticates runner WebSockets, enforces atomic leases with FIFO queue, and expires leases on disconnect", async () => {
		const fleet = cloudEnv.FLEET_COORDINATOR.getByName("test-fleet-1");

		// 1. Reject invalid token on /ws/runner
		const badWsRes = await SELF.fetch("https://cloud.example.test/ws/runner", {
			headers: {
				Upgrade: "websocket",
				Authorization: "Bearer invalid-token",
			},
		});
		expect(badWsRes.status).toBe(401);

		// 2. Register runners directly + verify atomic lease & FIFO queue
		await fleet.registerRunner({
			id: "mac-mini-qa-1",
			name: "mac-mini-qa-1",
			os: "macos",
			arch: "arm64",
			trust: "dedicated-qa",
			capabilities: ["screencapturekit", "refract", "computer-use"],
			runnerToken: "tok_mac_1",
			status: "online",
		});
		await fleet.registerRunner({
			id: "personal-laptop-1",
			name: "personal-laptop-1",
			os: "linux",
			arch: "x64",
			trust: "personal",
			capabilities: ["dev-probe"],
			runnerToken: "tok_linux_personal",
			status: "online",
		});

		// Acquire lease #1 on macos
		const lease1 = await fleet.acquireLease({
			os: "macos",
			trust: "dedicated-qa",
			holder: "qa-agent-1",
			jobId: "job-1",
			featureRef: "#101",
			ttlMs: 60_000,
		});
		expect(lease1.status).toBe("acquired");
		if (lease1.status !== "acquired") throw new Error("Expected acquired");
		expect(lease1.runner.id).toBe("mac-mini-qa-1");

		// Acquire lease #2 on macos while busy -> queued in FIFO
		const lease2 = await fleet.acquireLease({
			os: "macos",
			trust: "dedicated-qa",
			holder: "qa-agent-2",
			jobId: "job-2",
			featureRef: "#102",
			ttlMs: 60_000,
		});
		expect(lease2).toMatchObject({ status: "queued", position: 1 });

		// Renew lease #1 with wrong holder -> rejected
		const badRenew = await fleet.renewLease({
			leaseId: lease1.lease.id,
			holder: "other-agent",
		});
		expect(badRenew.ok).toBe(false);

		// Renew lease #1 with right holder -> ok
		const goodRenew = await fleet.renewLease({
			leaseId: lease1.lease.id,
			holder: "qa-agent-1",
			ttlMs: 120_000,
		});
		expect(goodRenew.ok).toBe(true);

		// Release lease #1 -> promotes queued job-2 atomically!
		const rel = await fleet.releaseLease({
			leaseId: lease1.lease.id,
			holder: "qa-agent-1",
		});
		expect(rel.ok).toBe(true);
		expect(rel.promoted?.status).toBe("acquired");
		if (rel.promoted?.status === "acquired") {
			expect(rel.promoted.lease.holder).toBe("qa-agent-2");
			expect(rel.promoted.lease.jobId).toBe("job-2");
		}

		// Personal runner is excluded from generic acquireLease unless explicitly requested
		const linuxDefaultLease = await fleet.acquireLease({
			os: "linux",
			holder: "qa-agent",
			jobId: "job-linux-1",
			featureRef: "#103",
			enqueue: false,
		});
		expect(linuxDefaultLease.status).toBe("unavailable");

		// Trust policy: personal runner refuses supervisor.exec
		const trustDeny = await fleet.dispatchRpc({
			runnerId: "personal-laptop-1",
			method: "supervisor.exec",
			params: { leaseId: "x", runId: "r", command: "whoami" },
		});
		expect(trustDeny.ok).toBe(false);
		expect(trustDeny.error).toContain("Trust policy violation");
	});

	it("handles WebSocket Hibernation connection, runner.hello, and disconnect lease expiry", async () => {
		const globalFleet = cloudEnv.FLEET_COORDINATOR.getByName("global");
		const enroll = await globalFleet.createEnrollToken({
			os: "windows",
			trust: "dedicated-qa",
			name: "win-ws-1",
			createdBy: "owner@example.test",
		});

		const wsRes = await SELF.fetch(`https://cloud.example.test/ws/runner?runnerId=win-ws-1`, {
			headers: {
				Upgrade: "websocket",
				Authorization: `Bearer ${enroll.token}`,
			},
		});
		expect(wsRes.status).toBe(101);
		const ws = wsRes.webSocket;
		expect(ws).toBeDefined();
		if (!ws) throw new Error("Expected WebSocket");
		ws.accept();

		ws.send(
			JSON.stringify({
				jsonrpc: "2.0",
				id: "hello-1",
				method: "runner.hello",
				params: {
					name: "win-ws-1",
					os: "windows",
					arch: "x64",
					trust: "dedicated-qa",
					osControl: "root-daemon",
					capabilities: ["wgc-capture", "refract"],
					vncAccessUrl: "https://vnc.local:5900",
					hardware: { osVersion: "11 24H2", tccReady: true, cpu: "Ryzen" },
				},
			}),
		);

		// Forward acp.event notification to RunDO
		ws.send(
			JSON.stringify({
				jsonrpc: "2.0",
				method: "acp.event",
				params: {
					runId: "run-ws-forward-1",
					sequence: 1,
					eventType: "tool_call",
					payload: { tool: "git_status" },
					timestamp: new Date().toISOString(),
				},
			}),
		);

		// Wait briefly for message processing in DO
		await new Promise((r) => setTimeout(r, 80));

		const forwardedEvents = await cloudEnv.RUN_DO.getByName("run-ws-forward-1").listEvents();
		expect(forwardedEvents.some((e) => e.eventType === "tool_call")).toBe(true);

		const lease = await globalFleet.acquireLease({
			runnerId: "win-ws-1",
			holder: "qa-critic",
			jobId: "job-win-1",
			featureRef: "#200",
		});
		expect(lease.status).toBe("acquired");

		// Closing WebSocket immediately frees lease and marks runner offline
		ws.close(1000, "runner shutting down");
		await new Promise((r) => setTimeout(r, 50));

		const runnerAfter = await globalFleet.getRunner("win-ws-1");
		expect(runnerAfter?.status).toBe("offline");
		expect(runnerAfter?.lease).toBeUndefined();

		// Personal runner cannot self-escalate trust or osControl via runner.hello
		const personalEnroll = await globalFleet.createEnrollToken({
			os: "linux",
			trust: "personal",
			name: "personal-ws-1",
			createdBy: "owner@example.test",
		});
		const pWsRes = await SELF.fetch("https://cloud.example.test/ws/runner?runnerId=personal-ws-1", {
			headers: {
				Upgrade: "websocket",
				Authorization: `Bearer ${personalEnroll.token}`,
			},
		});
		expect(pWsRes.status).toBe(101);
		const pWs = pWsRes.webSocket;
		if (!pWs) throw new Error("Expected personal WebSocket");
		pWs.accept();
		pWs.send(
			JSON.stringify({
				jsonrpc: "2.0",
				id: "hello-esc",
				method: "runner.hello",
				params: {
					name: "personal-ws-1",
					os: "linux",
					arch: "x64",
					trust: "dedicated-qa",
					osControl: "root-daemon",
					capabilities: ["dev-probe"],
				},
			}),
		);
		await new Promise((r) => setTimeout(r, 50));
		const personalRunner = await globalFleet.getRunner("personal-ws-1");
		expect(personalRunner?.trust).toBe("personal");
		expect(personalRunner?.osControl).toBe("standard");
		pWs.close(1000, "done");
	});

	it("tracks high-frequency heartbeats in memory/attachment without offline race on socket reconnect", async () => {
		const fleet = cloudEnv.FLEET_COORDINATOR.getByName("global");
		const enroll = await fleet.createEnrollToken({
			os: "macos",
			trust: "dedicated-qa",
			name: "mac-hb-test",
			createdBy: "owner@example.test",
		});

		const wsRes1 = await SELF.fetch("https://cloud.example.test/ws/runner?runnerId=mac-hb-1", {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${enroll.token}` },
		});
		expect(wsRes1.status).toBe(101);
		const ws1 = wsRes1.webSocket;
		if (!ws1) throw new Error("Expected ws1");
		ws1.accept();

		ws1.send(
			JSON.stringify({
				jsonrpc: "2.0",
				id: "h1",
				method: "runner.hello",
				params: {
					name: "mac-hb-test",
					os: "macos",
					arch: "arm64",
					capabilities: ["display", "cua-driver"],
					tccReady: true,
				},
			}),
		);
		await new Promise((r) => setTimeout(r, 40));
		const beforeHb = await fleet.getRunner("mac-hb-1");
		expect(beforeHb?.status).toBe("online");

		// Send identical heartbeat after a short delay -> live heartbeatAt advances cleanly
		await new Promise((r) => setTimeout(r, 25));
		ws1.send(
			JSON.stringify({
				jsonrpc: "2.0",
				method: "runner.heartbeat",
				params: {
					capabilities: ["display", "cua-driver"],
					tccReady: true,
				},
			}),
		);
		await new Promise((r) => setTimeout(r, 40));
		const afterHb = await fleet.getRunner("mac-hb-1");
		expect(afterHb?.status).toBe("online");
		expect(
			afterHb?.heartbeatAt && beforeHb?.heartbeatAt && afterHb.heartbeatAt >= beforeHb.heartbeatAt,
		).toBe(true);

		// Reconnect with a newer socket for the same runner using the same token, then close stale ws1
		const wsRes2 = await SELF.fetch("https://cloud.example.test/ws/runner?runnerId=mac-hb-1", {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${enroll.token}` },
		});
		expect(wsRes2.status).toBe(101);
		const ws2 = wsRes2.webSocket;
		if (!ws2) throw new Error("Expected ws2");
		ws2.accept();

		ws1.close(1000, "replaced");
		await new Promise((r) => setTimeout(r, 50));
		const duringReconnect = await fleet.getRunner("mac-hb-1");
		expect(duringReconnect?.status).toBe("online");

		ws2.close(1000, "shutdown");
		await new Promise((r) => setTimeout(r, 50));
		const afterAllClosed = await fleet.getRunner("mac-hb-1");
		expect(afterAllClosed?.status).toBe("offline");
	});

	it("enforces Tier 2 SDLC gates and deterministic RC gate evaluation via ProjectDO", async () => {
		const proj = cloudEnv.PROJECT_DO.getByName("demo-do-test");
		await proj.initProject({
			id: "demo-do-test",
			name: "DemoApp",
			repo: "acme/demo-app",
		});

		await proj.upsertFeature({
			id: "feat-timeline",
			ref: "#42",
			title: "Timeline Scrubbing",
			tier: 2,
			phase: "discovery",
			ownerAgent: "dev-1",
		});

		// Gate blocks leaving discovery without approved brief card
		const blocked = await proj.advanceFeaturePhase("feat-timeline");
		expect(blocked.ok).toBe(false);
		expect(blocked.blockingReasons?.length).toBeGreaterThan(0);

		const briefCard = await proj.createDecisionCard({
			kind: "brief",
			featureRef: "#42",
			title: "Approve timeline brief",
			context: "Scrubbing smoothness",
			authorAgent: "discovery-agent",
			options: [{ id: "approve", label: "Approve", effect: "Advance to mockup" }],
		});
		await proj.answerDecisionCard(briefCard.id, {
			decision: "approve",
			optionId: "approve",
			answeredBy: "owner@example.test",
		});

		const advanced = await proj.advanceFeaturePhase("feat-timeline");
		expect(advanced.ok).toBe(true);
		expect(advanced.feature?.phase).toBe("mockup");

		// Pending non-mockup blocking card also prevents advancing phase
		const blockerCard = await proj.createDecisionCard({
			kind: "rule",
			featureRef: "#42",
			title: "Clarify timeline rule",
			context: "Confirm snap threshold",
			authorAgent: "dev-1",
			options: [{ id: "ok", label: "Confirm", effect: "Proceed" }],
		});
		const blockedByPending = await proj.advanceFeaturePhase("feat-timeline");
		expect(blockedByPending.ok).toBe(false);
		expect(blockedByPending.blockingReasons?.join(" ")).toContain(blockerCard.id);

		// RC Campaign Smart Carry-Over & SHA-256 verification
		await proj.upsertHoldoutScenario({
			id: "sc-smoke-launch",
			domain: "core",
			title: "App launches cleanly",
			priority: "P0",
			gate: "smoke-core",
			mode: "static",
			watchPaths: ["electron/**"],
			platforms: ["macos", "windows"],
		});
		await proj.upsertHoldoutScenario({
			id: "sc-timeline-scrub",
			domain: "timeline",
			title: "Scrubbing parity",
			priority: "P1",
			gate: "release-blocker",
			mode: "animated-sequence",
			watchPaths: ["src/timeline/**"],
			platforms: ["macos"],
		});

		// Submit RC1 evidence passing both
		await proj.submitEvidenceBundle({
			id: "ev-rc1-mac-smoke",
			projectId: "demo-do-test",
			scenarioId: "sc-smoke-launch",
			title: "Smoke mac",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.1",
			platform: "macos",
			runnerName: "mac-1",
			engine: "refract",
			binarySha256: SHA_A,
			expectedSha256: SHA_A,
			passed: true,
			durationSec: 4,
			artifacts: [],
			mechanicalChecks: {},
		});
		await proj.submitEvidenceBundle({
			id: "ev-rc1-win-smoke",
			projectId: "demo-do-test",
			scenarioId: "sc-smoke-launch",
			title: "Smoke win",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.1",
			platform: "windows",
			runnerName: "win-1",
			engine: "refract",
			binarySha256: SHA_A,
			expectedSha256: SHA_A,
			passed: true,
			durationSec: 5,
			artifacts: [],
			mechanicalChecks: {},
		});
		await proj.submitEvidenceBundle({
			id: "ev-rc1-mac-scrub",
			projectId: "demo-do-test",
			scenarioId: "sc-timeline-scrub",
			title: "Scrub mac",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.1",
			platform: "macos",
			runnerName: "mac-1",
			engine: "e2e-computer-use",
			binarySha256: SHA_A,
			expectedSha256: SHA_A,
			passed: true,
			durationSec: 12,
			artifacts: [],
			mechanicalChecks: {},
		});

		const rc1 = await proj.startRcCampaign({
			projectId: "demo-do-test",
			tag: "v2.6.0-rc.1",
			commitSha: "1111111",
			expectedSha256: { macos: SHA_A, windows: SHA_A },
		});
		expect(rc1.verdict).toBe("PROMOTE_READY");

		// Start RC2 where nothing under src/timeline/** changed -> sc-timeline-scrub carries over!
		await proj.submitEvidenceBundle({
			id: "ev-rc2-mac-smoke",
			projectId: "demo-do-test",
			scenarioId: "sc-smoke-launch",
			title: "Smoke mac rc2",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.2",
			platform: "macos",
			runnerName: "mac-1",
			engine: "refract",
			binarySha256: SHA_B,
			expectedSha256: SHA_B,
			passed: true,
			durationSec: 4,
			artifacts: [],
			mechanicalChecks: {},
		});
		await proj.submitEvidenceBundle({
			id: "ev-rc2-win-smoke",
			projectId: "demo-do-test",
			scenarioId: "sc-smoke-launch",
			title: "Smoke win rc2",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.2",
			platform: "windows",
			runnerName: "win-1",
			engine: "refract",
			binarySha256: SHA_B,
			expectedSha256: SHA_B,
			passed: true,
			durationSec: 5,
			artifacts: [],
			mechanicalChecks: {},
		});
		const rc2 = await proj.startRcCampaign({
			projectId: "demo-do-test",
			tag: "v2.6.0-rc.2",
			commitSha: "2222222",
			expectedSha256: { macos: SHA_B, windows: SHA_B },
			changedFiles: ["README.md"],
			prevTag: "v2.6.0-rc.1",
		});
		expect(rc2.verdict).toBe("PROMOTE_READY");
		expect(rc2.counts.carriedOver).toBe(1);

		// Start RC3 where src/timeline/ruler.ts changed -> sc-timeline-scrub becomes STALE!
		await proj.submitEvidenceBundle({
			id: "ev-rc3-mac-smoke",
			projectId: "demo-do-test",
			scenarioId: "sc-smoke-launch",
			title: "Smoke mac rc3",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.3",
			platform: "macos",
			runnerName: "mac-1",
			engine: "refract",
			binarySha256: SHA_B,
			expectedSha256: SHA_B,
			passed: true,
			durationSec: 4,
			artifacts: [],
			mechanicalChecks: {},
		});
		await proj.submitEvidenceBundle({
			id: "ev-rc3-win-smoke",
			projectId: "demo-do-test",
			scenarioId: "sc-smoke-launch",
			title: "Smoke win rc3",
			featureRef: "#42",
			releaseTag: "v2.6.0-rc.3",
			platform: "windows",
			runnerName: "win-1",
			engine: "refract",
			binarySha256: SHA_B,
			expectedSha256: SHA_B,
			passed: true,
			durationSec: 5,
			artifacts: [],
			mechanicalChecks: {},
		});
		const rc3 = await proj.startRcCampaign({
			projectId: "demo-do-test",
			tag: "v2.6.0-rc.3",
			commitSha: "3333333",
			expectedSha256: { macos: SHA_B, windows: SHA_B },
			changedFiles: ["src/timeline/ruler.ts"],
			prevTag: "v2.6.0-rc.2",
		});
		expect(rc3.verdict).not.toBe("PROMOTE_READY");
		expect(rc3.counts.stale).toBe(1);
	});

	it("streams run events via RunDO SSE endpoint and persists summary", async () => {
		const run = cloudEnv.RUN_DO.getByName("run-sse-1");
		await run.initRun({
			id: "run-sse-1",
			projectId: "demo-app",
			featureRef: "#99",
			engine: "acp",
			title: "ACP feature build",
			status: "running",
		});
		await run.appendEvent("acp.step", { message: "Running tsc" });
		await run.completeRun({ status: "PASS", durationSec: 18.4, satisfactionScore: 95 });

		// Unauthenticated /api/v1/runs/:runId/events and /ws/runs/:runId rejected
		const unauthSse = await SELF.fetch("https://cloud.example.test/api/v1/runs/run-sse-1/events");
		expect(unauthSse.status).toBe(401);

		const sseRes = await SELF.fetch("https://cloud.example.test/api/v1/runs/run-sse-1/events", {
			headers: { Authorization: `Bearer ${cloudEnv.CI_AUTH_TOKEN ?? ""}` },
		});
		expect(sseRes.status).toBe(200);
		expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
		const text = await sseRes.text();
		expect(text).toContain("event: acp.step");
		expect(text).toContain("event: run.completed");
	});

	it("coalesces webhook sync bursts in memory and keeps ProjectDO batch sync idempotent", async () => {
		const proj = cloudEnv.PROJECT_DO.getByName("proj-idempotent-1");
		await proj.initProject({
			id: "proj-idempotent-1",
			name: "Idempotent Project",
			repo: "org/idempotent",
		});

		// In-memory webhook sync cooldown prevents burst storms without SQLite I/O
		expect(await proj.claimWebhookSyncSlot(30_000)).toBe(true);
		expect(await proj.claimWebhookSyncSlot(30_000)).toBe(false);
		expect(await proj.claimWebhookSyncSlot(0)).toBe(true);

		const policy1 = await proj.setRcPolicy({
			mode: "balanced",
			targets: ["macos", "windows"],
			targetRoots: { macos: ["native/macos"], windows: ["native/win"] },
		});
		const policy2 = await proj.setRcPolicy({
			mode: "balanced",
			targets: ["macos", "windows"],
			targetRoots: { macos: ["native/macos"], windows: ["native/win"] },
		});
		expect(policy2).toEqual(policy1);

		const scenarios = [
			{
				id: "SC-1",
				domain: "Core",
				title: "Core smoke",
				priority: "P0" as const,
				gate: "smoke-core" as const,
				mode: "static" as const,
				watchPaths: ["crates/**"],
				platforms: ["macos", "windows"],
				holdout: false,
			},
		];
		expect(await proj.upsertHoldoutScenariosBatch(scenarios, { replaceNonHoldout: true })).toEqual({
			count: 1,
			pruned: 0,
		});
		// Second identical batch is a no-op write and preserves catalog cleanly
		expect(await proj.upsertHoldoutScenariosBatch(scenarios, { replaceNonHoldout: true })).toEqual({
			count: 1,
			pruned: 0,
		});

		await proj.submitEvidenceBundle({
			id: "ev-pr-7",
			projectId: "proj-idempotent-1",
			scenarioId: "SC-1",
			title: "PR 7 proof",
			featureRef: "#7",
			releaseTag: "v1.0.0-rc.1",
			platform: "macos",
			runnerName: "mac-1",
			engine: "refract",
			binarySha256: SHA_A,
			expectedSha256: SHA_A,
			passed: true,
			durationSec: 2,
			artifacts: [
				{
					label: "proof.png",
					kind: "screenshot",
					r2Key: "evidence/proj-idempotent-1/ev-pr-7/proof.png",
					mediaUrl: "/api/v1/evidence/media/evidence/proj-idempotent-1/ev-pr-7/proof.png",
					sizeBytes: 1234,
				},
			],
			mechanicalChecks: {},
		});

		const bundles = (await proj.listEvidenceBundles("v1.0.0-rc.1")) as Array<{ id: string }>;
		expect(bundles).toHaveLength(1);
		expect(bundles[0]?.id).toBe("ev-pr-7");

		const rcA = await proj.startRcCampaign({
			projectId: "proj-idempotent-1",
			tag: "v1.0.0-rc.1",
			commitSha: "1111111",
			expectedSha256: { macos: SHA_A, windows: SHA_A },
			changedFiles: [],
		});
		const rcB = await proj.startRcCampaign({
			projectId: "proj-idempotent-1",
			tag: "v1.0.0-rc.1",
			commitSha: "1111111",
			expectedSha256: { macos: SHA_A, windows: SHA_A },
			changedFiles: [],
		});
		expect(rcB.tag).toBe(rcA.tag);
		expect(rcB.counts).toEqual(rcA.counts);
		expect(await proj.listRcCampaigns()).toHaveLength(1);
		expect(await proj.getRepoRules("org/idempotent")).toBeNull();
	});
});
