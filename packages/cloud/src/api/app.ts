import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { exchangeGitHubAppManifestCode } from "@rusuban/plugin-github";
import { type ItemJudgment, ItemJudgmentSchema } from "@rusuban/protocol";
import {
	resolveUploadSigningSecret,
	signUploadToken,
	verifyGitHubWebhookSignature,
} from "../lib/crypto.js";
import {
	buildLiveDashboardOverview,
	type DashboardRunSummaryDto,
} from "../lib/dashboard-adapter.js";
import {
	createGitHubPluginFromEnv,
	findProjectIdByRepo,
	isGitHubOwnerAllowed,
	parseAllowedGitHubOwners,
	renderGitHubCallbackHtml,
	renderGitHubSetupHtml,
	syncProjectWithGitHub,
} from "../lib/github-runtime.js";
import {
	CreateNotificationChannelInputSchema,
	NOTIFICATION_CHANNEL_KINDS,
	NOTIFICATION_EVENT_KINDS,
	UpdateNotificationChannelInputSchema,
	validateNotificationWebhookUrl,
} from "../lib/notifications.js";
import {
	createProjectFeature,
	cutProjectRc,
	ensureProjectInD1,
	listProjectRuns,
	listRegisteredProjects,
	registerProject,
	unregisterProject,
} from "../lib/projects-store.js";
import {
	sanitizeArtifactFilename,
	streamEvidenceMediaFromR2,
	streamEvidenceUploadToR2,
} from "../lib/r2-streaming.js";
import {
	authenticateCiRequest,
	authenticateHumanOrCiRequest,
	authenticateHumanRequest,
	type JwksFetcher,
} from "../middleware/auth.js";
import type { AuthPrincipal, CloudEnv, WorkflowMode } from "../types/env.js";

export interface AppVariables {
	principal?: AuthPrincipal;
}

export interface ApiAppOptions {
	jwksFetcher?: JwksFetcher;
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
		// Best-effort audit persistence when D1 is uninitialized in isolated unit tests
	}
}

export function createApiApp(options: ApiAppOptions = {}): OpenAPIHono<{
	Bindings: CloudEnv;
	Variables: AppVariables;
}> {
	const app = new OpenAPIHono<{ Bindings: CloudEnv; Variables: AppVariables }>();

	// Structured error handler (no passThroughOnException)
	app.onError((err, c) => {
		const message = err instanceof Error ? err.message : "Internal server error";
		console.error(
			JSON.stringify({
				message: "api unhandled error",
				error: message,
				path: c.req.path,
			}),
		);
		return c.json({ error: message }, 500);
	});

	// ── Health ────────────────────────────────────────────────────────────────────────────────

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/health",
			tags: ["System"],
			responses: {
				200: {
					description: "Control plane health status",
					content: {
						"application/json": {
							schema: z.object({
								ok: z.boolean(),
								service: z.string(),
								domain: z.string(),
							}),
						},
					},
				},
			},
		}),
		(c) =>
			c.json({
				ok: true,
				service: "rusuban-cloud",
				domain: c.env.RUSUBAN_DOMAIN ?? new URL(c.req.url).host,
			}),
	);

	// ── Human Auth Middleware Helper ──────────────────────────────────────────────────────────

	const requireHuman = async (c: {
		req: { raw: Request };
		env: CloudEnv;
		set: (k: "principal", v: AuthPrincipal) => void;
		json: (data: unknown, status: number) => Response;
	}): Promise<Response | null> => {
		const principal = await authenticateHumanRequest(c.req.raw, c.env, options.jwksFetcher);
		if (!principal) {
			return c.json(
				{ error: "Cloudflare Access authentication required for human-only endpoints" },
				401,
			);
		}
		c.set("principal", principal);
		return null;
	};

	const requireCi = async (c: {
		req: { raw: Request };
		env: CloudEnv;
		json: (data: unknown, status: number) => Response;
	}): Promise<Response | null> => {
		const ok = await authenticateCiRequest(c.req.raw, c.env, options.jwksFetcher);
		if (!ok) {
			return c.json({ error: "Valid CI Bearer token or Access Service Token required" }, 401);
		}
		return null;
	};

	const requireHumanOrCi = async (c: {
		req: { raw: Request };
		env: CloudEnv;
		set: (k: "principal", v: AuthPrincipal) => void;
		json: (data: unknown, status: number) => Response;
	}): Promise<Response | null> => {
		const principal = await authenticateHumanOrCiRequest(c.req.raw, c.env, options.jwksFetcher);
		if (!principal) {
			return c.json({ error: "Authentication required" }, 401);
		}
		c.set("principal", principal);
		return null;
	};

	// ── Human-Authenticated Endpoints ─────────────────────────────────────────────────────────

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/dashboard/overview",
			tags: ["Dashboard"],
			request: {
				query: z.object({
					project: z.string().optional(),
					release: z.string().optional(),
				}),
			},
			responses: {
				200: {
					description: "Full 4-pillar dashboard overview",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { project: projectQuery, release: releaseQuery } = c.req.valid("query");
			const registeredProjects = await listRegisteredProjects(c.env);
			const projectId = projectQuery?.trim() || registeredProjects[0]?.id || "default";
			const projectStub = c.env.PROJECT_DO.getByName(projectId);
			const fleetStub = c.env.FLEET_COORDINATOR.getByName("global");

			const [
				meta,
				features,
				cards,
				runners,
				campaigns,
				rawBundles,
				maintainerState,
				rcPolicy,
				acpConfig,
				projectRuns,
				d1Runs,
			] = await Promise.all([
				projectStub.getProjectMeta(),
				projectStub.listFeatures(),
				projectStub.listCards(),
				fleetStub.listRunners(),
				projectStub.listRcCampaigns(),
				projectStub.listEvidenceBundles(releaseQuery),
				projectStub.getMaintainerState(),
				projectStub.getRcPolicy(),
				projectStub.getAcpConfig(),
				projectStub.listRuns(50),
				listProjectRuns(c.env, projectId, 50),
			]);

			const mergedRunsMap = new Map<string, DashboardRunSummaryDto>();
			for (const r of d1Runs) {
				mergedRunsMap.set(r.id, { ...r, summary: r.summary ?? {} });
			}
			for (const r of projectRuns) {
				mergedRunsMap.set(r.id, r);
			}
			const runs = Array.from(mergedRunsMap.values())
				.sort((a, b) => (b.startedAt > a.startedAt ? 1 : b.startedAt < a.startedAt ? -1 : 0))
				.slice(0, 50);

			const d1Match = registeredProjects.find((p) => p.id === projectId);
			const projectSummary = meta ??
				d1Match ?? {
					id: projectId,
					name: projectId,
					repo: "",
					defaultBranch: "main",
					workflowMode: "release-train" as const,
				};

			const projects = registeredProjects.some((p) => p.id === projectSummary.id)
				? registeredProjects.map((p) => (p.id === projectSummary.id ? projectSummary : p))
				: [projectSummary, ...registeredProjects];

			const activeReleaseTag = releaseQuery || campaigns[0]?.tag || "";
			const ghPlugin = createGitHubPluginFromEnv(c.env);

			return c.json(
				buildLiveDashboardOverview({
					project: projectSummary,
					projects,
					features,
					cards,
					runners,
					runs,
					campaigns,
					rawBundles,
					activeReleaseTag,
					rcPolicy,
					acpConfig,
					maintainer: {
						...maintainerState,
						githubAuthMode: ghPlugin.auth.mode,
						githubAppSlug: c.env.GITHUB_APP_SLUG,
					},
				}),
			);
		},
	);

	// ── GitHub Plugin Setup (1-click Manifest), Sync, Merge Switch & Local Import ─────────────

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/plugins/github/status",
			tags: ["Plugins"],
			responses: {
				200: {
					description: "GitHub plugin auth mode, webhook URL, and connected installations",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const plugin = createGitHubPluginFromEnv(c.env);
			const origin = new URL(c.req.url).origin;
			const allowedOwners = parseAllowedGitHubOwners(c.env.GITHUB_ALLOWED_OWNERS);
			let installations: Array<{
				id: number;
				accountLogin: string;
				accountType: string;
				appSlug?: string;
				repositorySelection?: "all" | "selected";
				htmlUrl?: string;
			}> = [];
			let installationError: string | undefined;
			if (plugin.auth.mode === "github-app") {
				try {
					const rawInstalls = await plugin.auth.listInstallations();
					installations =
						allowedOwners.length > 0
							? rawInstalls.filter((i) => allowedOwners.includes(i.accountLogin.toLowerCase()))
							: rawInstalls;
				} catch (err) {
					installationError = err instanceof Error ? err.message : String(err);
				}
			}
			const slug = c.env.GITHUB_APP_SLUG || installations[0]?.appSlug || "";
			return c.json({
				provider: "github",
				capabilities: ["intent-source", "scm-ci"],
				authMode: plugin.auth.mode,
				appIdConfigured: Boolean(c.env.GITHUB_APP_ID),
				appSlug: slug,
				allowedOwners,
				installUrl: slug
					? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`
					: "",
				appSettingsUrl: slug
					? `https://github.com/settings/apps/${encodeURIComponent(slug)}/advanced`
					: "",
				setupUrl: `${origin}/api/v1/plugins/github/setup`,
				webhookUrl: `${origin}/api/v1/webhooks/github`,
				installations,
				...(installationError ? { installationError } : {}),
			});
		},
	);

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/plugins/github/catalog",
			tags: ["Plugins"],
			responses: {
				200: {
					description: "Installed GitHub organizations/accounts and their authorized repositories",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const plugin = createGitHubPluginFromEnv(c.env);
			const allowedOwners = parseAllowedGitHubOwners(c.env.GITHUB_ALLOWED_OWNERS);
			const registeredProjects = await listRegisteredProjects(c.env);
			const byRepo = new Map(
				registeredProjects.filter((p) => p.repo).map((p) => [p.repo.toLowerCase(), p]),
			);

			let installations: Array<
				Awaited<ReturnType<typeof plugin.auth.listCatalog>>[number] & {
					repositories: Array<
						Awaited<ReturnType<typeof plugin.auth.listCatalog>>[number]["repositories"][number] & {
							registeredProjectId: string | null;
							workflowMode: WorkflowMode | null;
						}
					>;
				}
			> = [];
			let error: string | undefined;

			if (plugin.auth.mode === "github-app") {
				try {
					const rawCatalog = await plugin.auth.listCatalog(allowedOwners);
					installations = rawCatalog.map((inst) => ({
						...inst,
						repositories: inst.repositories.map((repo) => {
							const existing = byRepo.get(repo.fullName.toLowerCase());
							return {
								...repo,
								registeredProjectId: existing?.id ?? null,
								workflowMode: existing?.workflowMode ?? null,
							};
						}),
					}));
				} catch (err) {
					error = err instanceof Error ? err.message : String(err);
				}
			}

			const slug = c.env.GITHUB_APP_SLUG || installations[0]?.appSlug || "";
			return c.json({
				authMode: plugin.auth.mode,
				appSlug: slug,
				allowedOwners,
				installUrl: slug
					? `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`
					: "",
				appSettingsUrl: slug
					? `https://github.com/settings/apps/${encodeURIComponent(slug)}/advanced`
					: "",
				installations,
				...(error ? { error } : {}),
			});
		},
	);

	app.get("/api/v1/plugins/github/setup", async (c) => {
		const denied = await requireHuman(c);
		if (denied) return denied;
		const origin = new URL(c.req.url).origin;
		const name = c.req.query("name") || undefined;
		return c.html(renderGitHubSetupHtml(origin, name));
	});

	app.get("/api/v1/plugins/github/callback", async (c) => {
		const denied = await requireHuman(c);
		if (denied) return denied;
		const code = c.req.query("code");
		if (!code) {
			return c.json({ error: "Missing GitHub App manifest code" }, 400);
		}
		const origin = new URL(c.req.url).origin;
		const converted = await exchangeGitHubAppManifestCode(code);
		return c.html(renderGitHubCallbackHtml(origin, converted));
	});

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/sync",
			tags: ["Plugins"],
			request: {
				params: z.object({ id: z.string().min(1) }),
			},
			responses: {
				200: {
					description: "Project synced with GitHub (PRs, issues, .rusuban/ rules, 8 gates)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Sync failed or GitHub auth not configured" },
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			let parityRef: string | undefined;
			try {
				const rawText = await c.req.text();
				if (rawText.trim()) {
					const parsed = JSON.parse(rawText) as { parityRef?: unknown };
					if (typeof parsed.parityRef === "string") {
						parityRef = parsed.parityRef;
					}
				}
			} catch {
				// Optional JSON body
			}
			const result = await syncProjectWithGitHub(
				c.env,
				projectId,
				undefined,
				parityRef !== undefined ? { parityRef } : undefined,
			);
			if (!result.ok) {
				return c.json(result, 400);
			}
			return c.json(result);
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/merge-switch",
			tags: ["Workflow"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({ armed: z.boolean() }),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Human-only Merge Switch toggled (FR-091)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const { armed } = c.req.valid("json");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);

			const state = await c.env.PROJECT_DO.getByName(projectId).setMergeSwitch(
				armed,
				principal.actor,
			);
			await recordAuditLog(c.env, {
				projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: armed ? "merge_switch.arm" : "merge_switch.pause",
				targetType: "project",
				targetId: projectId,
			});
			return c.json({ ok: true, mergeSwitch: state });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/import-judgments",
			tags: ["Plugins"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								items: z.record(z.string(), z.unknown()),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Local Rusuban judgment.json imported into ProjectDO",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);

			const sanitized: Record<string, ItemJudgment> = {};
			for (const [k, raw] of Object.entries(body.items)) {
				const parsed = ItemJudgmentSchema.safeParse(raw);
				if (parsed.success) {
					sanitized[k] = parsed.data;
				}
			}
			const result = await c.env.PROJECT_DO.getByName(projectId).importLocalJudgments({
				items: sanitized,
				importedBy: principal.actor,
			});
			await recordAuditLog(c.env, {
				projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: "judgments.import",
				targetType: "project",
				targetId: projectId,
				payload: {
					importedItems: result.importedItems,
					openedCards: result.openedCards,
				},
			});
			return c.json({
				ok: true,
				importedItems: result.importedItems,
				openedCards: result.openedCards,
			});
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/prs/{number}/merge",
			tags: ["Workflow"],
			request: {
				params: z.object({
					id: z.string().min(1),
					number: z.coerce.number().int().positive(),
				}),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								headSha: z.string().optional(),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Human-authorized server merge executed on exact head SHA (FR-091)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Blocking gates or moved head SHA" },
				401: { description: "Unauthorized" },
				404: { description: "PR not found in synced snapshot" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id: projectId, number } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);

			const stub = c.env.PROJECT_DO.getByName(projectId);
			const target = await stub.getPrForMerge(number);
			if (!target) {
				return c.json({ error: `PR #${number} not found in live snapshot (sync first)` }, 404);
			}
			if (body.headSha && body.headSha !== target.pr.head) {
				return c.json(
					{
						error: `PR #${number} head moved (${body.headSha.slice(0, 8)} -> ${target.pr.head.slice(0, 8)}); re-verify before merging`,
					},
					400,
				);
			}
			if (!target.humanMergeEligible) {
				return c.json(
					{
						error: `Merge blocked by mandatory gates: ${target.blockingHumanGates.map((g) => `${g.name} (${g.detail})`).join("; ")}`,
						blockingGates: target.blockingHumanGates,
					},
					400,
				);
			}

			const plugin = createGitHubPluginFromEnv(c.env);
			const merged = await plugin.mergeChangeRequest({
				repo: target.pr.repo,
				number,
				method: target.mergeMethod,
				headSha: target.pr.head,
			});

			await recordAuditLog(c.env, {
				projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: "pr.human_merge",
				targetType: "pr",
				targetId: `${target.pr.repo}#${number}`,
				payload: { headSha: target.pr.head, method: target.mergeMethod, merged: merged.merged },
			});

			return c.json({ ok: merged.merged, ...merged });
		},
	);

	// ── Projects, Intentions (Features) & RC Cut ─────────────────────────────────────────────

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/projects",
			tags: ["Projects"],
			responses: {
				200: {
					description: "Registered projects list",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const projects = await listRegisteredProjects(c.env);
			return c.json({ projects });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects",
			tags: ["Projects"],
			request: {
				body: {
					content: {
						"application/json": {
							schema: z.object({
								id: z.string().min(1),
								name: z.string().min(1),
								repo: z.string().default(""),
								defaultBranch: z.string().default("main"),
								workflowMode: z.enum(["release-train", "continuous"]).default("release-train"),
								parityRef: z.string().optional(),
							}),
						},
					},
				},
			},
			responses: {
				201: {
					description: "Project registered or updated",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Invalid project payload" },
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const body = c.req.valid("json");
			const principal = c.get("principal");
			let project: Awaited<ReturnType<typeof registerProject>>;
			try {
				project = await registerProject(c.env, body);
			} catch (err) {
				return c.json({ error: err instanceof Error ? err.message : "Invalid project" }, 400);
			}

			await recordAuditLog(c.env, {
				projectId: project.id,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "project.register",
				targetType: "project",
				targetId: project.id,
				payload: { repo: project.repo },
			});

			return c.json({ ok: true, project }, 201);
		},
	);

	app.openapi(
		createRoute({
			method: "delete",
			path: "/api/v1/projects/{id}",
			tags: ["Projects"],
			request: {
				params: z.object({ id: z.string().min(1) }),
			},
			responses: {
				200: {
					description: "Project unregistered from Rusuban Cloud workspace",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id } = c.req.valid("param");
			const principal = c.get("principal");
			const result = await unregisterProject(c.env, id);
			await recordAuditLog(c.env, {
				projectId: id,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "project.unregister",
				targetType: "project",
				targetId: id,
				payload: result,
			});
			return c.json({ ok: true, id, ...result });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/features",
			tags: ["Workflow"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								id: z.string().optional(),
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
								ownerAgent: z.string().optional(),
								branch: z.string().default(""),
								summary: z.string().default(""),
								rcTag: z.string().optional(),
							}),
						},
					},
				},
			},
			responses: {
				201: {
					description: "Intention / feature created in SDLC pipeline",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Invalid feature payload" },
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			let feature: Awaited<ReturnType<typeof createProjectFeature>>;
			try {
				feature = await createProjectFeature(c.env, {
					projectId,
					id: body.id,
					ref: body.ref,
					title: body.title,
					tier: body.tier,
					phase: body.phase,
					ownerAgent: body.ownerAgent?.trim() || principal?.actor || "owner",
					branch: body.branch,
					summary: body.summary,
					rcTag: body.rcTag,
				});
			} catch (err) {
				return c.json({ error: err instanceof Error ? err.message : "Invalid feature" }, 400);
			}

			await recordAuditLog(c.env, {
				projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "feature.create",
				targetType: "feature",
				targetId: feature.id,
				payload: { ref: feature.ref, tier: feature.tier },
			});

			return c.json({ ok: true, feature }, 201);
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/rc/cut",
			tags: ["Release Candidate"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								tag: z.string().min(1),
								commitSha: z.string().optional(),
								prevTag: z.string().optional(),
								changedFiles: z.array(z.string()).default([]),
								bump: z.enum(["patch", "minor", "major"]).optional(),
								transferMode: z.enum(["strict", "balanced", "surgical"]).optional(),
								dispatchWorkflow: z.boolean().default(true),
							}),
						},
					},
				},
			},
			responses: {
				201: {
					description: "RC campaign initialized and optional GitHub prerelease workflow triggered",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");

			const result = await cutProjectRc(c.env, {
				projectId,
				tag: body.tag,
				commitSha: body.commitSha,
				prevTag: body.prevTag,
				changedFiles: body.changedFiles,
				bump: body.bump,
				transferMode: body.transferMode,
				dispatchWorkflow: body.dispatchWorkflow,
			});

			await recordAuditLog(c.env, {
				projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "rc.cut",
				targetType: "release",
				targetId: result.campaign.tag,
				payload: {
					workflowDispatched: result.workflowDispatched,
					bump: body.bump,
				},
			});

			return c.json({ ok: true, ...result }, 201);
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/cards/{id}/answer",
			tags: ["Workflow"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				query: z.object({ project: z.string().optional() }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								decision: z.enum(["approve", "reject", "custom"]),
								optionId: z.string().optional(),
								note: z.string().optional(),
								projectId: z.string().optional(),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Decision card answered by authenticated human owner (FR-091)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
				404: { description: "Card not found" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id } = c.req.valid("param");
			const { project: queryProject } = c.req.valid("query");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);

			let projectId = body.projectId || queryProject;
			if (!projectId) {
				try {
					const row = await c.env.DB.prepare("SELECT project_id FROM cards WHERE id = ? LIMIT 1")
						.bind(id)
						.first<{ project_id: string }>();
					projectId = row?.project_id;
				} catch {
					// Ignore if D1 table empty
				}
			}
			projectId = projectId || "default";

			const res = await c.env.PROJECT_DO.getByName(projectId).answerDecisionCard(id, {
				decision: body.decision,
				optionId: body.optionId,
				note: body.note,
				answeredBy: principal.actor,
			});

			if (!res.ok) {
				return c.json({ error: res.error ?? "Failed to answer card" }, 404);
			}

			await recordAuditLog(c.env, {
				projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: "card.answer",
				targetType: "card",
				targetId: id,
				payload: { decision: body.decision, optionId: body.optionId },
			});

			return c.json({ ok: true, card: res.card });
		},
	);

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/projects/{id}/rc/policy",
			tags: ["Release Candidate"],
			request: {
				params: z.object({ id: z.string().min(1) }),
			},
			responses: {
				200: {
					description: "Project RC transfer policy (Smart Carry-Over mode, targets, blast radius)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { id: projectId } = c.req.valid("param");
			const policy = await c.env.PROJECT_DO.getByName(projectId).getRcPolicy();
			return c.json({ ok: true, policy });
		},
	);

	app.openapi(
		createRoute({
			method: "put",
			path: "/api/v1/projects/{id}/rc/policy",
			tags: ["Release Candidate"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								mode: z.enum(["strict", "balanced", "surgical"]).optional(),
								maxCarryOverHops: z.number().int().min(0).max(20).optional(),
								globalInvalidatePaths: z.array(z.string().min(1)).optional(),
								targets: z.array(z.string().min(1)).optional(),
								targetRoots: z.record(z.string(), z.array(z.string().min(1))).optional(),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Project RC transfer policy updated and active RC campaigns re-evaluated",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			const policy = await c.env.PROJECT_DO.getByName(projectId).setRcPolicy(body);
			await recordAuditLog(c.env, {
				projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "rc.policy_update",
				targetType: "project",
				targetId: projectId,
				payload: {
					mode: policy.mode,
					maxCarryOverHops: policy.maxCarryOverHops,
					globalInvalidatePathsCount: policy.globalInvalidatePaths.length,
					targets: policy.targets,
				},
			});
			return c.json({ ok: true, policy });
		},
	);

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/projects/{id}/acp",
			tags: ["ACP"],
			request: {
				params: z.object({ id: z.string().min(1) }),
			},
			responses: {
				200: {
					description:
						"Project ACP provider configuration (codex / claude / antigravity / opencode) and per-intention overrides",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { id: projectId } = c.req.valid("param");
			const [config, runners] = await Promise.all([
				c.env.PROJECT_DO.getByName(projectId).getAcpConfig(),
				c.env.FLEET_COORDINATOR.getByName("global").listRunners(),
			]);
			return c.json({ ok: true, config, runners });
		},
	);

	app.openapi(
		createRoute({
			method: "put",
			path: "/api/v1/projects/{id}/acp",
			tags: ["ACP"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								defaultHarness: z
									.enum(["codex", "claude", "antigravity", "agy", "opencode"])
									.optional(),
								defaultModel: z.string().nullable().optional(),
								roleHarnesses: z
									.object({
										discovery: z
											.enum(["codex", "claude", "antigravity", "agy", "opencode"])
											.nullable()
											.optional(),
										dev: z
											.enum(["codex", "claude", "antigravity", "agy", "opencode"])
											.nullable()
											.optional(),
										"qa-critic": z
											.enum(["codex", "claude", "antigravity", "agy", "opencode"])
											.nullable()
											.optional(),
										release: z
											.enum(["codex", "claude", "antigravity", "agy", "opencode"])
											.nullable()
											.optional(),
									})
									.optional(),
								roleModels: z
									.object({
										discovery: z.string().nullable().optional(),
										dev: z.string().nullable().optional(),
										"qa-critic": z.string().nullable().optional(),
										release: z.string().nullable().optional(),
									})
									.optional(),
								fallbackOrder: z
									.array(z.enum(["codex", "claude", "antigravity", "agy", "opencode"]))
									.min(1)
									.optional(),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Project ACP configuration updated",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;
			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			const config = await c.env.PROJECT_DO.getByName(projectId).setAcpConfig(body);
			await recordAuditLog(c.env, {
				projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "acp.config_update",
				targetType: "project",
				targetId: projectId,
				payload: {
					defaultHarness: config.defaultHarness,
					defaultModel: config.defaultModel ?? null,
					fallbackOrder: config.fallbackOrder,
				},
			});
			return c.json({ ok: true, config });
		},
	);

	app.openapi(
		createRoute({
			method: "put",
			path: "/api/v1/projects/{id}/acp/intent",
			tags: ["ACP"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								featureRef: z.string().min(1),
								harness: z
									.enum(["codex", "claude", "antigravity", "agy", "opencode"])
									.nullable()
									.optional(),
								model: z.string().nullable().optional(),
								clear: z.boolean().optional(),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Per-intention ACP harness/model override updated",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Invalid ACP override payload" },
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			try {
				const config = await c.env.PROJECT_DO.getByName(projectId).setFeatureAcpOverride(
					body.featureRef,
					{
						harness: body.harness,
						model: body.model,
						clear: body.clear,
						updatedBy: principal?.actor ?? "owner",
					},
				);
				await recordAuditLog(c.env, {
					projectId,
					actor: principal?.actor ?? "unknown",
					actorRole: principal?.role ?? "owner",
					action: "acp.feature_override",
					targetType: "feature",
					targetId: body.featureRef,
					payload: {
						harness: body.harness ?? null,
						model: body.model ?? null,
						clear: Boolean(body.clear),
					},
				});
				return c.json({ ok: true, config });
			} catch (err) {
				return c.json({ error: err instanceof Error ? err.message : "Invalid ACP override" }, 400);
			}
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/releases/{tag}/waivers",
			tags: ["Release Candidate"],
			request: {
				params: z.object({
					id: z.string().min(1),
					tag: z.string().min(1),
				}),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								scenarioId: z.string().min(1),
								platform: z
									.string()
									.min(1)
									.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
								reason: z.string().min(1),
								expiresAt: z.iso.datetime({ offset: true }).optional(),
							}),
						},
					},
				},
			},
			responses: {
				201: {
					description: "Human-signed waiver granted (FR-091)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Non-waivable scenario or invalid payload" },
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id: projectId, tag } = c.req.valid("param");
			const body = c.req.valid("json");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);

			const result = await c.env.PROJECT_DO.getByName(projectId).grantWaiver({
				releaseTag: tag,
				scenarioId: body.scenarioId,
				platform: body.platform,
				reason: body.reason,
				grantedBy: principal.actor,
				expiresAt: body.expiresAt,
			});

			if (!result.ok || !result.waiver) {
				return c.json({ error: result.error ?? "Waiver rejected" }, 400);
			}

			await recordAuditLog(c.env, {
				projectId,
				actor: principal.actor,
				actorRole: principal.role,
				action: "waiver.grant",
				targetType: "release",
				targetId: `${tag}:${body.scenarioId}:${body.platform}`,
				payload: { reason: body.reason },
			});

			return c.json({ ok: true, waiver: result.waiver }, 201);
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/fleet/enroll-tokens",
			tags: ["Fleet"],
			request: {
				body: {
					content: {
						"application/json": {
							schema: z.object({
								os: z.enum(["macos", "windows", "linux"]),
								trust: z.enum(["dedicated-qa", "ephemeral-vm", "personal"]),
								name: z.string().optional(),
								ttlSeconds: z.number().int().min(60).max(86_400).optional(),
							}),
						},
					},
				},
			},
			responses: {
				201: {
					description: "Ephemeral runner enrollment token generated",
					content: {
						"application/json": {
							schema: z.object({
								id: z.string(),
								token: z.string(),
								expiresAt: z.string(),
								os: z.enum(["macos", "windows", "linux"]),
								trust: z.enum(["dedicated-qa", "ephemeral-vm", "personal"]),
								command: z.string(),
							}),
						},
					},
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const body = c.req.valid("json");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);
			const origin = new URL(c.req.url).origin;

			const result = await c.env.FLEET_COORDINATOR.getByName("global").createEnrollToken({
				os: body.os,
				trust: body.trust,
				name: body.name,
				createdBy: principal.actor,
				ttlSeconds: body.ttlSeconds,
				origin,
			});

			await recordAuditLog(c.env, {
				actor: principal.actor,
				actorRole: principal.role,
				action: "fleet.create_enroll_token",
				targetType: "enroll_token",
				targetId: result.id,
				payload: { os: body.os, trust: body.trust },
			});

			return c.json(result, 201);
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/fleet/runners/{id}/release",
			tags: ["Fleet"],
			request: {
				params: z.object({ id: z.string().min(1) }),
			},
			responses: {
				200: {
					description: "Runner lease forcibly released by owner",
					content: { "application/json": { schema: z.object({ ok: z.boolean() }) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id } = c.req.valid("param");
			const principal = c.get("principal");
			if (!principal) return c.json({ error: "Unauthorized" }, 401);
			const res = await c.env.FLEET_COORDINATOR.getByName("global").releaseLease({
				runnerId: id,
			});

			await recordAuditLog(c.env, {
				actor: principal.actor,
				actorRole: principal.role,
				action: "fleet.release_lease",
				targetType: "runner",
				targetId: id,
			});

			return c.json({ ok: res.ok });
		},
	);

	// ── CI / GitHub Endpoints ─────────────────────────────────────────────────────────────────

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/rc/campaigns",
			tags: ["Release Candidate"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								tag: z.string().min(1),
								commitSha: z.string().min(1),
								expectedSha256: z.record(z.string(), z.string()),
								changedFiles: z.array(z.string()).default([]),
								prevTag: z.string().optional(),
								policyMode: z.enum(["strict", "balanced", "surgical"]).optional(),
								githubIssueNumber: z.number().int().optional(),
								githubIssueUrl: z.string().optional(),
							}),
						},
					},
				},
			},
			responses: {
				201: {
					description: "RC campaign created/evaluated",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const campaign = await c.env.PROJECT_DO.getByName(projectId).startRcCampaign({
				projectId,
				tag: body.tag,
				commitSha: body.commitSha,
				expectedSha256: body.expectedSha256,
				changedFiles: body.changedFiles,
				prevTag: body.prevTag,
				policyMode: body.policyMode,
				githubIssueNumber: body.githubIssueNumber,
				githubIssueUrl: body.githubIssueUrl,
			});
			await ensureProjectInD1(c.env, projectId);

			return c.json(campaign, 201);
		},
	);

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/projects/{id}/releases/{tag}/gate",
			tags: ["Release Candidate"],
			request: {
				params: z.object({
					id: z.string().min(1),
					tag: z.string().min(1),
				}),
			},
			responses: {
				200: {
					description: "Deterministic RC gate evaluation matrix and verdict",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
				404: { description: "Campaign not found" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const { id: projectId, tag } = c.req.valid("param");
			const campaign = await c.env.PROJECT_DO.getByName(projectId).evaluateRcCampaign(tag);
			if (!campaign) {
				return c.json({ error: `RC campaign ${tag} not found` }, 404);
			}
			return c.json(campaign);
		},
	);

	app.openapi(
		createRoute({
			method: "delete",
			path: "/api/v1/projects/{id}/releases/{tag}",
			tags: ["Release Candidate"],
			request: {
				params: z.object({
					id: z.string().min(1),
					tag: z.string().min(1),
				}),
			},
			responses: {
				200: {
					description: "RC campaign deleted",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHuman(c);
			if (denied) return denied;

			const { id: projectId, tag } = c.req.valid("param");
			const principal = c.get("principal");
			const result = await c.env.PROJECT_DO.getByName(projectId).deleteRcCampaign(tag);
			await recordAuditLog(c.env, {
				projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "rc.delete",
				targetType: "rc_campaign",
				targetId: tag,
				payload: { deleted: result.deleted },
			});
			return c.json({ ok: true, tag, deleted: result.deleted });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/scenarios",
			tags: ["Release Candidate"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								replaceNonHoldout: z.boolean().optional(),
								scenarios: z
									.array(
										z.object({
											id: z.string().min(1),
											domain: z.string().min(1),
											title: z.string().min(1),
											priority: z.enum(["P0", "P1", "P2", "P3"]).default("P1"),
											gate: z
												.enum(["smoke-core", "release-blocker", "core", "advisory"])
												.default("core"),
											mode: z
												.enum(["static", "animated-sequence", "measurement", "human-only"])
												.default("static"),
											watchPaths: z.array(z.string()).default([]),
											platforms: z
												.array(
													z
														.string()
														.min(1)
														.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
												)
												.default(["macos", "windows", "linux"]),
											holdout: z.boolean().default(false),
											spec: z.record(z.string(), z.unknown()).optional(),
										}),
									)
									.min(1),
							}),
						},
					},
				},
			},
			responses: {
				200: {
					description: "Scenarios upserted into project catalog",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const { scenarios, replaceNonHoldout } = c.req.valid("json");
			const res = await c.env.PROJECT_DO.getByName(projectId).upsertHoldoutScenariosBatch(
				scenarios,
				replaceNonHoldout ? { replaceNonHoldout: true } : undefined,
			);
			return c.json({ ok: true, ...res });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/webhooks/github",
			tags: ["GitHub"],
			responses: {
				200: {
					description: "HMAC-SHA256 verified GitHub webhook processed",
					content: {
						"application/json": {
							schema: z.object({
								ok: z.boolean(),
								event: z.string(),
								deliveryId: z.string().nullable(),
							}),
						},
					},
				},
				401: { description: "Invalid GitHub webhook signature" },
			},
		}),
		async (c) => {
			const secret = c.env.GITHUB_WEBHOOK_SECRET;
			if (!secret) {
				return c.json({ error: "GITHUB_WEBHOOK_SECRET is not configured" }, 500);
			}
			const rawBody = await c.req.raw.arrayBuffer();
			const sigHeader = c.req.header("X-Hub-Signature-256");
			const valid = await verifyGitHubWebhookSignature(secret, rawBody, sigHeader);
			if (!valid) {
				return c.json({ error: "Invalid X-Hub-Signature-256" }, 401);
			}

			const event = c.req.header("X-GitHub-Event") ?? "unknown";
			const deliveryId = c.req.header("X-GitHub-Delivery") ?? null;
			const payloadText = new TextDecoder().decode(rawBody);
			let payload: Record<string, unknown> = {};
			try {
				payload = JSON.parse(payloadText) as Record<string, unknown>;
			} catch {
				return c.json({ error: "Invalid JSON webhook payload" }, 400);
			}

			const repoObj = payload.repository as { name?: string; full_name?: string } | undefined;
			if (
				repoObj?.full_name &&
				!isGitHubOwnerAllowed(repoObj.full_name, c.env.GITHUB_ALLOWED_OWNERS)
			) {
				return c.json({ ok: true, event, deliveryId, ignored: true });
			}
			const plugin = createGitHubPluginFromEnv(c.env);
			const parsedEvent = plugin.parseWebhookEvent(event, payload);
			const matchedProjectId = repoObj?.full_name
				? await findProjectIdByRepo(c.env, repoObj.full_name)
				: null;

			if (event === "check_suite" || event === "workflow_run") {
				const ref = parsedEvent.headBranch;
				const conclusion = parsedEvent.ciConclusion;
				const targetProjectId =
					matchedProjectId || (!repoObj?.full_name ? repoObj?.name || "default" : null);
				if (ref && conclusion && targetProjectId) {
					await c.env.PROJECT_DO.getByName(targetProjectId).markFeatureChecks(ref, {
						ciGreen: conclusion === "success",
					});
				}
			}

			if (parsedEvent.shouldSyncRepo && matchedProjectId && plugin.auth.mode !== "unconfigured") {
				const bypassCooldown =
					event === "release" &&
					(parsedEvent.action === "published" ||
						parsedEvent.action === "released" ||
						parsedEvent.action === "prereleased");
				const shouldRunSync =
					bypassCooldown ||
					(await c.env.PROJECT_DO.getByName(matchedProjectId).claimWebhookSyncSlot(30_000));
				if (shouldRunSync) {
					c.executionCtx.waitUntil(
						syncProjectWithGitHub(c.env, matchedProjectId, plugin).catch((err) => {
							console.error(
								JSON.stringify({
									message: "webhook repo sync failed",
									projectId: matchedProjectId,
									error: err instanceof Error ? err.message : String(err),
								}),
							);
						}),
					);
				}
			}

			await recordAuditLog(c.env, {
				projectId: matchedProjectId || repoObj?.name || "default",
				actor: "github-webhook",
				actorRole: "ci",
				action: `github.${event}`,
				targetType: "webhook",
				targetId: deliveryId ?? "no-delivery-id",
			});

			return c.json({ ok: true, event, deliveryId });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/evidence/upload-urls",
			tags: ["Evidence"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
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
						},
					},
				},
			},
			responses: {
				200: {
					description: "Signed R2 streaming upload URLs",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const { bundleId, files } = c.req.valid("json");
			const secret = resolveUploadSigningSecret(c.env);
			if (!secret) {
				return c.json({ error: "Upload signing secret is not configured" }, 500);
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

			return c.json({ bundleId, uploads });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{id}/evidence",
			tags: ["Evidence"],
			request: {
				params: z.object({ id: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: z.object({
								id: z.string().min(1),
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
						},
					},
				},
			},
			responses: {
				201: {
					description: "Evidence bundle recorded",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireCi(c);
			if (denied) return denied;

			const { id: projectId } = c.req.valid("param");
			const body = c.req.valid("json");
			const bundle = await c.env.PROJECT_DO.getByName(projectId).submitEvidenceBundle({
				...body,
				projectId,
			});
			await ensureProjectInD1(c.env, projectId);
			return c.json({ bundle }, 201);
		},
	);

	// ── R2 Streaming Upload & Range Media Playback (unbuffered) ───────────────────────────────

	app.put("/api/v1/evidence/upload/:token", async (c) => {
		const token = c.req.param("token");
		const secret = resolveUploadSigningSecret(c.env);
		if (!secret) {
			return c.json({ error: "Upload signing secret is not configured" }, 500);
		}
		return streamEvidenceUploadToR2(c.req.raw, c.env.EVIDENCE_BUCKET, secret, token);
	});

	app.on(["GET", "HEAD"], "/api/v1/evidence/media/*", async (c) => {
		const denied = await requireHumanOrCi(c);
		if (denied) return denied;

		const prefix = "/api/v1/evidence/media/";
		const url = new URL(c.req.url);
		const rawKey = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
		return streamEvidenceMediaFromR2(c.req.raw, c.env.EVIDENCE_BUCKET, rawKey);
	});

	// ── Project Outbound Notifications (Discord / ntfy / Slack / Webhook) ────────────────────

	// OpenAPI 3.1 route schemas (Zod v4 for @hono/zod-openapi); runtime SSOT validation uses
	// `@rusuban/protocol`'s `CreateNotificationChannelInputSchema` / `UpdateNotificationChannelInputSchema`.
	const OpenApiCreateNotificationChannelBody = z.object({
		name: z.string().trim().min(1).max(120),
		kind: z.enum(NOTIFICATION_CHANNEL_KINDS),
		url: z.string().trim().min(1).max(2048),
		secretHeader: z.string().trim().min(1).max(1024).optional(),
		events: z.array(z.enum(NOTIFICATION_EVENT_KINDS)).min(1),
		enabled: z.boolean().default(true),
	});
	const OpenApiUpdateNotificationChannelBody = z.object({
		name: z.string().trim().min(1).max(120).optional(),
		kind: z.enum(NOTIFICATION_CHANNEL_KINDS).optional(),
		url: z.string().trim().min(1).max(2048).optional(),
		secretHeader: z.string().trim().max(1024).nullable().optional(),
		events: z.array(z.enum(NOTIFICATION_EVENT_KINDS)).min(1).optional(),
		enabled: z.boolean().optional(),
	});

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/projects/{projectId}/notifications/channels",
			tags: ["Notifications"],
			request: {
				params: z.object({ projectId: z.string().min(1) }),
			},
			responses: {
				200: {
					description: "List masked notification channels configured for a project",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { projectId } = c.req.valid("param");
			const channels = await c.env.PROJECT_DO.getByName(projectId).listNotificationChannels();
			return c.json({ ok: true, channels });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{projectId}/notifications/channels",
			tags: ["Notifications"],
			request: {
				params: z.object({ projectId: z.string().min(1) }),
				body: {
					content: {
						"application/json": {
							schema: OpenApiCreateNotificationChannelBody,
						},
					},
				},
			},
			responses: {
				201: {
					description: "Notification channel created (returns masked URL, never raw secrets)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Invalid notification channel or SSRF-blocked webhook URL" },
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { projectId } = c.req.valid("param");
			const rawBody = c.req.valid("json");
			const principal = c.get("principal");
			const urlCheck = validateNotificationWebhookUrl(rawBody.url);
			if (!urlCheck.ok) {
				return c.json({ error: urlCheck.error }, 400);
			}
			const parsed = CreateNotificationChannelInputSchema.safeParse(rawBody);
			if (!parsed.success) {
				return c.json({ error: parsed.error.message }, 400);
			}
			try {
				const channel = await c.env.PROJECT_DO.getByName(projectId).createNotificationChannel(
					parsed.data,
				);
				await recordAuditLog(c.env, {
					projectId,
					actor: principal?.actor ?? "unknown",
					actorRole: principal?.role ?? "owner",
					action: "notifications.channel_create",
					targetType: "notification_channel",
					targetId: channel.id,
					payload: { kind: channel.kind, maskedUrl: channel.maskedUrl, events: channel.events },
				});
				return c.json({ ok: true, channel }, 201);
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : "Invalid notification channel" },
					400,
				);
			}
		},
	);

	app.openapi(
		createRoute({
			method: "patch",
			path: "/api/v1/projects/{projectId}/notifications/channels/{channelId}",
			tags: ["Notifications"],
			request: {
				params: z.object({
					projectId: z.string().min(1),
					channelId: z.string().min(1),
				}),
				body: {
					content: {
						"application/json": {
							schema: OpenApiUpdateNotificationChannelBody,
						},
					},
				},
			},
			responses: {
				200: {
					description: "Notification channel updated (returns masked URL)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Invalid update payload or SSRF-blocked webhook URL" },
				401: { description: "Unauthorized" },
				404: { description: "Notification channel not found" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { projectId, channelId } = c.req.valid("param");
			const rawBody = c.req.valid("json");
			const principal = c.get("principal");
			if (rawBody.url !== undefined) {
				const urlCheck = validateNotificationWebhookUrl(rawBody.url);
				if (!urlCheck.ok) {
					return c.json({ error: urlCheck.error }, 400);
				}
			}
			const parsed = UpdateNotificationChannelInputSchema.safeParse(rawBody);
			if (!parsed.success) {
				return c.json({ error: parsed.error.message }, 400);
			}
			try {
				const channel = await c.env.PROJECT_DO.getByName(projectId).updateNotificationChannel(
					channelId,
					parsed.data,
				);
				if (!channel) {
					return c.json({ error: `Notification channel ${channelId} not found` }, 404);
				}
				await recordAuditLog(c.env, {
					projectId,
					actor: principal?.actor ?? "unknown",
					actorRole: principal?.role ?? "owner",
					action: "notifications.channel_update",
					targetType: "notification_channel",
					targetId: channelId,
					payload: { kind: channel.kind, maskedUrl: channel.maskedUrl, enabled: channel.enabled },
				});
				return c.json({ ok: true, channel });
			} catch (err) {
				return c.json(
					{ error: err instanceof Error ? err.message : "Invalid notification channel update" },
					400,
				);
			}
		},
	);

	app.openapi(
		createRoute({
			method: "delete",
			path: "/api/v1/projects/{projectId}/notifications/channels/{channelId}",
			tags: ["Notifications"],
			request: {
				params: z.object({
					projectId: z.string().min(1),
					channelId: z.string().min(1),
				}),
			},
			responses: {
				200: {
					description: "Notification channel deleted",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
				404: { description: "Notification channel not found" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { projectId, channelId } = c.req.valid("param");
			const principal = c.get("principal");
			const result =
				await c.env.PROJECT_DO.getByName(projectId).deleteNotificationChannel(channelId);
			if (!result.deleted) {
				return c.json({ error: `Notification channel ${channelId} not found` }, 404);
			}
			await recordAuditLog(c.env, {
				projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "notifications.channel_delete",
				targetType: "notification_channel",
				targetId: channelId,
			});
			return c.json({ ok: true, deleted: true, channelId });
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/projects/{projectId}/notifications/channels/{channelId}/test",
			tags: ["Notifications"],
			request: {
				params: z.object({
					projectId: z.string().min(1),
					channelId: z.string().min(1),
				}),
			},
			responses: {
				200: {
					description: "Test notification ping dispatched and delivery recorded",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
				404: { description: "Notification channel not found" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { projectId, channelId } = c.req.valid("param");
			const res = await c.env.PROJECT_DO.getByName(projectId).testNotificationChannel(channelId);
			if (!res.delivery) {
				return c.json({ error: res.error ?? `Notification channel ${channelId} not found` }, 404);
			}
			return c.json(res);
		},
	);

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/projects/{projectId}/notifications/deliveries",
			tags: ["Notifications"],
			request: {
				params: z.object({ projectId: z.string().min(1) }),
				query: z.object({
					limit: z.coerce.number().int().min(1).max(50).optional(),
				}),
			},
			responses: {
				200: {
					description: "Recent notification deliveries (capped to newest 50 per project)",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { projectId } = c.req.valid("param");
			const { limit } = c.req.valid("query");
			const deliveries =
				await c.env.PROJECT_DO.getByName(projectId).listNotificationDeliveries(limit);
			return c.json({ ok: true, deliveries });
		},
	);

	// ── Live Runs (Status, Cancel, SSE) ───────────────────────────────────────────────────────

	app.openapi(
		createRoute({
			method: "get",
			path: "/api/v1/runs/{runId}",
			tags: ["Runs"],
			request: {
				params: z.object({ runId: z.string().min(1) }),
				query: z.object({
					afterSeq: z.coerce.number().int().nonnegative().optional(),
					limit: z.coerce.number().int().min(1).max(500).optional(),
				}),
			},
			responses: {
				200: {
					description: "Run summary, stall watchdog metadata, and recent events",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				401: { description: "Unauthorized" },
				404: { description: "Run not found" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { runId } = c.req.valid("param");
			const { afterSeq, limit } = c.req.valid("query");
			const stub = c.env.RUN_DO.getByName(runId);
			const [summary, events] = await Promise.all([
				stub.getSummary(),
				stub.listEvents(afterSeq ?? 0, limit ?? 200),
			]);
			if (!summary) {
				return c.json({ error: `Run ${runId} not found` }, 404);
			}
			return c.json({
				ok: true,
				run: summary,
				events,
				stallTimeoutSec: summary.stallTimeoutSec,
				lastActivityAt: summary.lastActivityAt,
			});
		},
	);

	app.openapi(
		createRoute({
			method: "post",
			path: "/api/v1/runs/{runId}/cancel",
			tags: ["Runs"],
			request: {
				params: z.object({ runId: z.string().min(1) }),
			},
			responses: {
				200: {
					description: "Run cancelled in RunDO and cancellation forwarded to runner if attached",
					content: { "application/json": { schema: z.record(z.string(), z.unknown()) } },
				},
				400: { description: "Invalid JSON body" },
				401: { description: "Unauthorized" },
				404: { description: "Run not found" },
			},
		}),
		async (c) => {
			const denied = await requireHumanOrCi(c);
			if (denied) return denied;
			const { runId } = c.req.valid("param");
			const principal = c.get("principal");

			let reason: string | undefined;
			try {
				const rawText = await c.req.text();
				if (rawText.trim()) {
					const parsed = z
						.object({ reason: z.string().trim().min(1).max(500).optional() })
						.safeParse(JSON.parse(rawText));
					if (!parsed.success) {
						return c.json({ error: parsed.error.message }, 400);
					}
					reason = parsed.data.reason;
				}
			} catch {
				return c.json({ error: "Invalid JSON body" }, 400);
			}

			const run = await c.env.RUN_DO.getByName(runId).cancelRun(reason);
			if (!run) {
				return c.json({ error: `Run ${runId} not found` }, 404);
			}

			let runnerCancel: { ok: boolean; rpcId: string; result?: string; error?: string } | undefined;
			if (run.runnerId) {
				try {
					runnerCancel = await c.env.FLEET_COORDINATOR.getByName("global").dispatchRpc({
						runnerId: run.runnerId,
						method: "acp.cancel",
						params: { runId, reason: reason ?? "cancelled_via_api" },
						timeoutMs: 5_000,
					});
				} catch {
					// Best-effort cancellation on runner
				}
			}

			await recordAuditLog(c.env, {
				projectId: run.projectId,
				actor: principal?.actor ?? "unknown",
				actorRole: principal?.role ?? "owner",
				action: "run.cancel",
				targetType: "run",
				targetId: runId,
				payload: { reason: reason ?? "cancelled_via_api", runnerId: run.runnerId ?? null },
			});

			return c.json({
				ok: true,
				run,
				...(runnerCancel ? { runnerCancel } : {}),
			});
		},
	);

	// ── Live Run SSE Endpoint ─────────────────────────────────────────────────────────────────

	app.get("/api/v1/runs/:runId/events", async (c) => {
		const denied = await requireHumanOrCi(c);
		if (denied) return denied;

		const runId = c.req.param("runId");
		return c.env.RUN_DO.getByName(runId).fetch(c.req.raw);
	});

	// ── OpenAPI 3.1 Document ──────────────────────────────────────────────────────────────────

	app.doc31("/openapi.json", {
		openapi: "3.1.0",
		info: {
			title: "Rusuban Cloud Control Plane API",
			version: "0.1.0",
			description: "MCP-Native Control Plane for Rusuban Cloud on Cloudflare Workers.",
		},
	});

	return app;
}
