import type { IntentOrigin, RepoRulesBundle } from "@rusuban/protocol";
import type { MaintainerGateResult, TriagedIntent } from "@rusuban/triage";
import type {
	DecisionCardRecord,
	EvidenceBundleRecord,
	FeatureRecord,
	ProjectAcpConfigRecord,
	ProjectRcPolicy,
	RcCampaignRecord,
	RcScenarioCell,
} from "../durable-objects/project.js";
import type { RunnerOs, WorkflowMode } from "../types/env.js";

const PLATFORM_ORDER: readonly RunnerOs[] = ["macos", "linux", "windows"];

export interface ProjectSummaryDto {
	id: string;
	name: string;
	repo: string;
	defaultBranch: string;
	workflowMode?: WorkflowMode;
}

export interface DashboardRunSummaryDto {
	id: string;
	projectId: string;
	featureRef: string;
	runnerId?: string;
	engine: "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";
	title: string;
	status: "queued" | "running" | "PASS" | "WARN" | "FAIL" | "STALLED" | "cancelled";
	satisfactionScore?: number;
	durationSec: number;
	summary?: Record<string, unknown>;
	startedAt: string;
	finishedAt?: string;
}

export interface MaintainerOverviewDto {
	workflowMode: WorkflowMode;
	mergeSwitch: { armed: boolean; updatedBy: string; updatedAt: string };
	githubAuthMode: "github-app" | "token" | "unconfigured";
	githubAppSlug?: string;
	syncedAt: string | null;
	rules: RepoRulesBundle | null;
	stats: {
		openPrs: number;
		openIssues: number;
		merged7d: number;
		judgmentsStored: number;
		todoCount: number;
	};
}

export interface GroupedPlatformEvidenceDto {
	platform: RunnerOs;
	runnerName: string;
	osLabel: string;
	hasEvidence: boolean;
	sourceBundleId?: string;
	binarySha256: string;
	expectedSha256: string;
	sha256Verified: boolean;
	videoUrl: string;
	contactSheetUrl: string;
	screenshots: Array<{
		id: string;
		label: string;
		url: string;
		timestampSec: number;
	}>;
	metrics: {
		codec: string;
		resolution: string;
		fps: number;
		durationSec: number;
		ssimAvg: number;
		ssimMin: number;
		maxFrozenFrameRun: number;
		decodeExitCode: number;
		monotonicTimecode: boolean;
		cpuPeakPct: number;
		ramPeakMb: number;
	};
}

export interface GroupedEvidenceBundleDto {
	id: string;
	sourceBundleIds: string[];
	scenarioId: string;
	title: string;
	featureRef: string;
	releaseTag: string;
	createdAt: string;
	platforms: Record<RunnerOs, GroupedPlatformEvidenceDto>;
}

export interface E2eRunDto {
	id: string;
	engine: "dev-probe" | "e2e-computer-use";
	title: string;
	featureRef: string;
	releaseTag: string;
	platform: RunnerOs;
	runnerName: string;
	status: "PASS" | "WARN" | "FAIL";
	satisfactionScore: number;
	durationSec: number;
	createdAt: string;
	evidenceBundleId: string;
	mechanicalChecks: {
		frozenFrameRuns: number;
		blackFrames: number;
		decodeExitCode: number;
		monotonicTimecode: boolean;
		audioTrackPresent: boolean;
	};
	defects: Array<{
		id: string;
		timestampSec: number;
		timestampLabel: string;
		severity: "critical" | "major" | "minor";
		summary: string;
		evidenceBundleId: string;
	}>;
}

export interface RefractSummaryDto {
	runId: string;
	commitSha: string;
	executedAt: string;
	states: Array<{
		id: string;
		group: string;
		surface: string;
		status: "PASS" | "DRIFT" | "FAIL";
		diffRatio: number;
		baselineLabel: string;
		candidateLabel: string;
		message: string;
	}>;
	invariants: Array<{
		id: string;
		name: string;
		file: string;
		status: "PASS" | "FAIL";
		detail: string;
	}>;
	contracts: {
		totalContracts: number;
		cleanContracts: number;
		brokenContracts: number;
		diffCoreSummary: string;
		changedFiles: string[];
	};
}

function readNum(obj: Record<string, unknown>, keys: string[], fallback: number): number {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return fallback;
}

function readStr(obj: Record<string, unknown>, keys: string[], fallback: string): string {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "string" && v.trim()) return v;
	}
	return fallback;
}

function readBool(obj: Record<string, unknown>, keys: string[], fallback: boolean): boolean {
	for (const k of keys) {
		const v = obj[k];
		if (typeof v === "boolean") return v;
	}
	return fallback;
}

function emptyPlatformEvidence(platform: RunnerOs): GroupedPlatformEvidenceDto {
	return {
		platform,
		runnerName: "Non exécuté",
		osLabel: "En attente de preuve",
		hasEvidence: false,
		binarySha256: "",
		expectedSha256: "",
		sha256Verified: false,
		videoUrl: "",
		contactSheetUrl: "",
		screenshots: [],
		metrics: {
			codec: "—",
			resolution: "—",
			fps: 0,
			durationSec: 0,
			ssimAvg: 0,
			ssimMin: 0,
			maxFrozenFrameRun: 0,
			decodeExitCode: 0,
			monotonicTimecode: true,
			cpuPeakPct: 0,
			ramPeakMb: 0,
		},
	};
}

function toPlatformEvidence(record: EvidenceBundleRecord): GroupedPlatformEvidenceDto {
	const mc = record.mechanicalChecks ?? {};
	const videoArt = record.artifacts.find((a) => a.kind === "video");
	const sheetArt = record.artifacts.find((a) => a.kind === "contact-sheet");
	const screenshots = record.artifacts
		.filter((a) => a.kind === "screenshot")
		.map((a, idx) => ({
			id: `${record.id}-shot-${idx}`,
			label: a.label?.trim() || `Capture ${idx + 1}`,
			url: a.mediaUrl,
			timestampSec: typeof a.timestampSec === "number" ? a.timestampSec : 0,
		}));

	return {
		platform: record.platform,
		runnerName: record.runnerName || `runner-${record.platform}`,
		osLabel: readStr(mc, ["osLabel", "osVersion"], record.engine),
		hasEvidence: true,
		sourceBundleId: record.id,
		binarySha256: record.binarySha256,
		expectedSha256: record.expectedSha256,
		sha256Verified: record.sha256Verified,
		videoUrl: videoArt?.mediaUrl ?? "",
		contactSheetUrl: sheetArt?.mediaUrl ?? "",
		screenshots,
		metrics: {
			codec: readStr(mc, ["codec"], videoArt ? "H.264" : screenshots.length > 0 ? "PNG" : "—"),
			resolution: readStr(mc, ["resolution"], "—"),
			fps: readNum(mc, ["fps"], videoArt ? 60 : 0),
			durationSec: record.durationSec,
			ssimAvg: readNum(mc, ["ssimAvg", "ssim_avg"], record.passed ? 1 : 0),
			ssimMin: readNum(mc, ["ssimMin", "ssim_min"], record.passed ? 1 : 0),
			maxFrozenFrameRun: readNum(mc, ["maxFrozenFrameRun", "frozenFrameRuns"], 0),
			decodeExitCode: readNum(mc, ["decodeExitCode"], record.passed ? 0 : 1),
			monotonicTimecode: readBool(mc, ["monotonicTimecode"], true),
			cpuPeakPct: readNum(mc, ["cpuPeakPct"], 0),
			ramPeakMb: readNum(mc, ["ramPeakMb"], 0),
		},
	};
}

export function makeGroupedBundleId(releaseTag: string, scenarioId: string): string {
	return releaseTag ? `ev:${releaseTag}:${scenarioId}` : `ev:${scenarioId}`;
}

/**
 * Groups flat per-platform ProjectDO evidence rows by (releaseTag, scenarioId) into
 * 3-OS side-by-side bundles expected by `@rusuban/web`.
 */
export function groupEvidenceBundlesForDashboard(
	rawBundles: EvidenceBundleRecord[],
): GroupedEvidenceBundleDto[] {
	const groups = new Map<
		string,
		{
			id: string;
			scenarioId: string;
			title: string;
			featureRef: string;
			releaseTag: string;
			createdAt: string;
			sourceBundleIds: string[];
			byPlatform: Partial<Record<RunnerOs, EvidenceBundleRecord>>;
		}
	>();

	for (const rec of rawBundles) {
		const key = `${rec.releaseTag || ""}::${rec.scenarioId}`;
		let entry = groups.get(key);
		if (!entry) {
			entry = {
				id: makeGroupedBundleId(rec.releaseTag, rec.scenarioId),
				scenarioId: rec.scenarioId,
				title: rec.title || rec.scenarioId,
				featureRef: rec.featureRef || "",
				releaseTag: rec.releaseTag || "",
				createdAt: rec.createdAt,
				sourceBundleIds: [],
				byPlatform: {},
			};
			groups.set(key, entry);
		}
		entry.sourceBundleIds.push(rec.id);
		if (!entry.featureRef && rec.featureRef) {
			entry.featureRef = rec.featureRef;
		}
		if (rec.createdAt > entry.createdAt) {
			entry.createdAt = rec.createdAt;
		}
		const existing = entry.byPlatform[rec.platform];
		if (!existing || rec.createdAt >= existing.createdAt) {
			entry.byPlatform[rec.platform] = rec;
		}
	}

	return Array.from(groups.values()).map((g) => {
		const platforms = {} as Record<RunnerOs, GroupedPlatformEvidenceDto>;
		for (const os of PLATFORM_ORDER) {
			const rec = g.byPlatform[os];
			platforms[os] = rec ? toPlatformEvidence(rec) : emptyPlatformEvidence(os);
		}
		return {
			id: g.id,
			sourceBundleIds: g.sourceBundleIds,
			scenarioId: g.scenarioId,
			title: g.title,
			featureRef: g.featureRef,
			releaseTag: g.releaseTag,
			createdAt: g.createdAt,
			platforms,
		};
	});
}

export function deriveE2eRunsForDashboard(rawBundles: EvidenceBundleRecord[]): E2eRunDto[] {
	return rawBundles
		.filter((b) => b.engine === "e2e-computer-use" || b.engine === "dev-probe")
		.map((b) => {
			const groupedId = makeGroupedBundleId(b.releaseTag, b.scenarioId);
			const mc = b.mechanicalChecks ?? {};
			const score = b.criticalReview?.satisfactionScore ?? (b.passed ? 100 : 0);
			const status: "PASS" | "WARN" | "FAIL" = !b.passed ? "FAIL" : score < 85 ? "WARN" : "PASS";
			return {
				id: b.id,
				engine: b.engine === "dev-probe" ? "dev-probe" : "e2e-computer-use",
				title: b.title || b.scenarioId,
				featureRef: b.featureRef || "",
				releaseTag: b.releaseTag || "",
				platform: b.platform,
				runnerName: b.runnerName || `runner-${b.platform}`,
				status,
				satisfactionScore: score,
				durationSec: b.durationSec,
				createdAt: b.createdAt,
				evidenceBundleId: groupedId,
				mechanicalChecks: {
					frozenFrameRuns: readNum(mc, ["frozenFrameRuns", "maxFrozenFrameRun"], 0),
					blackFrames: readNum(mc, ["blackFrames"], 0),
					decodeExitCode: readNum(mc, ["decodeExitCode"], b.passed ? 0 : 1),
					monotonicTimecode: readBool(mc, ["monotonicTimecode"], true),
					audioTrackPresent: readBool(mc, ["audioTrackPresent"], false),
				},
				defects: (b.criticalReview?.defects ?? []).map((d) => ({
					id: d.id,
					timestampSec: d.timestampSec,
					timestampLabel: d.timestampLabel,
					severity: d.severity,
					summary: d.summary,
					evidenceBundleId: groupedId,
				})),
			};
		});
}

export function deriveRefractSummaryForDashboard(
	rawBundles: EvidenceBundleRecord[],
	commitSha: string,
): RefractSummaryDto {
	const refractBundles = rawBundles.filter((b) => b.engine === "refract");
	const states = refractBundles.map((b) => {
		const mc = b.mechanicalChecks ?? {};
		const diffRatio = readNum(mc, ["diffRatio", "diff_ratio"], b.passed ? 0 : 0.05);
		const status: "PASS" | "DRIFT" | "FAIL" = !b.passed
			? "FAIL"
			: diffRatio > 0.005
				? "DRIFT"
				: "PASS";
		return {
			id: b.scenarioId,
			group: b.releaseTag || b.platform,
			surface: `${b.title || b.scenarioId} (${b.platform})`,
			status,
			diffRatio,
			baselineLabel: readStr(mc, ["baselineLabel"], "baseline"),
			candidateLabel: b.releaseTag || readStr(mc, ["candidateLabel"], "candidate"),
			message: b.passed
				? `Parité validée sur ${b.runnerName || b.platform}`
				: `Échec parité sur ${b.runnerName || b.platform}`,
		};
	});

	return {
		runId: refractBundles[0]?.id ?? "aucun-run",
		commitSha,
		executedAt: refractBundles[0]?.createdAt ?? new Date().toISOString(),
		states,
		invariants: [],
		contracts: {
			totalContracts: states.length,
			cleanContracts: states.filter((s) => s.status === "PASS").length,
			brokenContracts: states.filter((s) => s.status === "FAIL").length,
			diffCoreSummary:
				states.length > 0
					? `${states.length} état(s) Refract enregistrés pour ce projet.`
					: "Aucun run Refract enregistré pour ce projet pour le moment.",
			changedFiles: [],
		},
	};
}

export function normalizeReleasesForDashboard(campaigns: RcCampaignRecord[]): RcCampaignRecord[] {
	return campaigns.map((c) => {
		const targets =
			Array.isArray(c.targets) && c.targets.length > 0 ? c.targets : [...PLATFORM_ORDER];
		const expectedSha256: Record<string, string> = {};
		for (const t of targets) {
			expectedSha256[t] = c.expectedSha256?.[t] ?? "";
		}
		const scenarios = (c.scenarios ?? []).map((row) => {
			const cells: Record<string, RcScenarioCell> = {};
			for (const t of targets) {
				cells[t] = row.cells?.[t] ?? {
					scenarioId: row.id,
					platform: t,
					status: "NOT_RUN",
					binarySha256: "",
					sha256Verified: false,
					sha256Mismatch: false,
					durationSec: 0,
					summary: `Non exécuté sur ${t}`,
				};
			}
			return { ...row, cells };
		});
		return {
			...c,
			targets,
			policyMode: c.policyMode ?? "balanced",
			changedFilesCount: c.changedFilesCount ?? 0,
			blockingReasons: c.blockingReasons ?? [],
			expectedSha256,
			counts: {
				p0Passed: c.counts?.p0Passed ?? 0,
				p0Total: c.counts?.p0Total ?? 0,
				carriedOver: c.counts?.carriedOver ?? 0,
				stale: c.counts?.stale ?? 0,
				waived: c.counts?.waived ?? 0,
				failed: c.counts?.failed ?? 0,
			},
			scenarios,
		};
	});
}

export function buildLiveDashboardOverview(input: {
	project: ProjectSummaryDto;
	projects: ProjectSummaryDto[];
	features: FeatureRecord[];
	cards: DecisionCardRecord[];
	runners: unknown[];
	runs?: DashboardRunSummaryDto[];
	campaigns: RcCampaignRecord[];
	rawBundles: EvidenceBundleRecord[];
	activeReleaseTag: string;
	rcPolicy?: ProjectRcPolicy;
	acpConfig?: ProjectAcpConfigRecord;
	maintainer?: {
		workflowMode: WorkflowMode;
		mergeSwitch: { armed: boolean; updatedBy: string; updatedAt: string };
		githubAuthMode: "github-app" | "token" | "unconfigured";
		githubAppSlug?: string;
		syncedAt: string | null;
		rules: RepoRulesBundle | null;
		stats: {
			openPrs: number;
			openIssues: number;
			merged7d: number;
			judgmentsStored: number;
			todoCount: number;
		};
		reconciledIntents: TriagedIntent[];
		mergedRecently: Array<{
			ref: string;
			title: string;
			url: string;
			author: string | null;
			mergedAt: string;
			repo: string;
			number: number;
		}>;
	};
}) {
	const releases = normalizeReleasesForDashboard(input.campaigns);
	const evidenceBundles = groupEvidenceBundlesForDashboard(input.rawBundles);
	const e2eRuns = deriveE2eRunsForDashboard(input.rawBundles);
	const refract = deriveRefractSummaryForDashboard(input.rawBundles, releases[0]?.commitSha ?? "");

	const nowIso = new Date().toISOString();
	const manualFeatures = input.features.map((f) => ({
		...f,
		gates: Array.isArray(f.gates) ? f.gates : [],
		origin: {
			provider: "manual" as const,
			kind: "manual" as const,
			externalKey: `${input.project.id}:${f.ref}`,
			linkedExternalKeys: [] as string[],
		} satisfies IntentOrigin,
	}));
	const manualRefs = new Set(manualFeatures.map((f) => f.ref));

	const externalFeatures = (input.maintainer?.reconciledIntents ?? [])
		.filter((ext) => !manualRefs.has(ext.ref))
		.map((ext) => ({
			id: `ext_${ext.origin.externalKey.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
			ref: ext.ref,
			title: ext.title,
			tier: ext.tier,
			phase: ext.phase,
			ownerAgent: ext.ownerAgent,
			branch: ext.branch,
			summary: ext.summary,
			updatedAt: input.maintainer?.syncedAt ?? nowIso,
			origin: ext.origin,
			mergeEligible: ext.mergeEligible,
			humanMergeEligible: ext.humanMergeEligible,
			gates: ext.gates.map((g: MaintainerGateResult) => ({
				id: `pr-gate-${g.name.toLowerCase()}`,
				label: g.name,
				rule: g.detail,
				passed: g.state === "ok" || g.state === "na",
				blockingReason: g.state === "ok" || g.state === "na" ? undefined : g.detail,
				checkedAt: input.maintainer?.syncedAt ?? nowIso,
			})),
		}));

	const existingRefs = new Set([
		...manualFeatures.map((f) => f.ref),
		...externalFeatures.map((f) => f.ref),
	]);
	const mergedTrainFeatures =
		(input.maintainer?.workflowMode ?? "release-train") === "release-train"
			? (input.maintainer?.mergedRecently ?? [])
					.filter((m) => !existingRefs.has(m.ref))
					.slice(0, 12)
					.map((m) => ({
						id: `merged_${m.repo.replace(/[^a-zA-Z0-9_-]/g, "_")}_${m.number}`,
						ref: m.ref,
						title: m.title,
						tier: 0 as const,
						phase: "merged" as const,
						ownerAgent: m.author ? `@${m.author}` : "merged",
						branch: input.project.defaultBranch,
						summary: `Mergé sur ${input.project.defaultBranch} le ${m.mergedAt.slice(0, 10)} — prêt pour la prochaine coupe RC.`,
						updatedAt: m.mergedAt || nowIso,
						origin: {
							provider: "github" as const,
							kind: "pr" as const,
							externalKey: `${m.repo}#${m.number}`,
							repo: m.repo,
							number: m.number,
							url: m.url,
							author: m.author,
							linkedExternalKeys: [] as string[],
						} satisfies IntentOrigin,
						gates: [],
					}))
			: [];

	const maintainerSummary: MaintainerOverviewDto | undefined = input.maintainer
		? {
				workflowMode: input.maintainer.workflowMode,
				mergeSwitch: input.maintainer.mergeSwitch,
				githubAuthMode: input.maintainer.githubAuthMode,
				githubAppSlug: input.maintainer.githubAppSlug,
				syncedAt: input.maintainer.syncedAt,
				rules: input.maintainer.rules,
				stats: input.maintainer.stats,
			}
		: undefined;

	const acpOverrides = input.acpConfig?.featureOverrides ?? {};
	const withAcpOverride = <T extends { ref: string }>(item: T) => {
		const ov = acpOverrides[item.ref];
		return ov ? { ...item, acpOverride: ov } : item;
	};

	return {
		mode: "live" as const,
		project: {
			...input.project,
			workflowMode: input.maintainer?.workflowMode ?? input.project.workflowMode ?? "release-train",
		},
		projects: input.projects,
		features: [...manualFeatures, ...externalFeatures, ...mergedTrainFeatures].map(withAcpOverride),
		cards: input.cards.map((c) => ({
			...c,
			options: Array.isArray(c.options) ? c.options : [],
		})),
		runners: input.runners,
		runs: input.runs ?? [],
		refract,
		e2eRuns,
		evidenceBundles,
		releases,
		activeReleaseTag: input.activeReleaseTag,
		...(input.rcPolicy ? { rcPolicy: input.rcPolicy } : {}),
		...(input.acpConfig ? { acpConfig: input.acpConfig } : {}),
		...(maintainerSummary ? { maintainer: maintainerSummary } : {}),
		fetchedAt: nowIso,
	};
}
