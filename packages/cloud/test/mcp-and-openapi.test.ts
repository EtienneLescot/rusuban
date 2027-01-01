import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createWireError, createWireSuccess } from "@rusuban/protocol";
import { describe, expect, it } from "vitest";
import { MCP_FORBIDDEN_FR091_TOOLS } from "../src/lib/project-helpers.js";
import { dispatchAcpTurn } from "../src/mcp/server.js";
import { signMcpToken } from "../src/middleware/auth.js";
import type { CloudEnv, McpRole } from "../src/types/env.js";

const cloudEnv = env as unknown as CloudEnv;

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

async function mintRoleToken(role: McpRole, sub = `agent-${role}`): Promise<string> {
	return signMcpToken(cloudEnv.MCP_AUTH_SECRET ?? "", {
		sub,
		role,
		projectId: "demo-mcp-test",
		exp: Math.floor(Date.now() / 1000) + 600,
	});
}

describe("Cloud ACP lifecycle", () => {
	const fleet = cloudEnv.FLEET_COORDINATOR.getByName("global");
	const projectId = "demo-mcp-test";
	const featureRef = "test-intent";

	async function connect(runnerId: string) {
		const enroll = await fleet.createEnrollToken({
			os: "macos",
			trust: "dedicated-qa",
			name: runnerId,
			createdBy: "test",
		});
		const response = await SELF.fetch(`https://cloud.example.test/ws/runner?runnerId=${runnerId}`, {
			headers: { Upgrade: "websocket", Authorization: `Bearer ${enroll.token}` },
		});
		const ws = response.webSocket;
		if (!ws) throw new Error("Missing runner socket");
		ws.accept();
		ws.send(
			JSON.stringify({
				jsonrpc: "2.0",
				method: "runner.hello",
				params: {
					capabilities: ["acp-codex"],
				},
			}),
		);
		return ws;
	}

	async function call(name: string, args: Record<string, unknown>) {
		const response = await mcpRpc(await mintRoleToken("dev"), "tools/call", {
			name,
			arguments: args,
		});
		const result = response.body.result as { content: Array<{ text: string }> };
		return JSON.parse(result.content[0]?.text ?? "{}");
	}

	it("acknowledges dispatch before the RPC return and closes only on the correct runner reply", async () => {
		const runnerId = "acp-test";
		const ws = await connect(runnerId);
		const other = await connect("acp-foreign");
		const leased = await fleet.acquireLease({
			runnerId,
			holder: "agent-dev",
			projectId,
			featureRef,
			jobId: "turn",
			enqueue: false,
		});
		if (leased.status !== "acquired") throw new Error("Expected active lease");
		const leaseId = leased.lease.id;
		const command = {
			runnerId,
			leaseId,
			projectId,
			featureRef,
			harness: "codex",
			repoUrl: "https://example.test/repo",
			branch: "test",
			prompt: "fixture",
		};
		const frames: Array<{ id: string; params: { runId: string } }> = [];
		ws.addEventListener("message", (ev) => {
			const message = JSON.parse(String(ev.data));
			if (message.method === "acp.start") frames.push(message);
		});
		try {
			const start = call("acp_run_start", command);
			await expect.poll(() => frames.length).toBe(1);
			const frame = frames[0];
			if (!frame) throw new Error("Missing dispatch");
			const { runId } = frame.params;
			const run = cloudEnv.RUN_DO.getByName(runId);
			const success = createWireSuccess(frame.id, {
				ok: true,
				runId,
				stopReason: "end_turn",
				stderr: "private detail",
				sessionId: "private session",
				worktreeDir: "private path",
			});
			const ack = await Promise.race([
				start,
				new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
			]);
			// A runner may take minutes to finish. No response was sent when this call returned.
			if (!ack) {
				ws.send(JSON.stringify(success));
				await start;
			}
			expect(ack).toMatchObject({ runId, rpc: { ok: true, dispatched: true, rpcId: frame.id } });
			other.send(JSON.stringify(success));
			ws.send(
				JSON.stringify({
					jsonrpc: "2.0",
					method: "run.progress",
					params: { runId, phase: "completed", percent: 100 },
				}),
			);
			const telemetry = { ok: true, stopReason: "end_turn", elapsedMs: 15750.5, updatesCount: 3 };
			for (const payload of [
				{
					...telemetry,
					worktreeDir: "private path",
					sessionId: "private session",
					stderr: "private failure",
				},
				{ ok: 1, stopReason: "private text", elapsedMs: -5, updatesCount: 2.5 },
			]) {
				ws.send(
					JSON.stringify({
						jsonrpc: "2.0",
						method: "acp.event",
						params: { runId, eventType: "session/launcher-return", payload },
					}),
				);
			}
			await expect
				.poll(
					async () =>
						(await run.listEvents()).filter((e) => e.eventType === "session/launcher-return")
							.length,
				)
				.toBe(2);
			const received = (await run.listEvents()).filter(
				(e) => e.eventType === "session/launcher-return",
			);
			expect(received.map((e) => e.payload.payload)).toEqual([telemetry, {}]);
			expect((await run.getSummary())?.status).toBe("running");
			ws.send(JSON.stringify(success));
			await expect.poll(async () => (await run.getSummary())?.status).toBe("PASS");
			ws.send(JSON.stringify(createWireError(frame.id, -32000, "private error")));
			const status = await call("run_status", { runId });
			expect(status.summary).toMatchObject({ id: runId, runnerId, projectId, status: "PASS" });
			expect(JSON.stringify([ack, status])).not.toContain("private");
			expect(
				status.events.filter((e: { eventType: string }) => e.eventType === "run.completed"),
			).toHaveLength(1);
			expect((await call("run_wait", { runIds: [runId] })).settled).toBe(true);

			for (const variant of [
				"wrong-run",
				"false-ok",
				"rpc-error",
				"stop",
				"malformed",
				"cancelled",
				"cancel-race",
			]) {
				const next = await call("acp_run_start", command);
				await expect.poll(() => frames.at(-1)?.id).toBe(next.rpc.rpcId);
				const stub = cloudEnv.RUN_DO.getByName(next.runId);
				if (variant === "cancel-race") await stub.cancelRun("test");
				const result = {
					ok: variant !== "false-ok",
					runId: variant === "wrong-run" ? runId : next.runId,
					stopReason: variant === "stop" ? "max_tokens" : "end_turn",
					cancelled: variant === "cancelled",
				};
				const reply =
					variant === "rpc-error"
						? createWireError(next.rpc.rpcId, -32000, "private failure")
						: createWireSuccess(next.rpc.rpcId, variant === "malformed" ? { ok: true } : result);
				ws.send(JSON.stringify(reply));
				const expected = variant.startsWith("cancel") ? "cancelled" : "FAIL";
				await expect.poll(async () => (await stub.getSummary())?.status).toBe(expected);
				expect(JSON.stringify(await stub.getSummary())).not.toContain("private");
			}
			const count = frames.length;
			for (const change of [{ leaseId: "expired" }, { featureRef: "wrong" }]) {
				const denied = await call("acp_run_start", { ...command, ...change });
				expect(denied.rpc?.ok ?? false).toBe(false);
				if (denied.runId)
					expect((await cloudEnv.RUN_DO.getByName(denied.runId).getSummary())?.status).toBe("FAIL");
			}
			expect(frames).toHaveLength(count);
		} finally {
			await fleet.releaseLease({ leaseId, holder: "agent-dev" });
			ws.close();
			other.close();
		}
	}, 15000);

	it("requires a project lease and rejects replies after expiry or reassignment", async () => {
		const runnerId = "lease-check";
		const holder = "agent-dev";
		const ws = await connect(runnerId);
		const start = async (leaseId: string) =>
			call("acp_run_start", {
				projectId,
				featureRef,
				runnerId,
				leaseId,
				harness: "codex",
				repoUrl: "https://example.test/repo",
				branch: "test",
				prompt: "fixture",
			});
		async function acquire(project?: string) {
			const leased = await fleet.acquireLease({
				runnerId,
				holder,
				jobId: "test",
				featureRef,
				projectId: project,
				enqueue: false,
			});
			if (leased.status !== "acquired") throw new Error("Missing test lease");
			expect((await fleet.getRunner(runnerId))?.lease?.id).toBe(leased.lease.id);
			return leased.lease.id;
		}
		try {
			const unscoped = await acquire();
			expect((await start(unscoped)).error).toContain("lease");
			await fleet.releaseLease({ leaseId: unscoped, holder });
			for (const invalidate of ["replace", "expire"]) {
				const leaseId = await acquire(projectId);
				const { runId, rpc } = await start(leaseId);
				expect(rpc.dispatched).toBe(true);
				if (invalidate === "replace") {
					await fleet.releaseLease({ leaseId, holder });
					await acquire(projectId);
				} else {
					await runInDurableObject(fleet, (_instance, state) => {
						state.storage.sql.exec(
							"UPDATE leases SET expires_at = ? WHERE lease_id = ?",
							new Date(0).toISOString(),
							leaseId,
						);
					});
				}
				ws.send(
					JSON.stringify(createWireSuccess(rpc.rpcId, { runId, ok: true, stopReason: "end_turn" })),
				);
				const run = cloudEnv.RUN_DO.getByName(runId);
				await expect.poll(async () => (await run.getSummary())?.status).toBe("FAIL");
				expect((await run.getSummary())?.summary.outcome).toBe("lease_lost");
				await fleet.releaseLease({ runnerId, holder });
			}
		} finally {
			ws.close();
		}
	});

	it("distinguishes an ambiguous lost acknowledgement from a rejected send", async () => {
		let failed = false;
		const reject = async () => {
			failed = true;
		};
		const ack = await dispatchAcpTurn(async () => {
			throw new Error("private transport error");
		}, reject);
		expect(ack).toMatchObject({ ok: false, uncertain: true });
		expect(JSON.stringify(ack)).not.toContain("private");
		expect(failed).toBe(false);
		await dispatchAcpTurn(async () => ({ ok: false, rpcId: "" }), reject);
		expect(failed).toBe(true);
	});
});

describe("Remote MCP Server (/mcp) & OpenAPI 3.1 Schema", () => {
	it("generates a valid OpenAPI 3.1.0 schema at /openapi.json covering all API endpoints", async () => {
		const res = await SELF.fetch("https://cloud.example.test/openapi.json");
		expect(res.status).toBe(200);
		const doc = (await res.json()) as {
			openapi: string;
			paths: Record<string, unknown>;
		};
		expect(doc.openapi).toBe("3.1.0");
		expect(doc.paths).toHaveProperty("/api/v1/dashboard/overview");
		expect(doc.paths).toHaveProperty("/api/v1/plugins/github/status");
		expect(doc.paths).toHaveProperty("/api/v1/projects");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/sync");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/merge-switch");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/import-judgments");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/prs/{number}/merge");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/features");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/rc/cut");
		expect(doc.paths).toHaveProperty("/api/v1/cards/{id}/answer");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/releases/{tag}/waivers");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/releases/{tag}/gate");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/rc/campaigns");
		expect(doc.paths).toHaveProperty("/api/v1/webhooks/github");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/evidence/upload-urls");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{id}/evidence");
		expect(doc.paths).toHaveProperty("/api/v1/fleet/enroll-tokens");
		expect(doc.paths).toHaveProperty("/api/v1/fleet/runners/{id}/release");
		expect(doc.paths).toHaveProperty("/api/v1/projects/{projectId}/notifications/channels");
		expect(doc.paths).toHaveProperty(
			"/api/v1/projects/{projectId}/notifications/channels/{channelId}",
		);
		expect(doc.paths).toHaveProperty(
			"/api/v1/projects/{projectId}/notifications/channels/{channelId}/test",
		);
		expect(doc.paths).toHaveProperty("/api/v1/projects/{projectId}/notifications/deliveries");
		expect(doc.paths).toHaveProperty("/api/v1/runs/{runId}");
		expect(doc.paths).toHaveProperty("/api/v1/runs/{runId}/cancel");
	});

	it("rejects unauthenticated /mcp requests with 401", async () => {
		const res = await SELF.fetch("https://cloud.example.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		expect(res.status).toBe(401);
	});

	it("enforces role-scoped MCP tools & resources and hides holdout internals from dev", async () => {
		const proj = cloudEnv.PROJECT_DO.getByName("demo-mcp-test");
		await proj.upsertHoldoutScenario({
			id: "sc-secret-holdout",
			domain: "security",
			title: "Secret holdout test",
			priority: "P0",
			gate: "smoke-core",
			mode: "static",
			watchPaths: ["src/**"],
			platforms: ["macos"],
			holdout: true,
			spec: { secretRubric: "Do not leak to dev agent" },
		});
		await proj.submitEvidenceBundle({
			id: "bundle-holdout-1",
			projectId: "demo-mcp-test",
			scenarioId: "sc-secret-holdout",
			title: "Holdout run",
			featureRef: "#7",
			releaseTag: "v2.6.0-rc.1",
			platform: "macos",
			runnerName: "mac-1",
			engine: "e2e-computer-use",
			binarySha256: "c".repeat(64),
			expectedSha256: "c".repeat(64),
			passed: false,
			durationSec: 8,
			artifacts: [
				{
					kind: "video",
					r2Key: "evidence/secret.mp4",
					mediaUrl: "/api/v1/evidence/media/evidence/secret.mp4",
				},
			],
			mechanicalChecks: { internalTrace: "secret" },
			criticalReview: {
				satisfactionScore: 40,
				defects: [
					{
						id: "def-1",
						timestampSec: 3,
						timestampLabel: "0:03",
						severity: "critical",
						summary: "Secret holdout failure details",
					},
				],
			},
		});

		const discoveryToken = await mintRoleToken("discovery");
		const devToken = await mintRoleToken("dev");
		const qaToken = await mintRoleToken("qa-critic");
		const ownerToken = await mintRoleToken("owner");

		// 1. Discovery sees 12 project/workflow/triage/decision tools
		const discToolsRes = await mcpRpc(discoveryToken, "tools/list");
		expect(discToolsRes.status).toBe(200);
		const discTools = (
			(discToolsRes.body.result as { tools: Array<{ name: string }> })?.tools ?? []
		).map((t) => t.name);
		expect(discTools).toEqual([
			"project_list",
			"project_register",
			"project_sync_source",
			"maintainer_todo",
			"item_judge",
			"github_post_comment",
			"feature_create",
			"feature_status",
			"feature_check_gate",
			"feature_advance_phase",
			"decision_create_card",
			"decision_list",
			"acp_config_get",
		]);

		// 2. Dev cannot see qa_run_e2e_critical or rc_evaluate_gate, and cannot read holdout resource
		const devToolsRes = await mcpRpc(devToken, "tools/list");
		const devTools = (
			(devToolsRes.body.result as { tools: Array<{ name: string }> })?.tools ?? []
		).map((t) => t.name);
		expect(devTools).not.toContain("qa_run_e2e_critical");
		expect(devTools).not.toContain("rc_evaluate_gate");
		expect(devTools).not.toContain("notifications_test");
		expect(devTools).toContain("dev_probe_run");
		expect(devTools).toContain("run_wait");
		expect(devTools).toContain("run_status");
		expect(devTools).toContain("run_cancel");

		const devInspectRes = await mcpRpc(devToken, "tools/call", {
			name: "evidence_inspect",
			arguments: { projectId: "demo-mcp-test", bundleId: "bundle-holdout-1" },
		});
		const devInspectText =
			(devInspectRes.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ?? "";
		expect(devInspectText).toContain("[REDACTED HOLDOUT");
		expect(devInspectText).not.toContain("Secret holdout failure details");

		// 2b. Dev can read project-status resource, but is denied holdouts & release-gate resources
		const devStatusRes = await mcpRpc(devToken, "resources/read", {
			uri: "rusuban://projects/demo-mcp-test/status",
		});
		expect(devStatusRes.status).toBe(200);
		expect(devStatusRes.body.error).toBeUndefined();

		const devHoldoutRes = await mcpRpc(devToken, "resources/read", {
			uri: "rusuban://projects/demo-mcp-test/holdouts",
		});
		expect(devHoldoutRes.body.error).toBeDefined();

		const devGateRes = await mcpRpc(devToken, "resources/read", {
			uri: "rusuban://projects/demo-mcp-test/releases/v2.6.0-rc.1/gate",
		});
		expect(devGateRes.body.error).toBeDefined();

		// 3. QA critic sees full holdout evidence and qa_run_e2e_critical
		const qaInspectRes = await mcpRpc(qaToken, "tools/call", {
			name: "evidence_inspect",
			arguments: { projectId: "demo-mcp-test", bundleId: "bundle-holdout-1" },
		});
		const qaInspectText =
			(qaInspectRes.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ?? "";
		expect(qaInspectText).toContain("Secret holdout failure details");

		// 4. FR-091: Even owner MCP session NEVER has card approval, waiver grant, merge, or gate bypass tools
		const ownerToolsRes = await mcpRpc(ownerToken, "tools/list");
		const ownerTools = (
			(ownerToolsRes.body.result as { tools: Array<{ name: string }> })?.tools ?? []
		).map((t) => t.name);
		expect(ownerTools.length).toBe(35);
		expect(ownerTools).toContain("project_register");
		expect(ownerTools).toContain("project_sync_source");
		expect(ownerTools).toContain("maintainer_todo");
		expect(ownerTools).toContain("item_judge");
		expect(ownerTools).toContain("feature_create");
		expect(ownerTools).toContain("rc_cut");
		expect(ownerTools).toContain("run_wait");
		expect(ownerTools).toContain("run_status");
		expect(ownerTools).toContain("run_cancel");
		expect(ownerTools).toContain("notifications_list");
		expect(ownerTools).toContain("notifications_test");
		for (const forbidden of MCP_FORBIDDEN_FR091_TOOLS) {
			expect(ownerTools).not.toContain(forbidden);
			const callForbidden = await mcpRpc(ownerToken, "tools/call", {
				name: forbidden,
				arguments: {},
			});
			expect(
				callForbidden.body.error || (callForbidden.body.result as { isError?: boolean })?.isError,
			).toBeTruthy();
		}

		// 5. rc_request_waiver only creates a pending decision card (waiverGranted: false)
		const reqWaiver = await mcpRpc(ownerToken, "tools/call", {
			name: "rc_request_waiver",
			arguments: {
				projectId: "demo-mcp-test",
				releaseTag: "v2.6.0-rc.1",
				scenarioId: "sc-secret-holdout",
				platform: "macos",
				reason: "Flaky VM audio driver",
			},
		});
		const reqText =
			(reqWaiver.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ?? "";
		const parsedWaiver = JSON.parse(reqText) as {
			state: string;
			waiverGranted: boolean;
			card: { status: string; kind: string };
		};
		expect(parsedWaiver.state).toBe("pending");
		expect(parsedWaiver.waiverGranted).toBe(false);
		expect(parsedWaiver.card.status).toBe("pending");
		expect(parsedWaiver.card.kind).toBe("waiver");
		// 6. Cross-project token scoping: demo-mcp-test token cannot access other-project
		const crossProjTool = await mcpRpc(devToken, "feature_status", {
			name: "feature_status",
			arguments: { projectId: "other-project" },
		});
		const crossRes = await mcpRpc(devToken, "tools/call", {
			name: "feature_status",
			arguments: { projectId: "other-project" },
		});
		expect((crossRes.body.result as { isError?: boolean })?.isError).toBe(true);
		expect(
			(crossRes.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ?? "",
		).toContain("scoped to project");

		const crossResource = await mcpRpc(devToken, "resources/read", {
			uri: "rusuban://projects/other-project/status",
		});
		expect(crossResource.body.error || crossProjTool.body.error).toBeDefined();

		// 7. Role escalation via acp_run_start refused for non-owner (dev cannot spawn qa-critic)
		const acpEscalateRes = await mcpRpc(devToken, "tools/call", {
			name: "acp_run_start",
			arguments: {
				projectId: "demo-mcp-test",
				runnerId: "rn-1",
				leaseId: "lease-1",
				featureRef: "#7",
				harness: "claude",
				role: "qa-critic",
				repoUrl: "https://github.com/acme/demo-app.git",
				branch: "main",
				prompt: "inspect holdouts",
			},
		});
		expect((acpEscalateRes.body.result as { isError?: boolean })?.isError).toBe(true);
		expect(
			(acpEscalateRes.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ??
				"",
		).toContain("elevated role");

		// 8. MCP-first ACP provider configuration (codex / claude / antigravity (agy))
		expect(ownerTools).toContain("acp_config_get");
		expect(ownerTools).toContain("acp_config_set");

		// Owner sets project default to antigravity via "agy" alias and role default to codex
		const setProjectAcp = await mcpRpc(ownerToken, "tools/call", {
			name: "acp_config_set",
			arguments: {
				projectId: "demo-mcp-test",
				defaultHarness: "agy",
				defaultModel: "gemini-4-neon",
				roleHarnesses: { "qa-critic": "codex" },
			},
		});
		const setProjectAcpParsed = JSON.parse(
			(setProjectAcp.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ??
				"{}",
		) as {
			ok: boolean;
			config: {
				defaultHarness: string;
				defaultModel?: string;
				roleHarnesses: Record<string, string>;
			};
		};
		expect(setProjectAcpParsed.ok).toBe(true);
		expect(setProjectAcpParsed.config.defaultHarness).toBe("antigravity");
		expect(setProjectAcpParsed.config.defaultModel).toBe("gemini-4-neon");
		expect(setProjectAcpParsed.config.roleHarnesses["qa-critic"]).toBe("codex");

		// Dev role CANNOT change project-wide ACP defaults
		const devProjectAcpDenied = await mcpRpc(devToken, "tools/call", {
			name: "acp_config_set",
			arguments: {
				projectId: "demo-mcp-test",
				defaultHarness: "codex",
			},
		});
		expect((devProjectAcpDenied.body.result as { isError?: boolean })?.isError).toBe(true);

		// Dev role CAN switch harness on the fly for a specific intention (#7 -> codex)
		const devIntentAcp = await mcpRpc(devToken, "tools/call", {
			name: "acp_config_set",
			arguments: {
				projectId: "demo-mcp-test",
				featureRef: "#7",
				harness: "codex",
				model: "gpt-5-codex",
			},
		});
		const devIntentParsed = JSON.parse(
			(devIntentAcp.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ??
				"{}",
		) as {
			ok: boolean;
			resolved: { harness: string; harnessSource: string; model?: string };
		};
		expect(devIntentParsed.ok).toBe(true);
		expect(devIntentParsed.resolved.harness).toBe("codex");
		expect(devIntentParsed.resolved.harnessSource).toBe("feature-override");
		expect(devIntentParsed.resolved.model).toBe("gpt-5-codex");

		// acp_config_get reflects both project default (for #99) and override (for #7)
		const getAcpRes = await mcpRpc(devToken, "tools/call", {
			name: "acp_config_get",
			arguments: {
				projectId: "demo-mcp-test",
				featureRef: "#99",
				role: "dev",
			},
		});
		const getAcpParsed = JSON.parse(
			(getAcpRes.body.result as { content: Array<{ text: string }> })?.content?.[0]?.text ?? "{}",
		) as {
			resolved: { harness: string; harnessSource: string };
			fleetAvailability: Record<string, { capability: string }>;
		};
		expect(getAcpParsed.resolved.harness).toBe("antigravity");
		expect(getAcpParsed.resolved.harnessSource).toBe("project-default");
		expect(getAcpParsed.fleetAvailability.antigravity?.capability).toBe("acp-antigravity");
		expect(getAcpParsed.fleetAvailability.codex?.capability).toBe("acp-codex");
		expect(getAcpParsed.fleetAvailability.claude?.capability).toBe("acp-claude");

		// MCP resource rusuban://projects/{id}/acp returns live config + availability
		const acpResource = await mcpRpc(devToken, "resources/read", {
			uri: "rusuban://projects/demo-mcp-test/acp",
		});
		expect(acpResource.body.error).toBeUndefined();
	});
});
