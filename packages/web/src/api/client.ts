import { buildDemoOverview } from "../data/demoFixtures";
import type {
	CutRcResponse,
	DashboardOverview,
	EnrollTokenResponse,
	FeaturePipelineItem,
	ProjectSummary,
	RcReleaseCampaign,
	RunnerOs,
	SdlcPhase,
	Tier,
	TrustMode,
} from "../types/factory";

export interface AnswerCardPayload {
	decision: "approve" | "reject" | "custom";
	optionId?: string;
	note?: string;
}

export interface CreateEnrollTokenPayload {
	os: RunnerOs;
	trust: TrustMode;
	name?: string;
}

export interface GrantWaiverPayload {
	scenarioId: string;
	platform: RunnerOs;
	reason: string;
	expiresAt?: string;
}

export interface RegisterProjectPayload {
	id: string;
	name: string;
	repo: string;
	defaultBranch?: string;
}

export interface CreateFeaturePayload {
	ref: string;
	title: string;
	tier: Tier;
	phase?: SdlcPhase;
	branch?: string;
	summary?: string;
	rcTag?: string;
}

export interface CutRcPayload {
	tag: string;
	commitSha?: string;
	prevTag?: string;
	bump?: "patch" | "minor" | "major";
	dispatchWorkflow?: boolean;
}

export function isDemoQueryEnabled(): boolean {
	if (typeof window === "undefined") return false;
	const params = new URLSearchParams(window.location.search);
	return params.get("demo") === "1" || params.get("demo") === "true";
}

export function buildBootstrapCommand(
	os: RunnerOs,
	token: string,
	trust: TrustMode,
	origin = typeof window !== "undefined" ? window.location.origin : "https://rusuban.example.com",
): string {
	if (os === "macos") {
		return `curl -fsSL ${origin}/bootstrap/macos-qa.sh | sudo bash -s -- --token ${token} --trust ${trust} --cloud ${origin}`;
	}
	if (os === "linux") {
		return `curl -fsSL ${origin}/bootstrap/linux-qa.sh | sudo bash -s -- --token ${token} --trust ${trust} --cloud ${origin}`;
	}
	return `powershell -ExecutionPolicy Bypass -Command "iex (irm '${origin}/bootstrap/windows-qa.ps1'); Install-RusubanRunner -Token '${token}' -Trust '${trust}' -Cloud '${origin}'"`;
}

export async function fetchDashboardOverview(
	project?: string,
	releaseTag?: string,
	forceDemo = isDemoQueryEnabled(),
): Promise<DashboardOverview> {
	if (forceDemo) {
		return buildDemoOverview(project, releaseTag);
	}
	try {
		const params = new URLSearchParams();
		if (project) params.set("project", project);
		if (releaseTag) params.set("release", releaseTag);
		const qs = params.toString();
		const url = qs ? `/api/v1/dashboard/overview?${qs}` : "/api/v1/dashboard/overview";
		const res = await fetch(url, {
			headers: { Accept: "application/json" },
		});
		if (!res.ok) {
			return buildDemoOverview(project, releaseTag);
		}
		const data = (await res.json()) as DashboardOverview;
		if (!data || !Array.isArray(data.features) || !Array.isArray(data.runners)) {
			return buildDemoOverview(project, releaseTag);
		}
		return { ...data, mode: "live" };
	} catch {
		return buildDemoOverview(project, releaseTag);
	}
}

async function throwIfNotOk(res: Response): Promise<void> {
	if (res.ok) return;
	let detail = "";
	try {
		const body = (await res.json()) as { error?: string; message?: string };
		detail = body.error ?? body.message ?? "";
	} catch {
		// ignore non-json body
	}
	throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`);
}

export async function answerDecisionCard(
	cardId: string,
	payload: AnswerCardPayload,
	demoMode: boolean,
): Promise<{ ok: boolean; demoFallback: boolean }> {
	if (demoMode) {
		return { ok: true, demoFallback: true };
	}
	const res = await fetch(`/api/v1/cards/${encodeURIComponent(cardId)}/answer`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	await throwIfNotOk(res);
	return { ok: true, demoFallback: false };
}

export async function createEnrollToken(
	payload: CreateEnrollTokenPayload,
	demoMode: boolean,
): Promise<EnrollTokenResponse> {
	const fallbackToken = `rsb_enr_${payload.os}_${Math.random().toString(36).slice(2, 10)}`;
	const origin =
		typeof window !== "undefined" ? window.location.origin : "https://rusuban.example.com";
	const fallback: EnrollTokenResponse = {
		token: fallbackToken,
		expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
		os: payload.os,
		trust: payload.trust,
		command: buildBootstrapCommand(payload.os, fallbackToken, payload.trust, origin),
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch("/api/v1/fleet/enroll-tokens", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as Partial<EnrollTokenResponse>;
	if (!data.token) {
		throw new Error("Réponse invalide : jeton manquant");
	}
	return {
		token: data.token,
		expiresAt: data.expiresAt ?? fallback.expiresAt,
		os: data.os ?? payload.os,
		trust: data.trust ?? payload.trust,
		command: data.command ?? buildBootstrapCommand(payload.os, data.token, payload.trust, origin),
	};
}

export async function releaseRunnerLease(
	runnerId: string,
	demoMode: boolean,
): Promise<{ ok: boolean }> {
	if (demoMode) {
		return { ok: true };
	}
	const res = await fetch(`/api/v1/fleet/runners/${encodeURIComponent(runnerId)}/release`, {
		method: "POST",
	});
	await throwIfNotOk(res);
	return { ok: true };
}

export async function fetchReleaseGate(
	project: string,
	tag: string,
	demoMode: boolean,
): Promise<RcReleaseCampaign | null> {
	if (demoMode) {
		const demo = buildDemoOverview(project, tag);
		return demo.releases.find((r) => r.tag === tag) ?? null;
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(project)}/releases/${encodeURIComponent(tag)}/gate`,
	);
	await throwIfNotOk(res);
	return (await res.json()) as RcReleaseCampaign;
}

export async function grantWaiver(
	project: string,
	tag: string,
	payload: GrantWaiverPayload,
	demoMode: boolean,
): Promise<{ ok: boolean }> {
	if (demoMode) {
		return { ok: true };
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(project)}/releases/${encodeURIComponent(tag)}/waivers`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		},
	);
	await throwIfNotOk(res);
	return { ok: true };
}

export async function registerProjectApi(
	payload: RegisterProjectPayload,
	demoMode: boolean,
): Promise<ProjectSummary> {
	const cleanId = payload.id
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const fallback: ProjectSummary = {
		id: cleanId || "project",
		name: payload.name.trim() || cleanId || "Projet",
		repo: payload.repo.trim(),
		defaultBranch: payload.defaultBranch?.trim() || "main",
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch("/api/v1/projects", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as { project?: ProjectSummary };
	return data.project ?? fallback;
}

export async function createFeatureApi(
	projectId: string,
	payload: CreateFeaturePayload,
	demoMode: boolean,
): Promise<FeaturePipelineItem> {
	const now = new Date().toISOString();
	const fallback: FeaturePipelineItem = {
		id: `feat_${Math.random().toString(36).slice(2, 10)}`,
		ref: payload.ref.trim(),
		title: payload.title.trim(),
		tier: payload.tier,
		phase: payload.phase ?? "discovery",
		ownerAgent: "owner",
		branch: payload.branch?.trim() ?? "",
		summary: payload.summary?.trim() ?? "",
		rcTag: payload.rcTag?.trim() || undefined,
		updatedAt: now,
		gates: [],
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/features`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as { feature?: FeaturePipelineItem };
	return data.feature ?? fallback;
}

export async function cutReleaseCandidateApi(
	projectId: string,
	projectRepo: string,
	payload: CutRcPayload,
	demoMode: boolean,
): Promise<CutRcResponse> {
	const validRepo = /^[^/\s]+\/[^/\s]+$/.test(projectRepo);
	const fallbackCampaign: RcReleaseCampaign = {
		tag: payload.tag.trim(),
		project: projectId,
		commitSha: payload.commitSha?.trim() || "pending-ci",
		verdict: "NEEDS_OWNER_DECISION",
		blockingReasons: [],
		githubIssueNumber: 0,
		githubIssueUrl: "",
		createdAt: new Date().toISOString(),
		expectedSha256: { macos: "", linux: "", windows: "" },
		counts: {
			p0Passed: 0,
			p0Total: 0,
			carriedOver: 0,
			stale: 0,
			waived: 0,
			failed: 0,
		},
		scenarios: [],
	};
	const fallback: CutRcResponse = {
		campaign: fallbackCampaign,
		repo: projectRepo,
		workflowDispatched: false,
		githubWorkflowUrl: validRepo
			? `https://github.com/${projectRepo}/actions/workflows/prerelease.yml`
			: "",
		promoteWorkflowUrl: validRepo
			? `https://github.com/${projectRepo}/actions/workflows/promote.yml`
			: "",
		ghCommand: validRepo
			? `gh workflow run prerelease.yml --repo ${projectRepo}${payload.bump ? ` -f bump=${payload.bump}` : ""}`
			: `gh workflow run prerelease.yml${payload.bump ? ` -f bump=${payload.bump}` : ""}`,
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/rc/cut`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as Partial<CutRcResponse>;
	return {
		campaign: data.campaign ?? fallbackCampaign,
		repo: data.repo ?? projectRepo,
		workflowDispatched: Boolean(data.workflowDispatched),
		dispatchError: data.dispatchError,
		githubWorkflowUrl: data.githubWorkflowUrl ?? fallback.githubWorkflowUrl,
		promoteWorkflowUrl: data.promoteWorkflowUrl ?? fallback.promoteWorkflowUrl,
		ghCommand: data.ghCommand ?? fallback.ghCommand,
	};
}
