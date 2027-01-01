import { type CallToolResult, McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import {
	ACP_HARNESSES,
	acpHarnessCapability,
	ItemJudgmentSchema,
	normalizeAcpHarness,
	resolveEffectiveAcpSelection,
} from "@rusuban/protocol";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
	type RunEventRecord,
	type RunSummary,
	TERMINAL_RUN_STATUSES,
} from "../durable-objects/run.js";
import { resolveUploadSigningSecret, signUploadToken } from "../lib/crypto.js";
import { createGitHubPluginFromEnv, syncProjectWithGitHub } from "../lib/github-runtime.js";
import {
	assertMcpResourceAccess,
	assertMcpToolAccess,
	FR091_SAFE_CARD_NOTE,
	McpAccessDeniedError,
} from "../lib/mcp-guards.js";
import { isMcpResourceAllowed, isMcpToolAllowed } from "../lib/project-helpers.js";
import {
	createProjectFeature,
	cutProjectRc,
	listRegisteredProjects,
	registerProject,
} from "../lib/projects-store.js";
import { sanitizeArtifactFilename } from "../lib/r2-streaming.js";
import { signMcpToken } from "../middleware/auth.js";
import type { AuthPrincipal, CloudEnv, McpRole, RunnerOs } from "../types/env.js";

function jsonContent(data: unknown): CallToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
	};
}

function errorContent(message: string): CallToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify({ error: message }) }],
		isError: true,
	};
}

/** Losing the fleet acknowledgement cannot establish whether the runner got the command. */
export async function dispatchAcpTurn<T extends { ok: boolean; rpcId: string }>(
	send: () => Promise<T>,
	onRejected: () => Promise<void>,
) {
	let rpc: T;
	try {
		rpc = await send();
	} catch {
		return {
			ok: false,
			rpcId: "",
			uncertain: true,
			error: "ACP acknowledgement unavailable. Follow the existing run before retrying.",
		};
	}
	if (!rpc.ok) await onRejected();
	return rpc;
}

async function recordAuditLog(
	env: CloudEnv,
	entry: {
		projectId?: string;
		actor: string;
		actorRole: string;
		action: string;
		targetType: string;
		targetId: string;
		payload?: Record<string, unknown>;
	},
): Promise<void> {
	try {
		await env.DB.prepare(
			`INSERT INTO audit_log (id, project_id, actor, actor_role, action, target_type, target_id, payload_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				`aud_${crypto.randomUUID().slice(0, 12)}`,
				entry.projectId ?? null,
				entry.actor,
				entry.actorRole,
				entry.action,
				entry.targetType,
				entry.targetId,
				JSON.stringify(entry.payload ?? {}),
				new Date().toISOString(),
			)
			.run();
	} catch {
		// Audit logging is best-effort when D1 migrations are not initialized in isolated unit tests
	}
}

function parseProjectResourceId(projectIdParam: string | string[] | undefined): string {
	const raw = Array.isArray(projectIdParam) ? projectIdParam[0] : projectIdParam;
	return raw || "default";
}

function parseSingleVar(val: string | string[] | undefined): string {
	return (Array.isArray(val) ? val[0] : val) ?? "";
}

function assertProjectScope(principal: AuthPrincipal, projectId: string): void {
	if (principal.projectId && principal.projectId !== projectId) {
		throw new McpAccessDeniedError(
			`Token is scoped to project "${principal.projectId}", cannot access "${projectId}".`,
		);
	}
}

/**
 * Builds a role-scoped MCP Server instance per request (stateless Workers pattern).
 * Enforces role tool/resource visibility, project token scoping, and FR-091 (no MCP tool
 * can ever approve cards, grant waivers, or bypass gates).
 */
export function createRusubanMcpServer(env: CloudEnv, principal: AuthPrincipal): McpServer {
	const server = new McpServer(
		{
			name: "rusuban-cloud",
			version: "0.1.0",
		},
		{
			instructions:
				"Rusuban Cloud Control Plane (MCP-Native). Tools are strictly scoped by role and project. FR-091: No MCP tool can approve human decision cards, grant waivers, or bypass deterministic gates.",
		},
	);

	const role: McpRole = principal.role;

	const registerScopedTool = <TShape extends z.ZodRawShape>(
		name: string,
		description: string,
		inputSchema: z.ZodObject<TShape>,
		handler: (args: z.infer<z.ZodObject<TShape>>) => Promise<CallToolResult>,
	): void => {
		if (!isMcpToolAllowed(role, name)) {
			return;
		}
		server.registerTool(
			name,
			{
				description,
				inputSchema,
			},
			async (args) => {
				try {
					assertMcpToolAccess(role, name);
					return await handler(args as z.infer<z.ZodObject<TShape>>);
				} catch (error) {
					return errorContent(error instanceof Error ? error.message : String(error));
				}
			},
		);
	};

	// ── Resources (Role-Scoped) ───────────────────────────────────────────────────────────────

	if (isMcpResourceAllowed(role, "rusuban://projects/{id}/status")) {
		server.registerResource(
			"project-status",
			new ResourceTemplate("rusuban://projects/{id}/status", { list: undefined }),
			{
				title: "Project SDLC Status",
				description: "Project metadata, features pipeline, and pending human cards.",
				mimeType: "application/json",
			},
			async (uri, vars) => {
				assertMcpResourceAccess(role, uri.href);
				const projectId = parseProjectResourceId(vars.id);
				assertProjectScope(principal, projectId);
				const stub = env.PROJECT_DO.getByName(projectId);
				const [meta, features, cards] = await Promise.all([
					stub.getProjectMeta(),
					stub.listFeatures(),
					stub.listCards(),
				]);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify({ project: meta ?? { id: projectId }, features, cards }),
						},
					],
				};
			},
		);
	}

	if (isMcpResourceAllowed(role, "rusuban://projects/{id}/acp")) {
		server.registerResource(
			"project-acp",
			new ResourceTemplate("rusuban://projects/{id}/acp", { list: undefined }),
			{
				title: "Project ACP Provider Configuration",
				description:
					"Project ACP harness defaults (codex, claude, antigravity/agy, opencode), per-intention overrides, and live runner availability.",
				mimeType: "application/json",
			},
			async (uri, vars) => {
				assertMcpResourceAccess(role, uri.href);
				const projectId = parseProjectResourceId(vars.id);
				assertProjectScope(principal, projectId);
				const [config, runners] = await Promise.all([
					env.PROJECT_DO.getByName(projectId).getAcpConfig(),
					env.FLEET_COORDINATOR.getByName("global").listRunners(),
				]);
				const fleetAvailability = Object.fromEntries(
					ACP_HARNESSES.map((h) => {
						const cap = acpHarnessCapability(h);
						const matching = runners.filter((r) => r.capabilities.includes(cap));
						return [
							h,
							{
								capability: cap,
								onlineRunners: matching
									.filter((r) => r.status !== "offline")
									.map((r) => ({ id: r.id, name: r.name, os: r.os, status: r.status })),
								allRunners: matching.map((r) => ({
									id: r.id,
									name: r.name,
									os: r.os,
									status: r.status,
								})),
							},
						];
					}),
				);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify({ projectId, config, fleetAvailability }),
						},
					],
				};
			},
		);
	}

	if (isMcpResourceAllowed(role, "rusuban://projects/{id}/features/{featId}")) {
		server.registerResource(
			"feature-detail",
			new ResourceTemplate("rusuban://projects/{id}/features/{featId}", { list: undefined }),
			{
				title: "Feature Detail & Gate Evaluation",
				description: "SDLC feature phase, tier, and deterministic gate checks.",
				mimeType: "application/json",
			},
			async (uri, vars) => {
				assertMcpResourceAccess(role, uri.href);
				const projectId = parseProjectResourceId(vars.id);
				assertProjectScope(principal, projectId);
				const featId = parseSingleVar(vars.featId);
				const gate = await env.PROJECT_DO.getByName(projectId).checkFeatureGate(featId);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify(gate),
						},
					],
				};
			},
		);
	}

	if (isMcpResourceAllowed(role, "rusuban://projects/{id}/releases/{tag}/gate")) {
		server.registerResource(
			"release-gate",
			new ResourceTemplate("rusuban://projects/{id}/releases/{tag}/gate", { list: undefined }),
			{
				title: "RC Gate Evaluation Matrix",
				description: "Deterministic RC campaign verdict and multi-OS scenario matrix.",
				mimeType: "application/json",
			},
			async (uri, vars) => {
				assertMcpResourceAccess(role, uri.href);
				const projectId = parseProjectResourceId(vars.id);
				assertProjectScope(principal, projectId);
				const tag = parseSingleVar(vars.tag);
				const campaign = await env.PROJECT_DO.getByName(projectId).getRcCampaign(tag);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify(campaign ?? { error: `RC campaign ${tag} not found` }),
						},
					],
				};
			},
		);
	}

	if (isMcpResourceAllowed(role, "rusuban://evidence/{bundleId}")) {
		server.registerResource(
			"evidence-bundle",
			new ResourceTemplate("rusuban://evidence/{bundleId}", { list: undefined }),
			{
				title: "Evidence Bundle",
				description: "CTRF-compatible QA evidence bundle (redacted for dev role on holdouts).",
				mimeType: "application/json",
			},
			async (uri, vars) => {
				assertMcpResourceAccess(role, uri.href);
				const bundleId = parseSingleVar(vars.bundleId);
				const projectId =
					new URL(uri.href).searchParams.get("projectId") ?? principal.projectId ?? "default";
				assertProjectScope(principal, projectId);
				const bundle = await env.PROJECT_DO.getByName(projectId).getEvidenceBundle(bundleId, role);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify(bundle ?? { error: `Bundle ${bundleId} not found` }),
						},
					],
				};
			},
		);
	}

	if (isMcpResourceAllowed(role, "rusuban://fleet/runners")) {
		server.registerResource(
			"fleet-runners",
			"rusuban://fleet/runners",
			{
				title: "Runner Fleet Inventory",
				description: "Connected OS runners, trust modes, capabilities, and active leases.",
				mimeType: "application/json",
			},
			async (uri) => {
				assertMcpResourceAccess(role, uri.href);
				const runners = await env.FLEET_COORDINATOR.getByName("global").listRunners();
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify({ runners }),
						},
					],
				};
			},
		);
	}

	if (isMcpResourceAllowed(role, "rusuban://projects/{id}/holdouts")) {
		server.registerResource(
			"project-holdouts",
			new ResourceTemplate("rusuban://projects/{id}/holdouts", { list: undefined }),
			{
				title: "Holdout Scenarios",
				description: "Holdout QA scenarios (never accessible to dev or discovery roles).",
				mimeType: "application/json",
			},
			async (uri, vars) => {
				assertMcpResourceAccess(role, uri.href);
				const projectId = parseProjectResourceId(vars.id);
				assertProjectScope(principal, projectId);
				const scenarios = await env.PROJECT_DO.getByName(projectId).listHoldoutScenarios(
					true,
					role,
				);
				return {
					contents: [
						{
							uri: uri.href,
							mimeType: "application/json",
							text: JSON.stringify({ scenarios }),
						},
					],
				};
			},
		);
	}

	// ── Pillar 1: Projects, Workflow & Decisions ──────────────────────────────────────────────

	registerScopedTool(
		"project_list",
		"List all projects registered on Rusuban Cloud.",
		z.object({}),
		async () => {
			const projects = await listRegisteredProjects(env);
			const scoped = principal.projectId
				? projects.filter((p) => p.id === principal.projectId)
				: projects;
			return jsonContent({ projects: scoped });
		},
	);

	registerScopedTool(
		"project_register",
		"Register or update a project (id, display name, GitHub owner/repo, default branch, workflowMode) on Rusuban Cloud.",
		z.object({
			id: z.string().min(1),
			name: z.string().min(1),
			repo: z.string().default(""),
			defaultBranch: z.string().default("main"),
			workflowMode: z.enum(["release-train", "continuous"]).default("release-train"),
		}),
		async ({ id, name, repo, defaultBranch, workflowMode }) => {
			assertProjectScope(principal, id);
			const project = await registerProject(env, { id, name, repo, defaultBranch, workflowMode });
			return jsonContent({ ok: true, project });
		},
	);

	registerScopedTool(
		"project_sync_source",
		"Sync open PRs, issues, .rusuban/rules/*.md and .rusuban/locks.json from the connected SCM/IntentSource plugin (GitHub).",
		z.object({
			projectId: z.string().min(1),
		}),
		async ({ projectId }) => {
			assertProjectScope(principal, projectId);
			const result = await syncProjectWithGitHub(env, projectId);
			return jsonContent(result);
		},
	);

	registerScopedTool(
		"maintainer_todo",
		"Get the project's default-branch .rusuban/ rules, locks.json, and all open PRs/issues waiting for agentic pre-triage (unjudged, new-commit, ci-approval, lock-blocked, conflict, revisit-due).",
		z.object({
			projectId: z.string().min(1),
		}),
		async ({ projectId }) => {
			assertProjectScope(principal, projectId);
			const state = await env.PROJECT_DO.getByName(projectId).getMaintainerState();
			return jsonContent({
				workflowMode: state.workflowMode,
				mergeSwitch: state.mergeSwitch,
				syncedAt: state.syncedAt,
				stats: state.stats,
				rules: state.rules,
				todo: state.todo,
			});
		},
	);

	registerScopedTool(
		"item_judge",
		"Record an agent's structured pre-triage judgment for an external PR or issue (bug vs feature, pr.auto, links, revisitAt, or pending decision card). Agents never merge or approve cards (FR-091).",
		z.object({
			projectId: z.string().min(1),
			externalKey: z.string().min(1),
			judgment: z.record(z.string(), z.unknown()),
		}),
		async ({ projectId, externalKey, judgment }) => {
			assertProjectScope(principal, projectId);
			const parsed = ItemJudgmentSchema.safeParse(judgment);
			if (!parsed.success) {
				return errorContent(`Invalid judgment payload: ${parsed.error.message}`);
			}
			const saved = await env.PROJECT_DO.getByName(projectId).recordItemJudgment({
				externalKey,
				judgment: parsed.data,
				judgedBy: principal.actor,
			});
			return jsonContent({
				ok: true,
				...saved,
				note: FR091_SAFE_CARD_NOTE,
			});
		},
	);

	registerScopedTool(
		"github_approve_fork_ci",
		"Approve awaiting GitHub Actions workflow runs for a contributor fork PR after auditing its diff.",
		z.object({
			projectId: z.string().min(1),
			runIds: z.array(z.number().int().positive()).min(1),
			reason: z.string().min(1),
		}),
		async ({ projectId, runIds, reason }) => {
			assertProjectScope(principal, projectId);
			const meta = await env.PROJECT_DO.getByName(projectId).getProjectMeta();
			if (!meta?.repo) {
				return errorContent(`Project "${projectId}" has no configured GitHub repo`);
			}
			const plugin = createGitHubPluginFromEnv(env);
			const result = await plugin.approveForkWorkflowRuns(meta.repo, runIds);
			return jsonContent({ ok: result.errors.length === 0, repo: meta.repo, reason, ...result });
		},
	);

	registerScopedTool(
		"github_post_comment",
		"Post a factual English comment on a GitHub issue or pull request according to the repo's .rusuban/rules/.",
		z.object({
			projectId: z.string().min(1),
			number: z.number().int().positive(),
			body: z.string().min(1),
		}),
		async ({ projectId, number, body }) => {
			assertProjectScope(principal, projectId);
			const meta = await env.PROJECT_DO.getByName(projectId).getProjectMeta();
			if (!meta?.repo) {
				return errorContent(`Project "${projectId}" has no configured GitHub repo`);
			}
			const plugin = createGitHubPluginFromEnv(env);
			const res = await plugin.postComment(meta.repo, number, body);
			return jsonContent({ ok: true, repo: meta.repo, number, url: res.url });
		},
	);

	registerScopedTool(
		"feature_create",
		"Create or update an intention (feature) in a project's SDLC workflow pipeline (Tier 0/1/2).",
		z.object({
			projectId: z.string().min(1),
			ref: z.string().min(1),
			title: z.string().min(1),
			tier: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(1),
			phase: z
				.enum([
					"discovery",
					"mockup",
					"spec",
					"dev",
					"ci",
					"qa_critical",
					"merged",
					"rc",
					"delivered",
				])
				.default("discovery"),
			branch: z.string().default(""),
			summary: z.string().default(""),
			rcTag: z.string().optional(),
		}),
		async ({ projectId, ref, title, tier, phase, branch, summary, rcTag }) => {
			assertProjectScope(principal, projectId);
			const feature = await createProjectFeature(env, {
				projectId,
				ref,
				title,
				tier,
				phase,
				ownerAgent: principal.actor,
				branch,
				summary,
				rcTag,
			});
			return jsonContent({ ok: true, feature });
		},
	);

	registerScopedTool(
		"feature_status",
		"Get SDLC feature status, phase, tier, and deterministic gate checks.",
		z.object({
			projectId: z.string().min(1).default("default"),
			featureId: z.string().min(1).optional(),
		}),
		async ({ projectId, featureId }) => {
			assertProjectScope(principal, projectId);
			const stub = env.PROJECT_DO.getByName(projectId);
			if (featureId) {
				const feature = await stub.getFeature(featureId);
				return jsonContent(feature ?? { error: `Feature ${featureId} not found` });
			}
			return jsonContent({ features: await stub.listFeatures() });
		},
	);

	registerScopedTool(
		"feature_check_gate",
		"Evaluate deterministic gate requirements for a feature's next SDLC phase.",
		z.object({
			projectId: z.string().min(1),
			featureId: z.string().min(1),
		}),
		async ({ projectId, featureId }) => {
			assertProjectScope(principal, projectId);
			const result = await env.PROJECT_DO.getByName(projectId).checkFeatureGate(featureId);
			return jsonContent(result);
		},
	);

	registerScopedTool(
		"feature_advance_phase",
		"Advance a feature to its next SDLC phase when all deterministic gates pass.",
		z.object({
			projectId: z.string().min(1),
			featureId: z.string().min(1),
			targetPhase: z
				.enum([
					"discovery",
					"mockup",
					"spec",
					"dev",
					"ci",
					"qa_critical",
					"merged",
					"rc",
					"delivered",
				])
				.optional(),
		}),
		async ({ projectId, featureId, targetPhase }) => {
			assertProjectScope(principal, projectId);
			const result = await env.PROJECT_DO.getByName(projectId).advanceFeaturePhase(
				featureId,
				targetPhase,
			);
			return jsonContent(result);
		},
	);

	registerScopedTool(
		"decision_create_card",
		"Create a pending human decision card (brief, mockup, spec, rule, or waiver). Agents can never approve cards (FR-091).",
		z.object({
			projectId: z.string().min(1),
			kind: z.enum(["brief", "mockup", "waiver", "rule", "spec"]),
			featureRef: z.string().min(1),
			title: z.string().min(1),
			context: z.string().min(1),
			options: z
				.array(
					z.object({
						id: z.string().min(1),
						label: z.string().min(1),
						effect: z.string().min(1),
						recommended: z.boolean().optional(),
					}),
				)
				.min(1),
			previewMeta: z.string().optional(),
		}),
		async ({ projectId, kind, featureRef, title, context, options, previewMeta }) => {
			assertProjectScope(principal, projectId);
			const card = await env.PROJECT_DO.getByName(projectId).createDecisionCard({
				kind,
				featureRef,
				title,
				context,
				authorAgent: principal.actor,
				options,
				previewMeta,
			});
			return jsonContent({
				state: "pending",
				card,
				note: FR091_SAFE_CARD_NOTE,
			});
		},
	);

	registerScopedTool(
		"decision_list",
		"List decision cards for a project (optionally filtered by status).",
		z.object({
			projectId: z.string().min(1),
			status: z.enum(["pending", "approved", "rejected"]).optional(),
		}),
		async ({ projectId, status }) => {
			assertProjectScope(principal, projectId);
			const cards = await env.PROJECT_DO.getByName(projectId).listCards(status);
			return jsonContent({ cards });
		},
	);

	// ── Pillar 2: Fleet & Runners ─────────────────────────────────────────────────────────────

	registerScopedTool(
		"fleet_find_runner",
		"Find online runners filtered by OS, trust mode, capability, or status.",
		z.object({
			os: z.enum(["macos", "windows", "linux"]).optional(),
			trust: z.enum(["dedicated-qa", "ephemeral-vm", "personal"]).optional(),
			capability: z.string().optional(),
			status: z.enum(["online", "offline", "busy"]).optional(),
		}),
		async (filter) => {
			const runners = await env.FLEET_COORDINATOR.getByName("global").listRunners(filter);
			return jsonContent({ runners });
		},
	);

	registerScopedTool(
		"runner_lease",
		"Atomically acquire an exclusive lease on a runner (or enqueue in FIFO queue if busy).",
		z.object({
			runnerId: z.string().optional(),
			os: z.enum(["macos", "windows", "linux"]).optional(),
			trust: z.enum(["dedicated-qa", "ephemeral-vm", "personal"]).optional(),
			capabilities: z.array(z.string()).optional(),
			jobId: z.string().min(1),
			featureRef: z.string().min(1),
			projectId: z.string().min(1).optional(),
			ttlMs: z.number().int().min(10_000).max(3_600_000).optional(),
			enqueue: z.boolean().optional(),
		}),
		async (args) => {
			if (args.projectId) {
				assertProjectScope(principal, args.projectId);
			}
			const result = await env.FLEET_COORDINATOR.getByName("global").acquireLease({
				...args,
				projectId: args.projectId ?? principal.projectId,
				holder: principal.actor,
			});
			return jsonContent(result);
		},
	);

	registerScopedTool(
		"runner_release",
		"Release an active runner lease and promote the next compatible queued job.",
		z.object({
			leaseId: z.string().optional(),
			runnerId: z.string().optional(),
		}),
		async ({ leaseId, runnerId }) => {
			const result = await env.FLEET_COORDINATOR.getByName("global").releaseLease({
				leaseId,
				runnerId,
				holder: principal.actor,
			});
			return jsonContent(result);
		},
	);

	// ── Pillar 3: Dev Probe, Desktop QA, ACP, Quality Control ────────────────────────────────

	registerScopedTool(
		"dev_probe_run",
		"Dispatch a fast developer probe job to a leased runner.",
		z.object({
			projectId: z.string().min(1),
			runnerId: z.string().min(1),
			leaseId: z.string().min(1),
			featureRef: z.string().min(1),
			command: z.string().min(1),
		}),
		async ({ projectId, runnerId, leaseId, featureRef, command }) => {
			assertProjectScope(principal, projectId);
			const runId = `run_probe_${crypto.randomUUID().slice(0, 8)}`;
			await env.RUN_DO.getByName(runId).initRun({
				id: runId,
				projectId,
				featureRef,
				runnerId,
				engine: "dev-probe",
				title: `Dev probe: ${command}`,
				status: "running",
			});
			const rpc = await env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
				runnerId,
				method: "job.dispatch",
				paramsJson: JSON.stringify({
					jobId: `job_${runId}`,
					runId,
					leaseId,
					projectId,
					kind: "dev-probe",
					payload: { command },
				}),
			});
			return jsonContent({ runId, rpc });
		},
	);

	registerScopedTool(
		"desktop_qa_call",
		"Invoke a desktop.rpc action on a leased runner (e.g. screenshot, click, drag, parity_capture).",
		z.object({
			runnerId: z.string().min(1),
			leaseId: z.string().min(1),
			runId: z.string().min(1),
			action: z.enum([
				"doctor",
				"launch_app",
				"list_windows",
				"activate_window",
				"screenshot",
				"click",
				"drag",
				"drag_trajectory",
				"scrub",
				"scroll",
				"press_key",
				"type_text",
				"record_start",
				"record_stop",
				"parity_capture",
			]),
			args: z.record(z.string(), z.unknown()).default({}),
		}),
		async ({ runnerId, leaseId, runId, action, args }) => {
			const rpc = await env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
				runnerId,
				method: "desktop.rpc",
				paramsJson: JSON.stringify({ leaseId, runId, action, args }),
			});
			return jsonContent(rpc);
		},
	);

	const acpHarnessInputSchema = z.enum(["codex", "claude", "antigravity", "agy", "opencode"]);

	const buildFleetAcpAvailability = (
		runners: Array<{
			id: string;
			name: string;
			os: string;
			status: string;
			capabilities: string[];
		}>,
	) =>
		Object.fromEntries(
			ACP_HARNESSES.map((h) => {
				const cap = acpHarnessCapability(h);
				const matching = runners.filter((r) => r.capabilities.includes(cap));
				return [
					h,
					{
						capability: cap,
						onlineCount: matching.filter((r) => r.status !== "offline").length,
						onlineRunners: matching
							.filter((r) => r.status !== "offline")
							.map((r) => ({ id: r.id, name: r.name, os: r.os, status: r.status })),
						allRunners: matching.map((r) => ({
							id: r.id,
							name: r.name,
							os: r.os,
							status: r.status,
						})),
					},
				];
			}),
		);

	registerScopedTool(
		"acp_config_get",
		"Get project ACP provider configuration (codex / claude / antigravity (agy) / opencode), per-intention overrides, live runner availability, and effective harness resolution.",
		z.object({
			projectId: z.string().min(1),
			featureRef: z.string().min(1).optional(),
			role: z.enum(["discovery", "dev", "qa-critic", "release"]).default("dev"),
			runnerId: z.string().min(1).optional(),
		}),
		async ({ projectId, featureRef, role: targetRole, runnerId }) => {
			assertProjectScope(principal, projectId);
			const [config, runners] = await Promise.all([
				env.PROJECT_DO.getByName(projectId).getAcpConfig(),
				env.FLEET_COORDINATOR.getByName("global").listRunners(),
			]);
			const runner = runnerId ? runners.find((r) => r.id === runnerId) : undefined;
			const resolved = resolveEffectiveAcpSelection({
				config,
				featureRef,
				role: targetRole,
				runnerCapabilities: runner?.capabilities,
			});
			return jsonContent({
				projectId,
				config,
				resolved,
				fleetAvailability: buildFleetAcpAvailability(runners),
			});
		},
	);

	registerScopedTool(
		"acp_config_set",
		"Configure ACP provider defaults for a project (owner) or switch harness/model on the fly for a specific intention (featureRef). Supports codex, claude, antigravity (alias: agy), and opencode.",
		z.object({
			projectId: z.string().min(1),
			featureRef: z
				.string()
				.min(1)
				.optional()
				.describe("If set, applies an on-the-fly override for this specific intention/PR/issue."),
			harness: acpHarnessInputSchema
				.nullable()
				.optional()
				.describe("Harness override for featureRef (pass null to inherit project default)."),
			model: z
				.string()
				.nullable()
				.optional()
				.describe("Optional model override for featureRef (pass null to inherit)."),
			clear: z
				.boolean()
				.optional()
				.describe("When featureRef is set, clears its override so it inherits project defaults."),
			defaultHarness: acpHarnessInputSchema
				.optional()
				.describe("Project-wide default ACP harness (owner only)."),
			defaultModel: z
				.string()
				.nullable()
				.optional()
				.describe("Project-wide default model (owner only; pass null to clear)."),
			roleHarnesses: z
				.object({
					discovery: acpHarnessInputSchema.nullable().optional(),
					dev: acpHarnessInputSchema.nullable().optional(),
					"qa-critic": acpHarnessInputSchema.nullable().optional(),
					release: acpHarnessInputSchema.nullable().optional(),
				})
				.optional()
				.describe("Optional per-role default harness overrides (owner only)."),
			roleModels: z
				.object({
					discovery: z.string().nullable().optional(),
					dev: z.string().nullable().optional(),
					"qa-critic": z.string().nullable().optional(),
					release: z.string().nullable().optional(),
				})
				.optional()
				.describe("Optional per-role model overrides (owner only)."),
			fallbackOrder: z
				.array(acpHarnessInputSchema)
				.min(1)
				.optional()
				.describe("Fallback priority order when an implicit harness is unavailable on a runner."),
		}),
		async ({
			projectId,
			featureRef,
			harness,
			model,
			clear,
			defaultHarness,
			defaultModel,
			roleHarnesses,
			roleModels,
			fallbackOrder,
		}) => {
			assertProjectScope(principal, projectId);
			const wantsProjectDefaults =
				defaultHarness !== undefined ||
				defaultModel !== undefined ||
				roleHarnesses !== undefined ||
				roleModels !== undefined ||
				fallbackOrder !== undefined;
			if (wantsProjectDefaults && principal.role !== "owner") {
				throw new McpAccessDeniedError(
					`Role "${principal.role}" cannot modify project-wide ACP defaults (owner required). Pass featureRef to set a per-intention override.`,
				);
			}
			const stub = env.PROJECT_DO.getByName(projectId);
			let config = await stub.getAcpConfig();
			if (wantsProjectDefaults) {
				config = await stub.setAcpConfig({
					defaultHarness,
					defaultModel,
					roleHarnesses,
					roleModels,
					fallbackOrder,
				});
			}
			if (featureRef) {
				config = await stub.setFeatureAcpOverride(featureRef, {
					harness,
					model,
					clear,
					updatedBy: principal.actor,
				});
			}
			await recordAuditLog(env, {
				projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: featureRef ? "acp.feature_override" : "acp.config_update",
				targetType: featureRef ? "feature" : "project",
				targetId: featureRef ?? projectId,
				payload: {
					defaultHarness: config.defaultHarness,
					featureRef,
					harness: harness ?? null,
					model: model ?? null,
					clear: Boolean(clear),
				},
			});
			const runners = await env.FLEET_COORDINATOR.getByName("global").listRunners();
			const resolved = resolveEffectiveAcpSelection({ config, featureRef, role: "dev" });
			return jsonContent({
				ok: true,
				projectId,
				config,
				resolved,
				fleetAvailability: buildFleetAcpAvailability(runners),
			});
		},
	);

	registerScopedTool(
		"acp_run_start",
		"Start an ACP turn with a matching project and feature lease. Omit harness/model to inherit ACP configuration. Dispatch returns immediately. Follow runId with run_wait or run_status, including if rpc.uncertain. PASS reports a normal turn, not QA.",
		z.object({
			projectId: z.string().min(1),
			runnerId: z.string().min(1),
			leaseId: z.string().min(1),
			featureRef: z.string().min(1),
			harness: acpHarnessInputSchema.optional(),
			role: z.enum(["discovery", "dev", "qa-critic", "release"]).default("dev"),
			repoUrl: z.string().min(1),
			branch: z.string().min(1),
			prompt: z.string().min(1),
			worktreeRef: z.string().min(1).optional(),
			model: z.string().min(1).optional(),
		}),
		async ({
			projectId,
			runnerId,
			leaseId,
			featureRef,
			harness: explicitHarness,
			role: acpRole,
			repoUrl,
			branch,
			prompt,
			worktreeRef,
			model: explicitModel,
		}) => {
			assertProjectScope(principal, projectId);
			if (principal.role !== "owner" && acpRole !== principal.role) {
				throw new McpAccessDeniedError(
					`Role "${principal.role}" cannot start an ACP session with elevated role "${acpRole}".`,
				);
			}
			if (!env.MCP_AUTH_SECRET) {
				throw new Error("MCP_AUTH_SECRET is required to mint scoped ACP session tokens");
			}
			const [acpConfig, allRunners] = await Promise.all([
				env.PROJECT_DO.getByName(projectId).getAcpConfig(),
				env.FLEET_COORDINATOR.getByName("global").listRunners(),
			]);
			const targetRunner = allRunners.find((r) => r.id === runnerId);
			const lease = targetRunner?.lease;
			if (
				!lease ||
				lease.id !== leaseId ||
				lease.holder !== principal.actor ||
				lease.projectId !== projectId ||
				lease.featureRef !== featureRef ||
				Date.parse(lease.expiresAt) <= Date.now()
			) {
				throw new McpAccessDeniedError("Matching active ACP lease required");
			}
			const selection = resolveEffectiveAcpSelection({
				config: acpConfig,
				featureRef,
				role: acpRole,
				explicitHarness,
				explicitModel,
				runnerCapabilities:
					targetRunner && targetRunner.capabilities.length > 0
						? targetRunner.capabilities
						: undefined,
			});
			if (selection.runnerSupportsHarness === false && targetRunner) {
				const capableRunners = allRunners
					.filter(
						(r) => r.status !== "offline" && r.capabilities.includes(selection.requiredCapability),
					)
					.map((r) => `${r.name} (${r.id})`);
				const runnerAcpCaps = targetRunner.capabilities.filter((c) => c.startsWith("acp-"));
				throw new Error(
					`Runner "${targetRunner.name}" (${runnerId}) does not advertise "${selection.requiredCapability}" (available on runner: ${runnerAcpCaps.join(", ") || "none"}). Online runners supporting "${selection.harness}": ${capableRunners.join(", ") || "none"}.`,
				);
			}
			const normalizedExplicit = explicitHarness ? normalizeAcpHarness(explicitHarness) : null;
			const harness = normalizedExplicit ?? selection.harness;
			const resolvedModel = selection.model;

			const runId = `run_acp_${crypto.randomUUID()}`;
			const mcpToken = await signMcpToken(env.MCP_AUTH_SECRET, {
				sub: `acp:${runId}`,
				role: acpRole,
				projectId,
				exp: Math.floor(Date.now() / 1000) + 3600,
			});
			const mcpUrl = `https://${env.RUSUBAN_DOMAIN || "localhost"}/mcp`;
			await env.RUN_DO.getByName(runId).initRun({
				id: runId,
				projectId,
				featureRef,
				runnerId,
				engine: "acp",
				title: `ACP (${harness}${resolvedModel ? ` · ${resolvedModel}` : ""}): ${featureRef}`,
				status: "running",
			});
			const rpc = await dispatchAcpTurn(
				() =>
					env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
						runnerId,
						method: "acp.start",
						acpLease: { holder: principal.actor, projectId, featureRef },
						paramsJson: JSON.stringify({
							runId,
							projectId,
							leaseId,
							harness,
							role: acpRole,
							mcpUrl,
							mcpToken,
							repoUrl,
							branch,
							prompt,
							...(worktreeRef ? { worktreeRef } : {}),
							...(resolvedModel ? { model: resolvedModel } : {}),
						}),
					}),
				() =>
					env.RUN_DO.getByName(runId).settleAcp({
						runId,
						runnerId,
						projectId,
						outcome: "dispatch_failed",
					}),
			);
			return jsonContent({
				runId,
				wsPath: `/ws/runs/${runId}`,
				harness,
				...(resolvedModel ? { model: resolvedModel } : {}),
				harnessSource: selection.harnessSource,
				fallbackUsed: selection.fallbackUsed,
				rpc,
			});
		},
	);

	registerScopedTool(
		"qa_run_refract",
		"Dispatch a Refract v2 visual & sequence parity run on a leased QA runner.",
		z.object({
			projectId: z.string().min(1),
			runnerId: z.string().min(1),
			leaseId: z.string().min(1),
			featureRef: z.string().min(1),
			releaseTag: z.string().optional(),
			sequences: z.boolean().default(true),
		}),
		async ({ projectId, runnerId, leaseId, featureRef, releaseTag, sequences }) => {
			assertProjectScope(principal, projectId);
			const runId = `run_refract_${crypto.randomUUID().slice(0, 8)}`;
			await env.RUN_DO.getByName(runId).initRun({
				id: runId,
				projectId,
				featureRef,
				runnerId,
				engine: "refract",
				title: `Refract parity (${releaseTag ?? featureRef})`,
				status: "running",
			});
			const rpc = await env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
				runnerId,
				method: "job.dispatch",
				paramsJson: JSON.stringify({
					jobId: `job_${runId}`,
					runId,
					leaseId,
					projectId,
					kind: "refract",
					payload: { featureRef, releaseTag, sequences },
				}),
			});
			return jsonContent({ runId, rpc });
		},
	);

	registerScopedTool(
		"qa_run_e2e_critical",
		"Execute critical outer-loop E2E computer-use QA against holdout scenarios.",
		z.object({
			projectId: z.string().min(1),
			runnerId: z.string().min(1),
			leaseId: z.string().min(1),
			featureRef: z.string().min(1),
			scenarioIds: z.array(z.string().min(1)).optional(),
			releaseTag: z.string().optional(),
		}),
		async ({ projectId, runnerId, leaseId, featureRef, scenarioIds, releaseTag }) => {
			assertProjectScope(principal, projectId);
			const runId = `run_e2e_${crypto.randomUUID().slice(0, 8)}`;
			await env.RUN_DO.getByName(runId).initRun({
				id: runId,
				projectId,
				featureRef,
				runnerId,
				engine: "e2e-computer-use",
				title: `Critical E2E QA (${releaseTag ?? featureRef})`,
				status: "running",
			});
			const rpc = await env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
				runnerId,
				method: "job.dispatch",
				paramsJson: JSON.stringify({
					jobId: `job_${runId}`,
					runId,
					leaseId,
					projectId,
					kind: "e2e-computer-use",
					payload: { featureRef, scenarioIds, releaseTag },
				}),
			});
			return jsonContent({ runId, rpc });
		},
	);

	registerScopedTool(
		"evidence_create_upload_urls",
		"Mint signed streaming upload URLs (PUT /api/v1/evidence/upload/:token) for R2 media artifacts.",
		z.object({
			projectId: z.string().min(1),
			bundleId: z.string().min(1),
			files: z
				.array(
					z.object({
						filename: z.string().min(1),
						contentType: z.string().min(1),
						maxBytes: z
							.number()
							.int()
							.positive()
							.max(500 * 1024 * 1024)
							.default(100 * 1024 * 1024),
					}),
				)
				.min(1),
		}),
		async ({ projectId, bundleId, files }) => {
			assertProjectScope(principal, projectId);
			const secret = resolveUploadSigningSecret(env);
			if (!secret) {
				throw new Error("Upload signing secret is not configured");
			}
			const exp = Math.floor(Date.now() / 1000) + 900;
			const uploads = await Promise.all(
				files.map(async (f) => {
					const safeName = sanitizeArtifactFilename(f.filename);
					if (!safeName) {
						throw new Error(`Invalid artifact filename: ${f.filename}`);
					}
					const r2Key = `evidence/${projectId}/${bundleId}/${safeName}`;
					const token = await signUploadToken(secret, {
						key: r2Key,
						contentType: f.contentType,
						projectId,
						bundleId,
						maxBytes: f.maxBytes,
						exp,
					});
					return {
						filename: f.filename,
						r2Key,
						uploadUrl: `/api/v1/evidence/upload/${token}`,
						mediaUrl: `/api/v1/evidence/media/${r2Key}`,
						expiresAt: new Date(exp * 1000).toISOString(),
					};
				}),
			);
			return jsonContent({ bundleId, uploads });
		},
	);

	registerScopedTool(
		"evidence_submit",
		"Submit an evidence bundle metadata record to ProjectDO.",
		z.object({
			id: z.string().min(1),
			projectId: z.string().min(1),
			scenarioId: z.string().min(1),
			title: z.string().min(1),
			featureRef: z.string().default(""),
			releaseTag: z.string().default(""),
			platform: z.enum(["macos", "windows", "linux"]),
			runnerName: z.string().default(""),
			engine: z.enum(["refract", "e2e-computer-use", "dev-probe", "ci"]),
			binarySha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
			expectedSha256: z.string().default(""),
			passed: z.boolean().default(true),
			durationSec: z.number().nonnegative().default(0),
			artifacts: z
				.array(
					z.object({
						kind: z.enum(["screenshot", "video", "contact-sheet", "metrics", "log"]),
						label: z.string().optional(),
						r2Key: z.string().min(1),
						mediaUrl: z.string().min(1),
						timestampSec: z.number().optional(),
						contentType: z.string().optional(),
						sizeBytes: z.number().optional(),
					}),
				)
				.default([]),
			mechanicalChecks: z.record(z.string(), z.unknown()).default({}),
			criticalReview: z
				.object({
					satisfactionScore: z.number().min(0).max(100),
					defects: z.array(
						z.object({
							id: z.string().min(1),
							timestampSec: z.number().nonnegative(),
							timestampLabel: z.string().min(1),
							severity: z.enum(["critical", "major", "minor"]),
							summary: z.string().min(1),
						}),
					),
				})
				.optional(),
		}),
		async (args) => {
			assertProjectScope(principal, args.projectId);
			const bundle = await env.PROJECT_DO.getByName(args.projectId).submitEvidenceBundle(args);
			return jsonContent({ bundle });
		},
	);

	registerScopedTool(
		"evidence_inspect",
		"Inspect an evidence bundle (holdout internals automatically redacted for dev role).",
		z.object({
			projectId: z.string().min(1),
			bundleId: z.string().min(1),
		}),
		async ({ projectId, bundleId }) => {
			assertProjectScope(principal, projectId);
			const bundle = await env.PROJECT_DO.getByName(projectId).getEvidenceBundle(bundleId, role);
			return jsonContent(bundle ?? { error: `Bundle ${bundleId} not found` });
		},
	);

	// ── Pillar 4: RC & Promotion ──────────────────────────────────────────────────────────────

	registerScopedTool(
		"rc_cut",
		"Cut / initialize a new Release Candidate (RC) campaign and optionally dispatch GitHub prerelease.yml.",
		z.object({
			projectId: z.string().min(1),
			tag: z.string().min(1),
			commitSha: z.string().optional(),
			prevTag: z.string().optional(),
			changedFiles: z.array(z.string()).default([]),
			bump: z.enum(["patch", "minor", "major"]).optional(),
			dispatchWorkflow: z.boolean().default(true),
		}),
		async (args) => {
			assertProjectScope(principal, args.projectId);
			const result = await cutProjectRc(env, args);
			return jsonContent(result);
		},
	);

	registerScopedTool(
		"rc_start_campaign",
		"Start or refresh a release candidate (RC) campaign with expected binary SHA-256 digests.",
		z.object({
			projectId: z.string().min(1),
			tag: z.string().min(1),
			commitSha: z.string().min(1),
			expectedSha256: z.object({
				macos: z.string().optional(),
				windows: z.string().optional(),
				linux: z.string().optional(),
			}),
			changedFiles: z.array(z.string()).default([]),
			prevTag: z.string().optional(),
			githubIssueNumber: z.number().int().optional(),
			githubIssueUrl: z.string().optional(),
		}),
		async (args) => {
			assertProjectScope(principal, args.projectId);
			const campaign = await env.PROJECT_DO.getByName(args.projectId).startRcCampaign({
				...args,
				expectedSha256: args.expectedSha256 as Partial<Record<RunnerOs, string>>,
			});
			return jsonContent({ campaign });
		},
	);

	registerScopedTool(
		"rc_evaluate_gate",
		"Run deterministic RC gate evaluation (P0 100%, SHA-256 verification, Smart Carry-Over, waivers).",
		z.object({
			projectId: z.string().min(1),
			tag: z.string().min(1),
		}),
		async ({ projectId, tag }) => {
			assertProjectScope(principal, projectId);
			const campaign = await env.PROJECT_DO.getByName(projectId).evaluateRcCampaign(tag);
			return jsonContent(campaign ?? { error: `RC campaign ${tag} not found` });
		},
	);

	registerScopedTool(
		"rc_request_waiver",
		"Request a human waiver for a non-blocker scenario by opening a pending decision card (FR-091: never grants the waiver).",
		z.object({
			projectId: z.string().min(1),
			releaseTag: z.string().min(1),
			scenarioId: z.string().min(1),
			platform: z.enum(["macos", "windows", "linux"]),
			reason: z.string().min(1),
		}),
		async ({ projectId, releaseTag, scenarioId, platform, reason }) => {
			assertProjectScope(principal, projectId);
			const card = await env.PROJECT_DO.getByName(projectId).createDecisionCard({
				kind: "waiver",
				featureRef: releaseTag,
				title: `Waiver request: ${scenarioId} (${platform}) on ${releaseTag}`,
				context: reason,
				authorAgent: principal.actor,
				options: [
					{
						id: "grant-waiver",
						label: "Grant waiver",
						effect: `Grant waiver for ${scenarioId} on ${platform} in ${releaseTag}`,
					},
					{
						id: "deny-waiver",
						label: "Deny & re-test",
						effect: "Keep scenario blocking until fixed",
						recommended: true,
					},
				],
				previewMeta: `release=${releaseTag};scenario=${scenarioId};platform=${platform}`,
			});
			return jsonContent({
				state: "pending",
				waiverGranted: false,
				card,
				note: FR091_SAFE_CARD_NOTE,
			});
		},
	);

	// ── Reactive Run Wait, Status, Cancel & Notifications ────────────────────────────────────

	registerScopedTool(
		"run_wait",
		"Wait reactively (zero polling) until one of the specified runs emits a new event or reaches a terminal status (PASS/WARN/FAIL/STALLED/cancelled), or until timeoutSec expires.",
		z.object({
			runIds: z.array(z.string().min(1)).min(1).max(10),
			sinceSeq: z.record(z.string(), z.number().int().nonnegative()).optional(),
			timeoutSec: z.number().min(1).max(25).default(20),
		}),
		async ({ runIds, sinceSeq, timeoutSec }) => {
			const uniqueRunIds = Array.from(new Set(runIds));
			const timeoutMs = Math.max(500, Math.min(25_000, Math.round(timeoutSec * 1000)));

			// Enforce project token scoping upfront before waiting on any RunDO
			if (principal.projectId) {
				const initialSummaries = await Promise.all(
					uniqueRunIds.map((id) => env.RUN_DO.getByName(id).getSummary()),
				);
				for (const summary of initialSummaries) {
					if (summary) {
						assertProjectScope(principal, summary.projectId);
					}
				}
			}

			const waiterId = `w_${crypto.randomUUID().slice(0, 12)}`;
			const waitPromises = uniqueRunIds.map(async (runId) => {
				const afterSeq = sinceSeq?.[runId] ?? 0;
				const result = await env.RUN_DO.getByName(runId).waitForEvent(
					afterSeq,
					timeoutMs,
					waiterId,
				);
				return { runId, result };
			});

			const winner = await Promise.race(waitPromises);

			// Cancel any still-parked sibling waiters immediately so no dangling timers remain
			const otherRunIds = uniqueRunIds.filter((id) => id !== winner.runId);
			if (otherRunIds.length > 0) {
				await Promise.allSettled(
					otherRunIds.map((id) => env.RUN_DO.getByName(id).cancelWaiter(waiterId)),
				);
			}

			const settledEntries = await Promise.all(waitPromises);
			const runs: Record<string, RunSummary | null> = {};
			const newEvents: Record<string, RunEventRecord[]> = {};
			const nextSinceSeq: Record<string, number> = {};

			let wokeByRunId: string | null = winner.result.woke ? winner.runId : null;
			for (const entry of settledEntries) {
				if (entry.result.summary && principal.projectId) {
					assertProjectScope(principal, entry.result.summary.projectId);
				}
				runs[entry.runId] = entry.result.summary;
				newEvents[entry.runId] = entry.result.events;
				nextSinceSeq[entry.runId] = entry.result.latestSeq;
				if (!wokeByRunId && entry.result.woke) {
					wokeByRunId = entry.runId;
				}
			}

			const settled = uniqueRunIds.every((id) => {
				const summary = runs[id];
				return (
					summary !== null && summary !== undefined && TERMINAL_RUN_STATUSES.has(summary.status)
				);
			});

			return jsonContent({
				settled,
				timedOut: wokeByRunId === null,
				wokeByRunId,
				runs,
				newEvents,
				nextSinceSeq,
			});
		},
	);

	registerScopedTool(
		"run_status",
		"Get a run's current RunSummary, recent events, stallTimeoutSec, and lastActivityAt.",
		z.object({
			runId: z.string().min(1),
			afterSeq: z.number().int().nonnegative().default(0),
		}),
		async ({ runId, afterSeq }) => {
			const stub = env.RUN_DO.getByName(runId);
			const [summary, events] = await Promise.all([
				stub.getSummary(),
				stub.listEvents(afterSeq, 200),
			]);
			if (!summary) {
				return errorContent(`Run ${runId} not found`);
			}
			assertProjectScope(principal, summary.projectId);
			return jsonContent({
				summary,
				events,
				stallTimeoutSec: summary.stallTimeoutSec,
				lastActivityAt: summary.lastActivityAt,
			});
		},
	);

	registerScopedTool(
		"run_cancel",
		"Cancel a running job in RunDO and dispatch best-effort acp.cancel to its attached runner.",
		z.object({
			runId: z.string().min(1),
			reason: z.string().trim().min(1).max(500).optional(),
		}),
		async ({ runId, reason }) => {
			const stub = env.RUN_DO.getByName(runId);
			const existing = await stub.getSummary();
			if (!existing) {
				return errorContent(`Run ${runId} not found`);
			}
			assertProjectScope(principal, existing.projectId);

			const run = await stub.cancelRun(reason);
			if (!run) {
				return errorContent(`Run ${runId} not found`);
			}

			let runnerCancel: { ok: boolean; rpcId: string; result?: string; error?: string } | undefined;
			if (run.runnerId) {
				try {
					runnerCancel = await env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
						runnerId: run.runnerId,
						method: "acp.cancel",
						params: { runId, reason: reason ?? "cancelled_via_mcp" },
						timeoutMs: 5_000,
					});
				} catch {
					// Best-effort cancellation on runner
				}
			}

			await recordAuditLog(env, {
				projectId: run.projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: "run.cancel",
				targetType: "run",
				targetId: runId,
				payload: { reason: reason ?? "cancelled_via_mcp", runnerId: run.runnerId ?? null },
			});

			return jsonContent({
				ok: true,
				run,
				...(runnerCancel ? { runnerCancel } : {}),
			});
		},
	);

	registerScopedTool(
		"notifications_list",
		"List masked notification channels and recent outbound delivery attempts for a project (never returns raw webhook secrets).",
		z.object({
			projectId: z.string().min(1),
		}),
		async ({ projectId }) => {
			assertProjectScope(principal, projectId);
			const stub = env.PROJECT_DO.getByName(projectId);
			const [channels, deliveries] = await Promise.all([
				stub.listNotificationChannels(),
				stub.listNotificationDeliveries(50),
			]);
			return jsonContent({ projectId, channels, deliveries });
		},
	);

	registerScopedTool(
		"notifications_test",
		"Send a real test notification ping to a configured notification channel and return its delivery status.",
		z.object({
			projectId: z.string().min(1),
			channelId: z.string().min(1),
		}),
		async ({ projectId, channelId }) => {
			assertProjectScope(principal, projectId);
			const result = await env.PROJECT_DO.getByName(projectId).testNotificationChannel(channelId);
			if (!result.delivery) {
				return errorContent(result.error ?? `Notification channel ${channelId} not found`);
			}
			return jsonContent({ projectId, channelId, ...result });
		},
	);

	return server;
}

export async function handleMcpRequest(
	request: Request,
	env: CloudEnv,
	ctx: ExecutionContext,
	principal: AuthPrincipal,
): Promise<Response> {
	const handler = createMcpHandler(() => createRusubanMcpServer(env, principal), {
		route: "/mcp",
		allowedOriginHostnames: "*",
		corsOptions: {
			origin: "*",
			methods: "GET, POST, DELETE, OPTIONS",
			headers: "Content-Type, Authorization, X-Rusuban-Role, mcp-session-id, mcp-protocol-version",
		},
	});
	return handler(request, env, ctx);
}
