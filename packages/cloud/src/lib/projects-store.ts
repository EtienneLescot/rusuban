import type {
	FeatureRecord,
	RcCampaignRecord,
	RcTransferMode,
} from "../durable-objects/project.js";
import type { CloudEnv, SdlcPhase, Tier, WorkflowMode } from "../types/env.js";
import type { DashboardRunSummaryDto, ProjectSummaryDto } from "./dashboard-adapter.js";
import { createGitHubPluginFromEnv } from "./github-runtime.js";

export function normalizeProjectSlug(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export async function listProjectRuns(
	env: CloudEnv,
	projectId: string,
	limit = 50,
): Promise<DashboardRunSummaryDto[]> {
	const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit || 50)));
	try {
		const res = await env.DB.prepare(
			`SELECT id, project_id, feature_ref, runner_id, engine, title, status, satisfaction_score, duration_sec, summary_json, started_at, finished_at
			 FROM runs
			 WHERE project_id = ?
			 ORDER BY started_at DESC
			 LIMIT ?`,
		)
			.bind(projectId, clampedLimit)
			.all<{
				id: string;
				project_id: string;
				feature_ref: string;
				runner_id: string | null;
				engine: DashboardRunSummaryDto["engine"];
				title: string;
				status: DashboardRunSummaryDto["status"];
				satisfaction_score: number | null;
				duration_sec: number;
				summary_json: string | null;
				started_at: string;
				finished_at: string | null;
			}>();
		return (res.results ?? []).map((r) => {
			let summary: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(r.summary_json ?? "{}") as Record<string, unknown>;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					summary = parsed;
				}
			} catch {
				summary = {};
			}
			return {
				id: r.id,
				projectId: r.project_id,
				featureRef: r.feature_ref,
				...(r.runner_id ? { runnerId: r.runner_id } : {}),
				engine: r.engine,
				title: r.title,
				status: r.status,
				...(r.satisfaction_score !== null ? { satisfactionScore: r.satisfaction_score } : {}),
				durationSec: r.duration_sec,
				summary,
				startedAt: r.started_at,
				...(r.finished_at ? { finishedAt: r.finished_at } : {}),
			};
		});
	} catch {
		return [];
	}
}

export async function listRegisteredProjects(env: CloudEnv): Promise<ProjectSummaryDto[]> {
	try {
		const res = await env.DB.prepare(
			"SELECT id, name, repo, default_branch, config_json FROM projects ORDER BY updated_at DESC",
		).all<{
			id: string;
			name: string;
			repo: string;
			default_branch: string;
			config_json?: string;
		}>();
		return (res.results ?? []).map((r) => {
			let workflowMode: WorkflowMode = "release-train";
			try {
				const parsed = JSON.parse(r.config_json ?? "{}") as { workflowMode?: string };
				if (parsed.workflowMode === "continuous") workflowMode = "continuous";
			} catch {
				// default
			}
			return {
				id: r.id,
				name: r.name,
				repo: r.repo,
				defaultBranch: r.default_branch || "main",
				workflowMode,
			};
		});
	} catch {
		return [];
	}
}

export async function registerProject(
	env: CloudEnv,
	input: {
		id: string;
		name: string;
		repo: string;
		defaultBranch?: string;
		workflowMode?: WorkflowMode;
		parityRef?: string;
	},
): Promise<ProjectSummaryDto> {
	const id = normalizeProjectSlug(input.id);
	if (!id) {
		throw new Error("Project id must contain at least one alphanumeric character");
	}
	const name = input.name.trim() || id;
	const repo = input.repo.trim();
	const defaultBranch = input.defaultBranch?.trim() || "main";
	const workflowMode: WorkflowMode =
		input.workflowMode === "continuous" ? "continuous" : "release-train";
	const now = new Date().toISOString();

	await env.PROJECT_DO.getByName(id).initProject({
		id,
		name,
		repo,
		defaultBranch,
		workflowMode,
		...(input.parityRef !== undefined ? { parityRef: input.parityRef } : {}),
	});

	try {
		await env.DB.prepare(
			`INSERT INTO projects (id, name, repo, default_branch, config_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = excluded.name,
			   repo = excluded.repo,
			   default_branch = excluded.default_branch,
			   config_json = excluded.config_json,
			   updated_at = excluded.updated_at`,
		)
			.bind(id, name, repo, defaultBranch, JSON.stringify({ workflowMode }), now, now)
			.run();
	} catch {
		// Best-effort D1 sync when isolated unit tests run without migrations
	}

	return { id, name, repo, defaultBranch, workflowMode };
}

export async function unregisterProject(
	env: CloudEnv,
	projectId: string,
): Promise<{ deleted: boolean }> {
	const id = normalizeProjectSlug(projectId);
	if (!id) return { deleted: false };
	try {
		const res = await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id).run();
		return { deleted: (res.meta?.changes ?? 0) > 0 };
	} catch {
		return { deleted: false };
	}
}

export async function ensureProjectInD1(
	env: CloudEnv,
	projectId: string,
	fallback?: Partial<ProjectSummaryDto>,
): Promise<void> {
	try {
		const meta = await env.PROJECT_DO.getByName(projectId).getProjectMeta();
		const now = new Date().toISOString();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO projects (id, name, repo, default_branch, config_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, '{}', ?, ?)`,
		)
			.bind(
				projectId,
				meta?.name || fallback?.name || projectId,
				meta?.repo || fallback?.repo || "",
				meta?.defaultBranch || fallback?.defaultBranch || "main",
				now,
				now,
			)
			.run();
	} catch {
		// Best-effort D1 sync
	}
}

export async function createProjectFeature(
	env: CloudEnv,
	input: {
		projectId: string;
		id?: string;
		ref: string;
		title: string;
		tier: Tier;
		phase?: SdlcPhase;
		ownerAgent: string;
		branch?: string;
		summary?: string;
		rcTag?: string;
	},
): Promise<FeatureRecord> {
	const ref = input.ref.trim();
	const title = input.title.trim();
	if (!ref || !title) {
		throw new Error("Both feature ref and title are required");
	}
	const stub = env.PROJECT_DO.getByName(input.projectId);
	const existing = input.id?.trim() ? null : await stub.getFeature(ref);
	const id = input.id?.trim() || existing?.id || `feat_${crypto.randomUUID().slice(0, 8)}`;

	const feature = await stub.upsertFeature({
		id,
		ref,
		title,
		tier: input.tier,
		phase: input.phase ?? "discovery",
		ownerAgent: input.ownerAgent,
		branch: input.branch?.trim() ?? "",
		summary: input.summary?.trim() ?? "",
		rcTag: input.rcTag?.trim() || undefined,
	});

	await ensureProjectInD1(env, input.projectId);
	try {
		await env.DB.prepare(
			`INSERT INTO features (id, project_id, ref, title, tier, phase, owner_agent, branch, summary, gates_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(project_id, ref) DO UPDATE SET
			   title = excluded.title,
			   tier = excluded.tier,
			   phase = excluded.phase,
			   owner_agent = excluded.owner_agent,
			   branch = excluded.branch,
			   summary = excluded.summary,
			   gates_json = excluded.gates_json,
			   updated_at = excluded.updated_at`,
		)
			.bind(
				feature.id,
				input.projectId,
				feature.ref,
				feature.title,
				feature.tier,
				feature.phase,
				feature.ownerAgent,
				feature.branch,
				feature.summary,
				JSON.stringify(feature.gates),
				feature.createdAt,
				feature.updatedAt,
			)
			.run();
	} catch {
		// Best-effort D1 sync
	}

	return feature;
}

export interface CutRcResult {
	campaign: RcCampaignRecord;
	repo: string;
	workflowDispatched: boolean;
	dispatchError?: string;
	githubWorkflowUrl: string;
	promoteWorkflowUrl: string;
	ghCommand: string;
}

export async function cutProjectRc(
	env: CloudEnv,
	input: {
		projectId: string;
		tag: string;
		commitSha?: string;
		prevTag?: string;
		changedFiles?: string[];
		expectedSha256?: Record<string, string>;
		bump?: "patch" | "minor" | "major";
		transferMode?: RcTransferMode;
		dispatchWorkflow?: boolean;
	},
): Promise<CutRcResult> {
	const stub = env.PROJECT_DO.getByName(input.projectId);
	const meta = await stub.getProjectMeta();
	const repo = meta?.repo?.trim() ?? "";
	const defaultBranch = meta?.defaultBranch?.trim() || "main";

	const campaign = await stub.startRcCampaign({
		projectId: input.projectId,
		tag: input.tag.trim(),
		commitSha: input.commitSha?.trim() || "pending-ci",
		expectedSha256: input.expectedSha256 ?? {},
		changedFiles: input.changedFiles ?? [],
		prevTag: input.prevTag?.trim() || undefined,
		policyMode: input.transferMode,
	});

	await ensureProjectInD1(env, input.projectId);

	const validRepo = /^[^/\s]+\/[^/\s]+$/.test(repo);
	const githubWorkflowUrl = validRepo
		? `https://github.com/${repo}/actions/workflows/prerelease.yml`
		: "";
	const promoteWorkflowUrl = validRepo
		? `https://github.com/${repo}/actions/workflows/promote.yml`
		: "";
	const ghCommand = validRepo
		? `gh workflow run prerelease.yml --repo ${repo}${input.bump ? ` -f bump=${input.bump}` : ""}`
		: `gh workflow run prerelease.yml${input.bump ? ` -f bump=${input.bump}` : ""}`;

	let workflowDispatched = false;
	let dispatchError: string | undefined;

	const ghPlugin = createGitHubPluginFromEnv(env);
	if (input.dispatchWorkflow !== false && validRepo && ghPlugin.auth.mode !== "unconfigured") {
		const res = await ghPlugin.dispatchReleaseWorkflow({
			repo,
			workflowFile: "prerelease.yml",
			ref: defaultBranch,
			inputs: input.bump ? { bump: input.bump } : {},
		});
		workflowDispatched = res.dispatched;
		if (!res.dispatched && res.error) {
			dispatchError = res.error;
		}
	}

	return {
		campaign,
		repo,
		workflowDispatched,
		...(dispatchError ? { dispatchError } : {}),
		githubWorkflowUrl,
		promoteWorkflowUrl,
		ghCommand,
	};
}
