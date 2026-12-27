import {
	buildDemoNotificationChannels,
	buildDemoNotificationDeliveries,
	buildDemoOverview,
	maskWebhookUrl,
} from "../data/demoFixtures";
import type {
	AcpHarness,
	CutRcResponse,
	DashboardOverview,
	EnrollTokenResponse,
	FeaturePipelineItem,
	GitHubCatalogResponse,
	GitHubPluginStatus,
	NotificationChannelKind,
	NotificationDeliveryRecord,
	NotificationEventKind,
	ProjectAcpConfig,
	ProjectRcPolicy,
	ProjectSummary,
	PublicNotificationChannel,
	RcReleaseCampaign,
	RcTransferMode,
	RunnerOs,
	RunSummary,
	SdlcPhase,
	Tier,
	TrustMode,
	WorkflowMode,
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
	platform: string;
	reason: string;
	expiresAt?: string;
}

export interface RegisterProjectPayload {
	id: string;
	name: string;
	repo: string;
	defaultBranch?: string;
	workflowMode?: WorkflowMode;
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
	transferMode?: RcTransferMode;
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

export async function fetchGitHubPluginStatus(demoMode: boolean): Promise<GitHubPluginStatus> {
	const origin =
		typeof window !== "undefined" ? window.location.origin : "https://rusuban.example.com";
	if (demoMode) {
		return {
			provider: "github",
			capabilities: ["intent-source", "scm-ci"],
			authMode: "github-app",
			appIdConfigured: true,
			appSlug: "rusuban-cloud-demo",
			installUrl: "https://github.com/apps/rusuban-cloud-demo/installations/new",
			setupUrl: `${origin}/api/v1/plugins/github/setup`,
			webhookUrl: `${origin}/api/v1/webhooks/github`,
			installations: [{ id: 1, accountLogin: "example-org", accountType: "Organization" }],
		};
	}
	const res = await fetch("/api/v1/plugins/github/status", {
		headers: { Accept: "application/json" },
	});
	await throwIfNotOk(res);
	return (await res.json()) as GitHubPluginStatus;
}

export async function fetchGitHubCatalog(demoMode: boolean): Promise<GitHubCatalogResponse> {
	if (demoMode) {
		return {
			authMode: "github-app",
			appSlug: "rusuban-cloud-demo",
			allowedOwners: [],
			installUrl: "https://github.com/apps/rusuban-cloud-demo/installations/new",
			appSettingsUrl: "https://github.com/settings/apps/rusuban-cloud-demo/advanced",
			installations: [
				{
					id: 1,
					accountLogin: "example-org",
					accountType: "Organization",
					appSlug: "rusuban-cloud-demo",
					repositorySelection: "selected",
					htmlUrl: "https://github.com/organizations/example-org/settings/installations/1",
					repositories: [
						{
							id: 101,
							name: "desktop-app",
							fullName: "example-org/desktop-app",
							owner: "example-org",
							defaultBranch: "main",
							private: false,
							description: "Application desktop multi-OS",
							htmlUrl: "https://github.com/example-org/desktop-app",
							archived: false,
							installationId: 1,
							registeredProjectId: "sample-desktop",
							workflowMode: "release-train",
						},
						{
							id: 102,
							name: "cloud-portal",
							fullName: "example-org/cloud-portal",
							owner: "example-org",
							defaultBranch: "main",
							private: true,
							description: "Portail SaaS en livraison continue",
							htmlUrl: "https://github.com/example-org/cloud-portal",
							archived: false,
							installationId: 1,
							registeredProjectId: null,
							workflowMode: null,
						},
					],
				},
			],
		};
	}
	const res = await fetch("/api/v1/plugins/github/catalog", {
		headers: { Accept: "application/json" },
	});
	await throwIfNotOk(res);
	return (await res.json()) as GitHubCatalogResponse;
}

export async function updateRcPolicyApi(
	projectId: string,
	patch: Partial<ProjectRcPolicy>,
	demoMode: boolean,
): Promise<ProjectRcPolicy> {
	const fallback: ProjectRcPolicy = {
		mode: patch.mode ?? "balanced",
		maxCarryOverHops: patch.maxCarryOverHops ?? 3,
		globalInvalidatePaths: patch.globalInvalidatePaths ?? [],
		targets: patch.targets ?? ["macos", "windows", "linux"],
		targetRoots: patch.targetRoots ?? {},
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/rc/policy`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(patch),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as { policy?: ProjectRcPolicy };
	return data.policy ?? fallback;
}

export async function unregisterProjectApi(
	projectId: string,
	demoMode: boolean,
): Promise<{ ok: boolean }> {
	if (demoMode) {
		return { ok: true };
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
		method: "DELETE",
	});
	await throwIfNotOk(res);
	return { ok: true };
}

export async function syncProjectSourceApi(
	projectId: string,
	demoMode: boolean,
): Promise<{
	ok: boolean;
	prs: number;
	issues: number;
	merged7d: number;
	rulesLoaded: boolean;
	todoCount: number;
	error?: string;
}> {
	if (demoMode) {
		return { ok: true, prs: 4, issues: 2, merged7d: 2, rulesLoaded: true, todoCount: 1 };
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/sync`, {
		method: "POST",
	});
	await throwIfNotOk(res);
	return (await res.json()) as {
		ok: boolean;
		prs: number;
		issues: number;
		merged7d: number;
		rulesLoaded: boolean;
		todoCount: number;
		error?: string;
	};
}

export async function setMergeSwitchApi(
	projectId: string,
	armed: boolean,
	demoMode: boolean,
): Promise<{ armed: boolean; updatedBy: string; updatedAt: string }> {
	if (demoMode) {
		return { armed, updatedBy: "owner", updatedAt: new Date().toISOString() };
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/merge-switch`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ armed }),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as {
		mergeSwitch: { armed: boolean; updatedBy: string; updatedAt: string };
	};
	return data.mergeSwitch;
}

export async function mergePrApi(
	projectId: string,
	prNumber: number,
	headSha: string | undefined,
	demoMode: boolean,
): Promise<{ ok: boolean; sha?: string; message?: string }> {
	if (demoMode) {
		return { ok: true, sha: headSha, message: "Merged (demo)" };
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/prs/${prNumber}/merge`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ headSha }),
		},
	);
	await throwIfNotOk(res);
	return (await res.json()) as { ok: boolean; sha?: string; message?: string };
}

export async function importLocalJudgmentsApi(
	projectId: string,
	items: Record<string, unknown>,
	demoMode: boolean,
): Promise<{ importedItems: number; openedCards: number }> {
	if (demoMode) {
		return { importedItems: Object.keys(items).length, openedCards: 0 };
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/import-judgments`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ items }),
	});
	await throwIfNotOk(res);
	return (await res.json()) as { importedItems: number; openedCards: number };
}

export interface UpdateAcpConfigPayload {
	defaultHarness?: AcpHarness;
	defaultModel?: string | null;
	roleHarnesses?: Record<string, AcpHarness | null>;
	roleModels?: Record<string, string | null>;
	fallbackOrder?: AcpHarness[];
}

export async function updateProjectAcpConfigApi(
	projectId: string,
	patch: UpdateAcpConfigPayload,
	demoMode: boolean,
): Promise<ProjectAcpConfig> {
	if (demoMode) {
		return {
			defaultHarness: patch.defaultHarness ?? "claude",
			...(patch.defaultModel ? { defaultModel: patch.defaultModel } : {}),
			roleHarnesses: {},
			roleModels: {},
			fallbackOrder: patch.fallbackOrder ?? ["claude", "codex", "antigravity", "opencode"],
			featureOverrides: {},
		};
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/acp`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(patch),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as { config: ProjectAcpConfig };
	return data.config;
}

export async function setFeatureAcpOverrideApi(
	projectId: string,
	payload: {
		featureRef: string;
		harness?: AcpHarness | null;
		model?: string | null;
		clear?: boolean;
	},
	demoMode: boolean,
): Promise<ProjectAcpConfig> {
	if (demoMode) {
		return {
			defaultHarness: "claude",
			roleHarnesses: {},
			roleModels: {},
			fallbackOrder: ["claude", "codex", "antigravity", "opencode"],
			featureOverrides:
				payload.clear || !payload.harness
					? {}
					: {
							[payload.featureRef]: {
								harness: payload.harness,
								...(payload.model ? { model: payload.model } : {}),
							},
						},
		};
	}
	const res = await fetch(`/api/v1/projects/${encodeURIComponent(projectId)}/acp/intent`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as { config: ProjectAcpConfig };
	return data.config;
}

export interface CreateNotificationChannelPayload {
	name: string;
	kind: NotificationChannelKind;
	url: string;
	events: NotificationEventKind[];
	enabled?: boolean;
	secretHeader?: string;
}

export interface UpdateNotificationChannelPayload {
	name?: string;
	enabled?: boolean;
	events?: NotificationEventKind[];
	url?: string;
	secretHeader?: string;
}

export async function listNotificationChannels(
	projectId: string,
	demoMode: boolean,
): Promise<PublicNotificationChannel[]> {
	if (demoMode) {
		return buildDemoNotificationChannels(projectId);
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/notifications/channels`,
		{ headers: { Accept: "application/json" } },
	);
	await throwIfNotOk(res);
	const data = (await res.json()) as { channels?: PublicNotificationChannel[] };
	return Array.isArray(data.channels) ? data.channels : [];
}

export async function createNotificationChannel(
	projectId: string,
	payload: CreateNotificationChannelPayload,
	demoMode: boolean,
): Promise<PublicNotificationChannel> {
	const now = new Date().toISOString();
	const fallback: PublicNotificationChannel = {
		id: `ch_${Math.random().toString(36).slice(2, 10)}`,
		projectId,
		name: payload.name.trim(),
		kind: payload.kind,
		maskedUrl: maskWebhookUrl(payload.url),
		hasSecret: Boolean(payload.secretHeader?.trim()),
		events: payload.events,
		enabled: payload.enabled ?? true,
		createdAt: now,
		updatedAt: now,
	};
	if (demoMode) {
		return fallback;
	}
	const body: CreateNotificationChannelPayload = {
		name: payload.name.trim(),
		kind: payload.kind,
		url: payload.url.trim(),
		events: payload.events,
		...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
		...(payload.secretHeader?.trim() ? { secretHeader: payload.secretHeader.trim() } : {}),
	};
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/notifications/channels`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
	);
	await throwIfNotOk(res);
	const data = (await res.json()) as { channel?: PublicNotificationChannel };
	return data.channel ?? fallback;
}

export async function updateNotificationChannel(
	projectId: string,
	channelId: string,
	payload: UpdateNotificationChannelPayload,
	demoMode: boolean,
	current?: PublicNotificationChannel,
): Promise<PublicNotificationChannel> {
	const now = new Date().toISOString();
	const fallback: PublicNotificationChannel = {
		id: channelId,
		projectId,
		name: payload.name?.trim() ?? current?.name ?? channelId,
		kind: current?.kind ?? "webhook",
		maskedUrl: payload.url ? maskWebhookUrl(payload.url) : (current?.maskedUrl ?? "https://••••"),
		hasSecret:
			payload.secretHeader !== undefined
				? Boolean(payload.secretHeader.trim())
				: (current?.hasSecret ?? false),
		events: payload.events ?? current?.events ?? [],
		enabled: payload.enabled ?? current?.enabled ?? true,
		createdAt: current?.createdAt ?? now,
		updatedAt: now,
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/notifications/channels/${encodeURIComponent(channelId)}`,
		{
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		},
	);
	await throwIfNotOk(res);
	const data = (await res.json()) as { channel?: PublicNotificationChannel };
	return data.channel ?? fallback;
}

export async function deleteNotificationChannel(
	projectId: string,
	channelId: string,
	demoMode: boolean,
): Promise<{ ok: true }> {
	if (demoMode) {
		return { ok: true };
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/notifications/channels/${encodeURIComponent(channelId)}`,
		{ method: "DELETE" },
	);
	await throwIfNotOk(res);
	return { ok: true };
}

export async function testNotificationChannel(
	projectId: string,
	channelId: string,
	demoMode: boolean,
	channelMeta?: Pick<PublicNotificationChannel, "name" | "kind">,
): Promise<NotificationDeliveryRecord> {
	const now = new Date().toISOString();
	const fallback: NotificationDeliveryRecord = {
		id: `del_${Math.random().toString(36).slice(2, 10)}`,
		projectId,
		channelId,
		channelName: channelMeta?.name ?? channelId,
		kind: channelMeta?.kind ?? "webhook",
		eventType: "run.completed",
		title: "Test de notification Rusuban Cloud",
		status: "sent",
		httpStatus: 200,
		createdAt: now,
	};
	if (demoMode) {
		return fallback;
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/notifications/channels/${encodeURIComponent(channelId)}/test`,
		{ method: "POST" },
	);
	await throwIfNotOk(res);
	const data = (await res.json()) as { delivery?: NotificationDeliveryRecord };
	return data.delivery ?? fallback;
}

export async function listNotificationDeliveries(
	projectId: string,
	demoMode: boolean,
): Promise<NotificationDeliveryRecord[]> {
	if (demoMode) {
		return buildDemoNotificationDeliveries(projectId);
	}
	const res = await fetch(
		`/api/v1/projects/${encodeURIComponent(projectId)}/notifications/deliveries`,
		{ headers: { Accept: "application/json" } },
	);
	await throwIfNotOk(res);
	const data = (await res.json()) as { deliveries?: NotificationDeliveryRecord[] };
	return Array.isArray(data.deliveries) ? data.deliveries : [];
}

export interface CancelRunPayload {
	reason?: string;
}

export async function cancelRun(
	runId: string,
	payload: CancelRunPayload,
	demoMode: boolean,
	fallbackRun?: Partial<RunSummary>,
): Promise<{ ok: true; run: RunSummary }> {
	const now = new Date().toISOString();
	const fallback: RunSummary = {
		id: runId,
		projectId: fallbackRun?.projectId ?? "openscreen",
		featureRef: fallbackRun?.featureRef ?? "",
		runnerId: fallbackRun?.runnerId,
		engine: fallbackRun?.engine ?? "acp",
		title: fallbackRun?.title ?? runId,
		status: "cancelled",
		satisfactionScore: fallbackRun?.satisfactionScore,
		durationSec: fallbackRun?.durationSec ?? 0,
		summary: {
			...(fallbackRun?.summary ?? {}),
			...(payload.reason ? { cancelReason: payload.reason } : {}),
		},
		startedAt: fallbackRun?.startedAt ?? now,
		finishedAt: now,
	};
	if (demoMode) {
		return { ok: true, run: fallback };
	}
	const res = await fetch(`/api/v1/runs/${encodeURIComponent(runId)}/cancel`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload.reason ? { reason: payload.reason } : {}),
	});
	await throwIfNotOk(res);
	const data = (await res.json()) as { ok?: boolean; run?: RunSummary };
	return { ok: true, run: data.run ?? fallback };
}
