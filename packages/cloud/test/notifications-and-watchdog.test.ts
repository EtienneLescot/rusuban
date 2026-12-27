import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signHmacSha256Hex } from "../src/lib/crypto.js";
import {
	dispatchNotificationToChannel,
	maskNotificationWebhookUrl,
	type NotificationEvent,
	validateNotificationWebhookUrl,
} from "../src/lib/notifications.js";
import { signMcpToken } from "../src/middleware/auth.js";
import type { CloudEnv, McpRole } from "../src/types/env.js";

const cloudEnv = env as unknown as CloudEnv;
const SHA_TEST = "e".repeat(64);

afterEach(() => {
	vi.restoreAllMocks();
});

async function mcpRpc(
	token: string,
	method: string,
	params: Record<string, unknown> = {},
	id = 1,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const res = await SELF.fetch("https://cloud.example.test/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params,
		}),
	});
	const contentType = res.headers.get("Content-Type") ?? "";
	const raw = await res.text();
	if (contentType.includes("text/event-stream")) {
		const dataLine = raw.split("\n").find((l) => l.startsWith("data: "));
		const parsed = dataLine
			? (JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>)
			: { raw };
		return { status: res.status, body: parsed };
	}
	return { status: res.status, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
}

async function mintToken(role: McpRole, projectId?: string): Promise<string> {
	return signMcpToken(cloudEnv.MCP_AUTH_SECRET ?? "", {
		sub: `agent-${role}`,
		role,
		...(projectId ? { projectId } : {}),
		exp: Math.floor(Date.now() / 1000) + 600,
	});
}

function parseMcpToolJson<T>(res: { body: Record<string, unknown> }): T {
	const text =
		(res.body.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ??
		"{}";
	return JSON.parse(text) as T;
}

describe("Notifications Library (SSRF validation, masking, provider formatting)", () => {
	it("rejects non-HTTPS, localhost, .local, private RFC1918, metadata, and private IPv6 URLs", () => {
		const blockedUrls = [
			"http://127.0.0.1/hook",
			"https://127.0.0.1/hook",
			"https://127.10.20.30/hook",
			"https://169.254.169.254/latest/meta-data",
			"https://localhost/hook",
			"https://sub.localhost/hook",
			"https://macmini.local/hook",
			"https://10.0.0.1/hook",
			"https://172.16.0.1/hook",
			"https://172.31.255.255/hook",
			"https://192.168.1.100/hook",
			"https://0.0.0.0/hook",
			"https://[::1]/hook",
			"https://[fc00::1]/hook",
			"https://[fdab:1234::1]/hook",
			"https://[fe80::1]/hook",
			"https://[::ffff:127.0.0.1]/hook",
			"http://hooks.slack.com/services/T1/B2/SECRET",
			"https://user:pass@example.com/hook",
			"https://internal/hook",
		];
		for (const url of blockedUrls) {
			const res = validateNotificationWebhookUrl(url);
			expect(res.ok, `Expected SSRF block for ${url}`).toBe(false);
		}

		const allowedUrls = [
			"https://discord.com/api/webhooks/123456789/superSecretDiscordToken",
			"https://ntfy.sh/rusuban-secret-alerts",
			"https://hooks.slack.com/services/T000/B000/test-token-placeholder",
			"https://alerts.example.com/webhooks/rusuban",
			"https://172.32.0.1/hook",
		];
		for (const url of allowedUrls) {
			const res = validateNotificationWebhookUrl(url);
			expect(res.ok, `Expected allowed URL for ${url}`).toBe(true);
		}
	});

	it("masks webhook secret tokens and strips query strings for all channel URLs", () => {
		const discordMasked = maskNotificationWebhookUrl(
			"https://discord.com/api/webhooks/987654321/SuperSecretTokenXYZ",
		);
		expect(discordMasked).toBe("https://discord.com/api/webhooks/987654321/***");
		expect(discordMasked).not.toContain("SuperSecretTokenXYZ");

		const slackMasked = maskNotificationWebhookUrl(
			"https://hooks.slack.com/services/T111/B222/MySlackSecret",
		);
		expect(slackMasked).toBe("https://hooks.slack.com/services/***");
		expect(slackMasked).not.toContain("MySlackSecret");

		const ntfyMasked = maskNotificationWebhookUrl("https://ntfy.sh/my-private-topic-999");
		expect(ntfyMasked).toBe("https://ntfy.sh/***");
		expect(ntfyMasked).not.toContain("my-private-topic-999");

		const webhookMasked = maskNotificationWebhookUrl(
			"https://example.com/hooks/secret-token-value?apiKey=topsecret",
		);
		expect(webhookMasked).toBe("https://example.com/hooks/***");
		expect(webhookMasked).not.toContain("secret-token-value");
		expect(webhookMasked).not.toContain("topsecret");
	});

	it("formats Discord embeds, ntfy headers, Slack mrkdwn blocks, and HMAC-signed webhooks", async () => {
		const captured: Array<{ url: string; init: RequestInit }> = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			captured.push({ url: String(input), init: init ?? {} });
			return new Response("ok", { status: 200 });
		}) as typeof fetch;

		const baseEvent: NotificationEvent = {
			id: "evnt_123456",
			eventType: "run.completed",
			projectId: "proj-alpha",
			title: "Run completed: ACP #42",
			summary: "Run run_1 finished with PASS in 12.3s.",
			url: "https://cloud.example.test/?project=proj-alpha&run=run_1",
			payload: { runId: "run_1", featureRef: "#42", status: "PASS" },
			timestamp: "2026-12-27T11:00:00.000Z",
		};

		// 1. Discord (green 0x22c55e for completed, red 0xef4444 for stalled, amber 0xf59e0b for decision)
		const dOk = await dispatchNotificationToChannel(
			{ kind: "discord", url: "https://discord.com/api/webhooks/111/secret" },
			baseEvent,
			mockFetch,
		);
		expect(dOk).toEqual({ ok: true, httpStatus: 200 });
		const discordBody = JSON.parse(String(captured[0]?.init.body)) as {
			embeds: Array<{
				title: string;
				description: string;
				color: number;
				url: string;
				fields: Array<{ name: string; value: string }>;
				footer: { text: string };
			}>;
		};
		expect(discordBody.embeds[0]?.color).toBe(0x22c55e);
		expect(discordBody.embeds[0]?.url).toBe(baseEvent.url);
		expect(discordBody.embeds[0]?.footer.text).toBe("Rusuban Cloud");
		expect(
			discordBody.embeds[0]?.fields.some((f) => f.name === "runId" && f.value === "run_1"),
		).toBe(true);

		await dispatchNotificationToChannel(
			{ kind: "discord", url: "https://discord.com/api/webhooks/111/secret" },
			{ ...baseEvent, eventType: "run.stalled" },
			mockFetch,
		);
		const stalledEmbed = (
			JSON.parse(String(captured[1]?.init.body)) as { embeds: Array<{ color: number }> }
		).embeds[0];
		expect(stalledEmbed?.color).toBe(0xef4444);

		await dispatchNotificationToChannel(
			{ kind: "discord", url: "https://discord.com/api/webhooks/111/secret" },
			{ ...baseEvent, eventType: "decision.required" },
			mockFetch,
		);
		const decisionEmbed = (
			JSON.parse(String(captured[2]?.init.body)) as { embeds: Array<{ color: number }> }
		).embeds[0];
		expect(decisionEmbed?.color).toBe(0xf59e0b);

		// 2. ntfy (plain text body + Title/Priority/Tags/Click/Authorization headers)
		await dispatchNotificationToChannel(
			{
				kind: "ntfy",
				url: "https://ntfy.sh/rusuban-test-topic",
				secretHeader: "Bearer tk_secret_ntfy",
			},
			{ ...baseEvent, eventType: "run.stalled", title: "Run stalled: #42" },
			mockFetch,
		);
		const ntfyCall = captured[3];
		const ntfyHeaders = (ntfyCall?.init.headers ?? {}) as Record<string, string>;
		expect(ntfyCall?.init.body).toBe(baseEvent.summary);
		expect(ntfyHeaders.Title).toBe("Run stalled: #42");
		expect(ntfyHeaders.Priority).toBe("high");
		expect(ntfyHeaders.Tags).toContain("warning");
		expect(ntfyHeaders.Click).toBe(baseEvent.url);
		expect(ntfyHeaders.Authorization).toBe("Bearer tk_secret_ntfy");

		// 3. Slack (text + mrkdwn blocks)
		await dispatchNotificationToChannel(
			{ kind: "slack", url: "https://hooks.slack.com/services/T1/B2/SECRET" },
			baseEvent,
			mockFetch,
		);
		const slackBody = JSON.parse(String(captured[4]?.init.body)) as {
			text: string;
			blocks: Array<{ type: string; text?: { type: string; text: string } }>;
		};
		expect(slackBody.text).toContain("Run completed: ACP #42");
		expect(slackBody.blocks[0]?.type).toBe("section");
		expect(slackBody.blocks[0]?.text?.type).toBe("mrkdwn");
		expect(slackBody.blocks[0]?.text?.text).toContain("Open in Rusuban Cloud");

		// 4. Generic Webhook (structured JSON + X-Rusuban-Signature HMAC-SHA256)
		const webhookSecret = "whsec_super_secret_signing_key";
		await dispatchNotificationToChannel(
			{
				kind: "webhook",
				url: "https://hooks.example.com/rusuban",
				secretHeader: webhookSecret,
			},
			baseEvent,
			mockFetch,
		);
		const whCall = captured[5];
		const whBodyStr = String(whCall?.init.body);
		const whHeaders = (whCall?.init.headers ?? {}) as Record<string, string>;
		const expectedSig = await signHmacSha256Hex(webhookSecret, whBodyStr);
		expect(whHeaders["X-Rusuban-Signature"]).toBe(`sha256=${expectedSig}`);
		expect(whHeaders["X-Rusuban-Event"]).toBe("run.completed");
		expect(JSON.parse(whBodyStr)).toMatchObject({
			id: "evnt_123456",
			eventType: "run.completed",
			projectId: "proj-alpha",
			title: baseEvent.title,
			summary: baseEvent.summary,
			url: baseEvent.url,
			timestamp: baseEvent.timestamp,
		});
	});
});

describe("RunDO Stall Watchdog, Reactive waitForEvent, run_wait / run_cancel & Notifications", () => {
	it("transitions a silent running job to STALLED via alarm(), emits run.stalled, notifies ProjectDO, and wakes waitForEvent", async () => {
		const projectId = "proj-stall-1";
		const proj = cloudEnv.PROJECT_DO.getByName(projectId);
		await proj.initProject({ id: projectId, name: "StallTest", repo: "acme/stall" });
		await proj.createNotificationChannel({
			name: "Ops Webhook",
			kind: "webhook",
			url: "https://alerts.example.test/hooks/stall-secret",
			events: ["run.stalled"],
			enabled: true,
		});

		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

		const runId = "run-stall-silent-1";
		const runStub = cloudEnv.RUN_DO.getByName(runId);
		await runStub.initRun({
			id: runId,
			projectId,
			featureRef: "#501",
			engine: "acp",
			title: "Silent ACP job",
			status: "running",
			stallTimeoutSec: 300,
		});

		// Start waiting reactively before stall occurs
		const waitPromise = runStub.waitForEvent(0, 15_000);

		// Simulate 305s of silence (> 300s stallTimeoutSec), then fire the scheduled DO alarm
		await runInDurableObject(runStub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE run_meta SET last_activity_at = ?",
				new Date(Date.now() - 305_000).toISOString(),
			);
		});
		const t0 = Date.now();
		const ranAlarm = await runDurableObjectAlarm(runStub);
		expect(ranAlarm).toBe(true);

		const waitResult = await waitPromise;
		const wakeElapsedMs = Date.now() - t0;
		expect(wakeElapsedMs).toBeLessThan(500);
		expect(waitResult.woke).toBe(true);
		expect(waitResult.timedOut).toBe(false);
		expect(waitResult.terminal).toBe(true);
		expect(waitResult.summary?.status).toBe("STALLED");
		expect(waitResult.events.some((e) => e.eventType === "run.stalled")).toBe(true);

		// Alarm must NOT be re-armed once stalled
		expect(await runDurableObjectAlarm(runStub)).toBe(false);

		// Confirm outbound run.stalled notification delivery was dispatched and recorded
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
			"https://alerts.example.test/hooks/stall-secret",
		);
		const deliveries = await proj.listNotificationDeliveries(10);
		expect(
			deliveries.some(
				(d) =>
					d.eventType === "run.stalled" &&
					d.status === "sent" &&
					d.kind === "webhook" &&
					Boolean(d.createdAt),
			),
		).toBe(true);

		// Confirm ProjectDO run mirror & GET /api/v1/dashboard/overview expose the STALLED run
		const projectRuns = await proj.listRuns(20);
		expect(
			projectRuns.some(
				(r) => r.id === runId && r.status === "STALLED" && Boolean(r.summary.reason),
			),
		).toBe(true);

		const overviewRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/dashboard/overview?project=${projectId}`,
			{
				headers: {
					"CF-Access-Client-Id": cloudEnv.CF_ACCESS_CLIENT_ID ?? "",
					"CF-Access-Client-Secret": cloudEnv.CF_ACCESS_CLIENT_SECRET ?? "",
				},
			},
		);
		expect(overviewRes.status).toBe(200);
		const overviewJson = (await overviewRes.json()) as {
			runs: Array<{ id: string; status: string; summary?: Record<string, unknown> }>;
		};
		expect(
			overviewJson.runs.some(
				(r) => r.id === runId && r.status === "STALLED" && Boolean(r.summary?.reason),
			),
		).toBe(true);

		// Confirm operator can explicitly cancel a STALLED run -> status transitions to cancelled
		const cancelledAfterStall = await runStub.cancelRun("operator_cleared_stall");
		expect(cancelledAfterStall?.status).toBe("cancelled");
		const runsAfterCancel = await proj.listRuns(20);
		expect(runsAfterCancel.find((r) => r.id === runId)?.status).toBe("cancelled");
	});

	it("resets last_activity_at on appendEvent and runner run.progress so active runs do NOT stall", async () => {
		const runId = "run-active-keepalive-1";
		const runStub = cloudEnv.RUN_DO.getByName(runId);
		await runStub.initRun({
			id: runId,
			projectId: "proj-keepalive",
			featureRef: "#502",
			engine: "acp",
			title: "Active streaming run",
			status: "running",
			stallTimeoutSec: 60,
		});

		// Age last_activity_at to 50s ago, then emit `run.progress` via runner WebSocket to reset it
		const agedIso = new Date(Date.now() - 50_000).toISOString();
		await runInDurableObject(runStub, (_instance, state) => {
			state.storage.sql.exec("UPDATE run_meta SET last_activity_at = ?", agedIso);
		});

		const fleet = cloudEnv.FLEET_COORDINATOR.getByName("global");
		const enroll = await fleet.createEnrollToken({
			os: "linux",
			trust: "dedicated-qa",
			name: "linux-progress-1",
			createdBy: "owner@example.test",
		});
		const wsRes = await SELF.fetch(
			"https://cloud.example.test/ws/runner?runnerId=linux-progress-1",
			{
				headers: { Upgrade: "websocket", Authorization: `Bearer ${enroll.token}` },
			},
		);
		expect(wsRes.status).toBe(101);
		const ws = wsRes.webSocket;
		if (!ws) throw new Error("Expected runner WebSocket");
		ws.accept();

		ws.send(
			JSON.stringify({
				jsonrpc: "2.0",
				method: "run.progress",
				params: { runId, step: "running tests", percent: 45 },
			}),
		);
		await new Promise((r) => setTimeout(r, 80));

		// Trigger alarm immediately after progress event -> elapsed << 60s, MUST stay running & reschedule!
		const ranAlarm = await runDurableObjectAlarm(runStub);
		expect(ranAlarm).toBe(true);

		const afterAlarm = await runStub.getSummary();
		expect(afterAlarm?.status).toBe("running");
		expect(afterAlarm?.lastActivityAt && afterAlarm.lastActivityAt > agedIso).toBe(true);
		const rescheduledAlarm = await runInDurableObject(runStub, (_instance, state) =>
			state.storage.getAlarm(),
		);
		expect(rescheduledAlarm).not.toBeNull();
		const events = await runStub.listEvents();
		expect(events.some((e) => e.eventType === "run.progress")).toBe(true);
		expect(events.some((e) => e.eventType === "run.stalled")).toBe(false);

		// Cleanly complete run so no alarm remains
		await runStub.completeRun({ status: "PASS", durationSec: 1.5 });
		ws.close(1000, "done");
		await new Promise((r) => setTimeout(r, 30));
	});

	it("wakes MCP run_wait immediately (<500ms) on run completion and supports run_status", async () => {
		const projectId = "proj-mcp-wait";
		const runA = "run-wait-a";
		const runB = "run-wait-b";

		await cloudEnv.RUN_DO.getByName(runA).initRun({
			id: runA,
			projectId,
			featureRef: "#601",
			engine: "acp",
			title: "Parallel run A",
			status: "running",
			stallTimeoutSec: 300,
		});
		await cloudEnv.RUN_DO.getByName(runB).initRun({
			id: runB,
			projectId,
			featureRef: "#602",
			engine: "acp",
			title: "Parallel run B",
			status: "running",
			stallTimeoutSec: 300,
		});

		const devToken = await mintToken("dev", projectId);

		// Fire completion on runA 60ms after invoking run_wait on both [runA, runB]
		const tStart = Date.now();
		const mcpWaitPromise = mcpRpc(devToken, "tools/call", {
			name: "run_wait",
			arguments: {
				runIds: [runA, runB],
				timeoutSec: 20,
			},
		});
		await new Promise((r) => setTimeout(r, 60));
		const tComplete = Date.now();
		await cloudEnv.RUN_DO.getByName(runA).completeRun({
			status: "PASS",
			durationSec: 1.2,
			satisfactionScore: 98,
		});

		const waitRes = await mcpWaitPromise;
		const wakeLatencyMs = Date.now() - tComplete;
		expect(waitRes.status).toBe(200);
		expect(Date.now() - tStart).toBeLessThan(2000);
		expect(wakeLatencyMs).toBeLessThan(500);

		const waitPayload = parseMcpToolJson<{
			settled: boolean;
			timedOut: boolean;
			wokeByRunId: string | null;
			runs: Record<string, { status: string } | null>;
			newEvents: Record<string, Array<{ eventType: string }>>;
		}>(waitRes);
		expect(waitPayload.wokeByRunId).toBe(runA);
		expect(waitPayload.timedOut).toBe(false);
		expect(waitPayload.settled).toBe(false); // runB is still running
		expect(waitPayload.runs[runA]?.status).toBe("PASS");
		expect(waitPayload.runs[runB]?.status).toBe("running");
		expect(waitPayload.newEvents[runA]?.some((e) => e.eventType === "run.completed")).toBe(true);

		// run_status MCP tool returns summary, events, stallTimeoutSec, lastActivityAt
		const statusRes = await mcpRpc(devToken, "tools/call", {
			name: "run_status",
			arguments: { runId: runA, afterSeq: 0 },
		});
		const statusPayload = parseMcpToolJson<{
			summary: { id: string; status: string };
			events: Array<{ eventType: string }>;
			stallTimeoutSec: number;
			lastActivityAt: string;
		}>(statusRes);
		expect(statusPayload.summary.id).toBe(runA);
		expect(statusPayload.summary.status).toBe("PASS");
		expect(statusPayload.stallTimeoutSec).toBe(300);
		expect(statusPayload.lastActivityAt).toBeTruthy();
		expect(statusPayload.events.length).toBeGreaterThan(0);

		// Cleanly cancel runB
		await cloudEnv.RUN_DO.getByName(runB).cancelRun("test_cleanup");

		// Also verify MCP run_wait wakes immediately (<500ms) when a run stalls via alarm()
		const runStallId = "run-wait-stall-mcp";
		const runStallStub = cloudEnv.RUN_DO.getByName(runStallId);
		await runStallStub.initRun({
			id: runStallId,
			projectId,
			featureRef: "#603",
			engine: "acp",
			title: "Stall wake MCP run",
			status: "running",
			stallTimeoutSec: 300,
		});
		await runInDurableObject(runStallStub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE run_meta SET last_activity_at = ?",
				new Date(Date.now() - 305_000).toISOString(),
			);
		});
		const stallWaitPromise = mcpRpc(devToken, "tools/call", {
			name: "run_wait",
			arguments: { runIds: [runStallId], timeoutSec: 20 },
		});
		await new Promise((r) => setTimeout(r, 40));
		const tAlarm = Date.now();
		const stallAlarmRan = await runDurableObjectAlarm(runStallStub);
		expect(stallAlarmRan).toBe(true);
		const stallWaitRes = await stallWaitPromise;
		expect(Date.now() - tAlarm).toBeLessThan(500);
		expect(stallWaitRes.status).toBe(200);
		const stallWaitPayload = parseMcpToolJson<{
			settled: boolean;
			wokeByRunId: string | null;
			runs: Record<string, { status: string } | null>;
			newEvents: Record<string, Array<{ eventType: string }>>;
		}>(stallWaitRes);
		expect(stallWaitPayload.settled).toBe(true);
		expect(stallWaitPayload.wokeByRunId).toBe(runStallId);
		expect(stallWaitPayload.runs[runStallId]?.status).toBe("STALLED");
		expect(stallWaitPayload.newEvents[runStallId]?.some((e) => e.eventType === "run.stalled")).toBe(
			true,
		);
	});

	it("cancels runs via MCP run_cancel and REST POST /api/v1/runs/:runId/cancel and forwards acp.cancel to runner", async () => {
		const projectId = "proj-cancel-1";
		const fleet = cloudEnv.FLEET_COORDINATOR.getByName("global");
		const enroll = await fleet.createEnrollToken({
			os: "macos",
			trust: "dedicated-qa",
			name: "mac-cancel-runner",
			createdBy: "owner@example.test",
		});

		const wsRes = await SELF.fetch(
			"https://cloud.example.test/ws/runner?runnerId=mac-cancel-runner",
			{
				headers: { Upgrade: "websocket", Authorization: `Bearer ${enroll.token}` },
			},
		);
		expect(wsRes.status).toBe(101);
		const ws = wsRes.webSocket;
		if (!ws) throw new Error("Expected runner WebSocket");
		ws.accept();

		const receivedMethods: Array<{ method: string; params: Record<string, unknown> }> = [];
		ws.addEventListener("message", (event) => {
			const msg = JSON.parse(String(event.data)) as {
				id?: string;
				method?: string;
				params?: Record<string, unknown>;
			};
			if (msg.method && msg.id) {
				receivedMethods.push({ method: msg.method, params: msg.params ?? {} });
				ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { cancelled: true } }));
			}
		});

		// 1. Cancel via REST POST /api/v1/runs/:runId/cancel
		const restRunId = "run-cancel-rest-1";
		await cloudEnv.RUN_DO.getByName(restRunId).initRun({
			id: restRunId,
			projectId,
			featureRef: "#701",
			runnerId: "mac-cancel-runner",
			engine: "acp",
			title: "Cancel via REST",
			status: "running",
		});

		const ciHeaders = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${cloudEnv.CI_AUTH_TOKEN ?? ""}`,
		};
		const getRes = await SELF.fetch(`https://cloud.example.test/api/v1/runs/${restRunId}`, {
			headers: ciHeaders,
		});
		expect(getRes.status).toBe(200);
		expect(await getRes.json()).toMatchObject({
			ok: true,
			run: { id: restRunId, status: "running" },
			stallTimeoutSec: 300,
		});

		const cancelRestRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/runs/${restRunId}/cancel`,
			{
				method: "POST",
				headers: ciHeaders,
				body: JSON.stringify({ reason: "operator_abort" }),
			},
		);
		expect(cancelRestRes.status).toBe(200);
		const cancelRestJson = (await cancelRestRes.json()) as {
			ok: boolean;
			run: { status: string };
			runnerCancel?: { ok: boolean };
		};
		expect(cancelRestJson.ok).toBe(true);
		expect(cancelRestJson.run.status).toBe("cancelled");
		expect(cancelRestJson.runnerCancel?.ok).toBe(true);

		// 2. Cancel via MCP run_cancel
		const mcpRunId = "run-cancel-mcp-1";
		await cloudEnv.RUN_DO.getByName(mcpRunId).initRun({
			id: mcpRunId,
			projectId,
			featureRef: "#702",
			runnerId: "mac-cancel-runner",
			engine: "acp",
			title: "Cancel via MCP",
			status: "running",
		});
		const devToken = await mintToken("dev", projectId);
		const cancelMcpRes = await mcpRpc(devToken, "tools/call", {
			name: "run_cancel",
			arguments: { runId: mcpRunId, reason: "superseded_by_new_commit" },
		});
		expect(cancelMcpRes.status).toBe(200);
		const cancelMcpJson = parseMcpToolJson<{
			ok: boolean;
			run: { status: string };
			runnerCancel?: { ok: boolean };
		}>(cancelMcpRes);
		expect(cancelMcpJson.ok).toBe(true);
		expect(cancelMcpJson.run.status).toBe("cancelled");
		expect(cancelMcpJson.runnerCancel?.ok).toBe(true);

		expect(receivedMethods.filter((m) => m.method === "acp.cancel")).toHaveLength(2);
		expect(receivedMethods[0]?.params.runId).toBe(restRunId);
		expect(receivedMethods[1]?.params.runId).toBe(mcpRunId);

		ws.close(1000, "done");
		await new Promise((r) => setTimeout(r, 30));
	});

	it("supports notification channels REST CRUD, URL masking, SSRF rejection, MCP tools, decision.required, rc.gate_changed, and 50-row cap", async () => {
		const projectId = "proj-notify-e2e";
		const proj = cloudEnv.PROJECT_DO.getByName(projectId);
		await proj.initProject({ id: projectId, name: "NotifyApp", repo: "acme/notify" });

		const ciHeaders = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${cloudEnv.CI_AUTH_TOKEN ?? ""}`,
		};

		// 1. SSRF URLs rejected with 400
		for (const badUrl of [
			"http://127.0.0.1/hook",
			"https://169.254.169.254/latest/meta-data",
			"https://localhost/webhook",
		]) {
			const badRes = await SELF.fetch(
				`https://cloud.example.test/api/v1/projects/${projectId}/notifications/channels`,
				{
					method: "POST",
					headers: ciHeaders,
					body: JSON.stringify({
						name: "Bad Hook",
						kind: "webhook",
						url: badUrl,
						events: ["run.failed"],
					}),
				},
			);
			expect(badRes.status).toBe(400);
		}

		// 2. Create Discord + ntfy channels; confirm raw secret tokens are NEVER returned
		const rawDiscordSecret = "VerySecretDiscordToken999";
		const createRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/projects/${projectId}/notifications/channels`,
			{
				method: "POST",
				headers: ciHeaders,
				body: JSON.stringify({
					name: "Team Discord",
					kind: "discord",
					url: `https://discord.com/api/webhooks/123456789/${rawDiscordSecret}`,
					secretHeader: "Bearer super-secret-header",
					events: ["decision.required", "rc.gate_changed", "runner.dropped"],
					enabled: true,
				}),
			},
		);
		expect(createRes.status).toBe(201);
		const createdText = await createRes.text();
		expect(createdText).not.toContain(rawDiscordSecret);
		expect(createdText).not.toContain("super-secret-header");
		const createdJson = JSON.parse(createdText) as {
			ok: boolean;
			channel: { id: string; maskedUrl: string; hasSecret: boolean; enabled: boolean };
		};
		expect(createdJson.channel.maskedUrl).toBe("https://discord.com/api/webhooks/123456789/***");
		expect(createdJson.channel.hasSecret).toBe(true);
		const channelId = createdJson.channel.id;

		// 3. GET list + PATCH update + MCP notifications_list never expose raw secret
		const listRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/projects/${projectId}/notifications/channels`,
			{ headers: ciHeaders },
		);
		expect(listRes.status).toBe(200);
		const listText = await listRes.text();
		expect(listText).not.toContain(rawDiscordSecret);
		expect(listText).not.toContain("super-secret-header");

		const patchRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/projects/${projectId}/notifications/channels/${channelId}`,
			{
				method: "PATCH",
				headers: ciHeaders,
				body: JSON.stringify({ name: "Release Discord" }),
			},
		);
		expect(patchRes.status).toBe(200);
		expect(await patchRes.json()).toMatchObject({
			ok: true,
			channel: { id: channelId, name: "Release Discord" },
		});

		// 4. Test ping via REST & MCP notifications_test
		const outboundCalls: Array<{ url: string; body: string }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			outboundCalls.push({ url: String(input), body: String(init?.body ?? "") });
			return new Response(null, { status: 204 });
		});

		const testRestRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/projects/${projectId}/notifications/channels/${channelId}/test`,
			{ method: "POST", headers: ciHeaders },
		);
		expect(testRestRes.status).toBe(200);
		expect(await testRestRes.json()).toMatchObject({
			ok: true,
			delivery: { channelId, status: "sent", httpStatus: 204 },
		});
		expect(outboundCalls).toHaveLength(1);

		const ownerToken = await mintToken("owner", projectId);
		const testMcpRes = await mcpRpc(ownerToken, "tools/call", {
			name: "notifications_test",
			arguments: { projectId, channelId },
		});
		expect(testMcpRes.status).toBe(200);
		expect(
			parseMcpToolJson<{ ok: boolean; delivery: { status: string } }>(testMcpRes),
		).toMatchObject({ ok: true, delivery: { status: "sent" } });
		expect(outboundCalls).toHaveLength(2);

		const listMcpRes = await mcpRpc(ownerToken, "tools/call", {
			name: "notifications_list",
			arguments: { projectId },
		});
		const listMcpText = JSON.stringify(listMcpRes.body);
		expect(listMcpText).not.toContain(rawDiscordSecret);
		expect(listMcpText).not.toContain("super-secret-header");
		const listMcpParsed = parseMcpToolJson<{
			channels: Array<{ id: string }>;
			deliveries: Array<{ status: string }>;
		}>(listMcpRes);
		expect(listMcpParsed.channels).toHaveLength(1);
		expect(listMcpParsed.deliveries.length).toBeGreaterThanOrEqual(2);

		// 5. createDecisionCard automatically triggers `decision.required` notification
		const beforeCardCalls = outboundCalls.length;
		await proj.createDecisionCard({
			kind: "spec",
			featureRef: "#800",
			title: "Approve notification architecture",
			context: "Ready for review",
			authorAgent: "discovery-agent",
			options: [{ id: "approve", label: "Approve", effect: "Proceed to dev" }],
		});
		expect(outboundCalls).toHaveLength(beforeCardCalls + 1);

		// 6. RC gate verdict transition triggers `rc.gate_changed` ONLY on real verdict change (no spam!)
		await proj.upsertHoldoutScenario({
			id: "sc-gate-1",
			domain: "core",
			title: "Launch smoke",
			priority: "P0",
			gate: "smoke-core",
			mode: "static",
			watchPaths: ["src/**"],
			platforms: ["macos", "windows"],
		});
		const beforeRcStartCalls = outboundCalls.length;
		const rcInit = await proj.startRcCampaign({
			projectId,
			tag: "v3.0.0-rc.1",
			commitSha: "aaaa1111",
			expectedSha256: { macos: SHA_TEST, windows: SHA_TEST },
		});
		expect(rcInit.verdict).toBe("BLOCKED_CUT_NEXT_RC");
		expect(outboundCalls).toHaveLength(beforeRcStartCalls);

		// First evidence upload (macos only): verdict STILL BLOCKED_CUT_NEXT_RC -> ZERO outbound calls (no spam!)
		await proj.submitEvidenceBundle({
			id: "ev-gate-mac",
			projectId,
			scenarioId: "sc-gate-1",
			title: "Launch smoke mac",
			featureRef: "#800",
			releaseTag: "v3.0.0-rc.1",
			platform: "macos",
			runnerName: "mac-1",
			engine: "refract",
			binarySha256: SHA_TEST,
			expectedSha256: SHA_TEST,
			passed: true,
			durationSec: 3,
			artifacts: [],
			mechanicalChecks: {},
		});
		expect(outboundCalls).toHaveLength(beforeRcStartCalls);

		// Second evidence upload (windows): flips verdict to PROMOTE_READY -> fires exactly 1 rc.gate_changed!
		await proj.submitEvidenceBundle({
			id: "ev-gate-win",
			projectId,
			scenarioId: "sc-gate-1",
			title: "Launch smoke win",
			featureRef: "#800",
			releaseTag: "v3.0.0-rc.1",
			platform: "windows",
			runnerName: "win-1",
			engine: "refract",
			binarySha256: SHA_TEST,
			expectedSha256: SHA_TEST,
			passed: true,
			durationSec: 4,
			artifacts: [],
			mechanicalChecks: {},
		});
		expect(outboundCalls).toHaveLength(beforeRcStartCalls + 1);

		// 7. Runner disconnect while holding active lease triggers `runner.dropped`
		const fleet = cloudEnv.FLEET_COORDINATOR.getByName("global");
		const dropEnroll = await fleet.createEnrollToken({
			os: "linux",
			trust: "dedicated-qa",
			name: "linux-drop-1",
			createdBy: "owner@example.test",
		});
		const dropWsRes = await SELF.fetch(
			"https://cloud.example.test/ws/runner?runnerId=linux-drop-1",
			{
				headers: { Upgrade: "websocket", Authorization: `Bearer ${dropEnroll.token}` },
			},
		);
		const dropWs = dropWsRes.webSocket;
		if (!dropWs) throw new Error("Expected drop WebSocket");
		dropWs.accept();
		await fleet.acquireLease({
			runnerId: "linux-drop-1",
			holder: "dev-agent",
			jobId: "job-drop-1",
			featureRef: "#801",
			projectId,
		});
		const beforeDropCalls = outboundCalls.length;
		dropWs.close(1000, "network dropped");
		await new Promise((r) => setTimeout(r, 120));
		expect(outboundCalls).toHaveLength(beforeDropCalls + 1);

		const deliveriesRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/projects/${projectId}/notifications/deliveries`,
			{ headers: ciHeaders },
		);
		expect(deliveriesRes.status).toBe(200);
		const deliveriesJson = (await deliveriesRes.json()) as {
			deliveries: Array<{ eventType: string; status: string }>;
		};
		expect(deliveriesJson.deliveries.some((d) => d.eventType === "decision.required")).toBe(true);
		expect(deliveriesJson.deliveries.some((d) => d.eventType === "rc.gate_changed")).toBe(true);
		expect(deliveriesJson.deliveries.some((d) => d.eventType === "runner.dropped")).toBe(true);

		// 8. Cap notification_deliveries to newest 50 rows
		for (let i = 0; i < 52; i++) {
			await proj.dispatchProjectNotification({
				eventType: "decision.required",
				title: `Cap test #${i}`,
				summary: `Delivery cap check ${i}`,
			});
		}
		const capped = await proj.listNotificationDeliveries(50);
		expect(capped).toHaveLength(50);
		expect(capped[0]?.title).toBe("Cap test #51");

		// 9. DELETE channel
		const delRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/projects/${projectId}/notifications/channels/${channelId}`,
			{ method: "DELETE", headers: ciHeaders },
		);
		expect(delRes.status).toBe(200);
		expect(await proj.listNotificationChannels()).toHaveLength(0);
	});
});
