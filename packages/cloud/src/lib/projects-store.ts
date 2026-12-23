import type { FeatureRecord, RcCampaignRecord } from "../durable-objects/project.js";
import type { CloudEnv, RunnerOs, SdlcPhase, Tier } from "../types/env.js";
import type { ProjectSummaryDto } from "./dashboard-adapter.js";

export function normalizeProjectSlug(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export async function listRegisteredProjects(env: CloudEnv): Promise<ProjectSummaryDto[]> {
	try {
		const res = await env.DB.prepare(
			"SELECT id, name, repo, default_branch FROM projects ORDER BY updated_at DESC",
		).all<{ id: string; name: string; repo: string; default_branch: string }>();
		return (res.results ?? []).map((r) => ({
			id: r.id,
			name: r.name,
			repo: r.repo,
			defaultBranch: r.default_branch || "main",
		}));
	} catch {
		return [];
	}
}

export async function registerProject(
	env: CloudEnv,
	input: { id: string; name: string; repo: string; defaultBranch?: string },
): Promise<ProjectSummaryDto> {
	const id = normalizeProjectSlug(input.id);
	if (!id) {
		throw new Error("Project id must contain at least one alphanumeric character");
	}
	const name = input.name.trim() || id;
	const repo = input.repo.trim();
	const defaultBranch = input.defaultBranch?.trim() || "main";
	const now = new Date().toISOString();

	await env.PROJECT_DO.getByName(id).initProject({ id, name, repo, defaultBranch });

	try {
		await env.DB.prepare(
			`INSERT INTO projects (id, name, repo, default_branch, config_json, created_at, updated_at)
			 VALUES (?, ?, ?, ?, '{}', ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = excluded.name,
			   repo = excluded.repo,
			   default_branch = excluded.default_branch,
			   updated_at = excluded.updated_at`,
		)
			.bind(id, name, repo, defaultBranch, now, now)
			.run();
	} catch {
		// Best-effort D1 sync when isolated unit tests run without migrations
	}

	return { id, name, repo, defaultBranch };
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
		expectedSha256?: Partial<Record<RunnerOs, string>>;
		bump?: "patch" | "minor" | "major";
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

	if (input.dispatchWorkflow !== false && validRepo && env.GITHUB_TOKEN) {
		try {
			const res = await fetch(
				`https://api.github.com/repos/${repo}/actions/workflows/prerelease.yml/dispatches`,
				{
					method: "POST",
					headers: {
						Accept: "application/vnd.github+json",
						Authorization: `Bearer ${env.GITHUB_TOKEN}`,
						"User-Agent": "rusuban-cloud",
						"X-GitHub-Api-Version": "2022-11-28",
					},
					body: JSON.stringify({
						ref: defaultBranch,
						inputs: input.bump ? { bump: input.bump } : {},
					}),
				},
			);
			if (res.status === 204 || res.ok) {
				workflowDispatched = true;
			} else {
				dispatchError = `GitHub dispatch HTTP ${res.status}`;
			}
		} catch (err) {
			dispatchError = err instanceof Error ? err.message : String(err);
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
