import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
	resolveUploadSigningSecret,
	signUploadToken,
	verifyGitHubWebhookSignature,
} from "../lib/crypto.js";
import { buildLiveDashboardOverview } from "../lib/dashboard-adapter.js";
import {
	createProjectFeature,
	cutProjectRc,
	ensureProjectInD1,
	listRegisteredProjects,
	registerProject,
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
import type { AuthPrincipal, CloudEnv, RunnerOs } from "../types/env.js";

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

			const [meta, features, cards, runners, campaigns, rawBundles] = await Promise.all([
				projectStub.getProjectMeta(),
				projectStub.listFeatures(),
				projectStub.listCards(),
				fleetStub.listRunners(),
				projectStub.listRcCampaigns(),
				projectStub.listEvidenceBundles(releaseQuery),
			]);

			const d1Match = registeredProjects.find((p) => p.id === projectId);
			const projectSummary = meta ??
				d1Match ?? {
					id: projectId,
					name: projectId,
					repo: "",
					defaultBranch: "main",
				};

			const projects = registeredProjects.some((p) => p.id === projectSummary.id)
				? registeredProjects.map((p) => (p.id === projectSummary.id ? projectSummary : p))
				: [projectSummary, ...registeredProjects];

			const activeReleaseTag = releaseQuery || campaigns[0]?.tag || "";

			return c.json(
				buildLiveDashboardOverview({
					project: projectSummary,
					projects,
					features,
					cards,
					runners,
					campaigns,
					rawBundles,
					activeReleaseTag,
				}),
			);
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
								platform: z.enum(["macos", "windows", "linux"]),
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
				expectedSha256: body.expectedSha256 as Partial<Record<RunnerOs, string>>,
				changedFiles: body.changedFiles,
				prevTag: body.prevTag,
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
			const projectId = repoObj?.name || "default";

			if (event === "check_suite" || event === "workflow_run") {
				const ref = (payload.workflow_run as { head_branch?: string } | undefined)?.head_branch;
				const conclusion = (payload.workflow_run as { conclusion?: string } | undefined)
					?.conclusion;
				if (ref && conclusion) {
					await c.env.PROJECT_DO.getByName(projectId).markFeatureChecks(ref, {
						ciGreen: conclusion === "success",
					});
				}
			}

			await recordAuditLog(c.env, {
				projectId,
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
