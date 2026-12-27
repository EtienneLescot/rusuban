import {
	assertMcpResourceAccess,
	evaluateRcGate,
	Fr091ViolationError,
	filterCatalogForRole,
	isForbiddenFr091Tool,
	isMcpResourceAllowed,
	MCP_FORBIDDEN_FR091_TOOLS,
	MCP_RESOURCE_TEMPLATES,
	McpAccessDeniedError,
	type McpRole,
	type McpRoleProfile,
	MCP_ROLE_PROFILES as PROTOCOL_MCP_ROLE_PROFILES,
	MCP_TOOL_NAMES as PROTOCOL_MCP_TOOL_NAMES,
	evaluateFeatureGate as protocolEvaluateFeatureGate,
	isMcpToolAllowed as protocolIsMcpToolAllowed,
	redactEvidenceForRole as protocolRedactEvidenceForRole,
	type RcMatrixCell,
	type RcVerdictKind,
	type WorkflowPhase,
	type WorkflowTier,
} from "@rusuban/protocol";
import type {
	EvidenceBundleRecord,
	HoldoutScenarioRecord,
	RcScenarioCell,
	RcScenarioCheck,
	RcScenarioRow,
} from "../durable-objects/project.js";
import type { SdlcPhase, Tier, WorkflowMode } from "../types/env.js";

export const CLOUD_EXTRA_MCP_TOOL_NAMES = [
	"run_wait",
	"run_status",
	"run_cancel",
	"notifications_list",
	"notifications_test",
] as const;

const CLOUD_ROLE_EXTRA_TOOLS: Record<McpRole, readonly string[]> = {
	discovery: [],
	dev: ["run_wait", "run_status", "run_cancel"],
	"qa-critic": ["run_wait", "run_status", "run_cancel"],
	release: ["run_wait", "run_status", "run_cancel", "notifications_list"],
	owner: [...CLOUD_EXTRA_MCP_TOOL_NAMES],
};

function mergeUniqueStrings(base: readonly string[], extra: readonly string[]): string[] {
	return Array.from(new Set([...base, ...extra]));
}

export const MCP_TOOL_NAMES = mergeUniqueStrings(
	PROTOCOL_MCP_TOOL_NAMES,
	CLOUD_EXTRA_MCP_TOOL_NAMES,
);

export type CloudMcpRoleProfile = Omit<McpRoleProfile, "tools"> & {
	tools: string[];
};

export const MCP_ROLE_PROFILES: Record<McpRole, CloudMcpRoleProfile> = {
	discovery: {
		...PROTOCOL_MCP_ROLE_PROFILES.discovery,
		tools: mergeUniqueStrings(
			PROTOCOL_MCP_ROLE_PROFILES.discovery.tools,
			CLOUD_ROLE_EXTRA_TOOLS.discovery,
		),
	},
	dev: {
		...PROTOCOL_MCP_ROLE_PROFILES.dev,
		tools: mergeUniqueStrings(PROTOCOL_MCP_ROLE_PROFILES.dev.tools, CLOUD_ROLE_EXTRA_TOOLS.dev),
	},
	"qa-critic": {
		...PROTOCOL_MCP_ROLE_PROFILES["qa-critic"],
		tools: mergeUniqueStrings(
			PROTOCOL_MCP_ROLE_PROFILES["qa-critic"].tools,
			CLOUD_ROLE_EXTRA_TOOLS["qa-critic"],
		),
	},
	release: {
		...PROTOCOL_MCP_ROLE_PROFILES.release,
		tools: mergeUniqueStrings(
			PROTOCOL_MCP_ROLE_PROFILES.release.tools,
			CLOUD_ROLE_EXTRA_TOOLS.release,
		),
	},
	owner: {
		...PROTOCOL_MCP_ROLE_PROFILES.owner,
		tools: mergeUniqueStrings(PROTOCOL_MCP_ROLE_PROFILES.owner.tools, CLOUD_ROLE_EXTRA_TOOLS.owner),
	},
};

export function getMcpRoleProfile(role: McpRole): CloudMcpRoleProfile {
	return MCP_ROLE_PROFILES[role];
}

export function isMcpToolAllowed(role: McpRole, toolName: string): boolean {
	if (isForbiddenFr091Tool(toolName)) {
		return false;
	}
	if (protocolIsMcpToolAllowed(role, toolName)) {
		return true;
	}
	return CLOUD_ROLE_EXTRA_TOOLS[role].includes(toolName);
}

export function assertMcpToolAccess(role: McpRole, toolName: string): void {
	if (isForbiddenFr091Tool(toolName)) {
		throw new Fr091ViolationError(
			`FR-091 violation: MCP tool "${toolName}" is permanently forbidden for all roles including "${role}".`,
		);
	}
	if (!isMcpToolAllowed(role, toolName)) {
		throw new McpAccessDeniedError(
			`Role "${role}" is not permitted to invoke MCP tool "${toolName}".`,
		);
	}
}

export {
	assertMcpResourceAccess,
	evaluateRcGate,
	Fr091ViolationError,
	filterCatalogForRole,
	isForbiddenFr091Tool,
	isMcpResourceAllowed,
	MCP_FORBIDDEN_FR091_TOOLS,
	MCP_RESOURCE_TEMPLATES,
	McpAccessDeniedError,
};

export interface GateCheckResult {
	id: string;
	label: string;
	rule: string;
	passed: boolean;
	blockingReason?: string;
	checkedAt: string;
}

export interface FeatureGateContext {
	featureId: string;
	projectId: string;
	title: string;
	tier: Tier;
	phase: SdlcPhase;
	hasApprovedBriefCard: boolean;
	hasApprovedMockupCard: boolean;
	hasApprovedSpecCard: boolean;
	openCardIds?: string[];
	ciGreen: boolean;
	qaCriticalPassed: boolean;
	rcVerdict?: RcVerdictKind;
	workflowMode?: WorkflowMode;
}

const TIER_PHASE_ORDER_CONTINUOUS: Record<Tier, readonly SdlcPhase[]> = {
	0: ["discovery", "dev", "ci", "rc", "delivered"],
	1: ["discovery", "spec", "dev", "ci", "qa_critical", "rc", "delivered"],
	2: ["discovery", "mockup", "spec", "dev", "ci", "qa_critical", "rc", "delivered"],
};

const TIER_PHASE_ORDER_RELEASE_TRAIN: Record<Tier, readonly SdlcPhase[]> = {
	0: ["discovery", "dev", "ci", "merged"],
	1: ["discovery", "spec", "dev", "ci", "qa_critical", "merged"],
	2: ["discovery", "mockup", "spec", "dev", "ci", "qa_critical", "merged"],
};

export function evaluateFeatureGateForDo(
	ctx: FeatureGateContext,
	nowIso = new Date().toISOString(),
): {
	canAdvance: boolean;
	nextPhase: SdlcPhase | null;
	checks: GateCheckResult[];
	blockingReasons: string[];
} {
	const mode: WorkflowMode = ctx.workflowMode ?? "continuous";
	const order =
		mode === "release-train"
			? TIER_PHASE_ORDER_RELEASE_TRAIN[ctx.tier]
			: TIER_PHASE_ORDER_CONTINUOUS[ctx.tier];
	const idx = order.indexOf(ctx.phase);
	const nextPhase = idx >= 0 && idx + 1 < order.length ? (order[idx + 1] ?? null) : null;
	if (!nextPhase) {
		return { canAdvance: false, nextPhase: null, checks: [], blockingReasons: [] };
	}

	const evaluation = protocolEvaluateFeatureGate(
		{
			id: ctx.featureId,
			projectId: ctx.projectId,
			title: ctx.title,
			tier: ctx.tier as WorkflowTier,
			phase: ctx.phase as WorkflowPhase,
			artifacts: { evidenceBundleIds: [] },
			openCardIds: ctx.openCardIds ?? [],
			createdAt: nowIso,
			updatedAt: nowIso,
		},
		nextPhase as WorkflowPhase,
		{
			workflowMode: mode,
			briefApproved: ctx.hasApprovedBriefCard,
			mockupApproved: ctx.hasApprovedMockupCard,
			specApproved: ctx.hasApprovedSpecCard,
			implementationReady: true,
			ciGreen: ctx.ciGreen,
			refractPassed: ctx.qaCriticalPassed,
			e2eCriticalPassed: ctx.qaCriticalPassed,
			rcVerdict: ctx.rcVerdict,
			now: nowIso,
		},
	);

	const checks: GateCheckResult[] = evaluation.checks.map((c) => ({
		id: c.id,
		label: c.label,
		rule: c.reason,
		passed: c.status === "pass" || c.status === "skipped",
		blockingReason: c.status === "fail" || c.status === "pending" ? c.reason : undefined,
		checkedAt: evaluation.evaluatedAt,
	}));

	return {
		canAdvance: evaluation.passed,
		nextPhase,
		checks,
		blockingReasons: evaluation.blockingReasons,
	};
}

export function redactEvidenceForRole(
	role: McpRole,
	bundle: EvidenceBundleRecord,
	holdoutIds: ReadonlySet<string>,
): EvidenceBundleRecord {
	const profile = getMcpRoleProfile(role);
	if (profile.canViewHoldouts || !holdoutIds.has(bundle.scenarioId)) {
		return bundle;
	}
	const protocolBundle = protocolRedactEvidenceForRole(
		role,
		{
			bundleId: bundle.id,
			project: bundle.projectId,
			ref: bundle.featureRef || bundle.scenarioId,
			releaseTag: bundle.releaseTag || undefined,
			binarySha256: bundle.binarySha256,
			platform: bundle.platform,
			engine: bundle.engine,
			artifacts: bundle.artifacts.map((a, idx) => ({
				id: `art_${idx}`,
				kind: a.kind,
				scenarioId: bundle.scenarioId,
				r2Key: a.r2Key,
				url: a.mediaUrl,
				mimeType: a.contentType ?? "application/octet-stream",
				sizeBytes: a.sizeBytes,
			})),
			mechanicalChecks: [
				{
					id: "mc_summary",
					name: bundle.title || bundle.scenarioId,
					scenarioId: bundle.scenarioId,
					status: bundle.passed ? "passed" : "failed",
					durationMs: Math.round(bundle.durationSec * 1000),
				},
			],
			criticalReview: bundle.criticalReview
				? {
						reviewer: "qa-critic",
						satisfactionScore: bundle.criticalReview.satisfactionScore,
						summary: "Critical review",
						passed: bundle.passed,
						defects: bundle.criticalReview.defects.map((d) => ({
							id: d.id,
							scenarioId: bundle.scenarioId,
							severity: d.severity,
							title: d.summary,
							description: d.summary,
							videoTimestampSec: d.timestampSec,
						})),
						reviewedAt: bundle.createdAt,
					}
				: undefined,
			createdAt: bundle.createdAt,
		},
		holdoutIds,
	);

	return {
		...bundle,
		title: "[REDACTED HOLDOUT SCENARIO]",
		artifacts: [],
		mechanicalChecks: { redacted: true, reason: "Holdout details hidden for this role." },
		criticalReview: protocolBundle.criticalReview
			? {
					satisfactionScore: protocolBundle.criticalReview.satisfactionScore,
					defects: protocolBundle.criticalReview.defects.map((d) => ({
						id: d.id,
						timestampSec: d.videoTimestampSec ?? 0,
						timestampLabel: `${Math.floor((d.videoTimestampSec ?? 0) / 60)}:${String(Math.floor((d.videoTimestampSec ?? 0) % 60)).padStart(2, "0")}`,
						severity:
							d.severity === "blocker" || d.severity === "critical"
								? "critical"
								: d.severity === "major"
									? "major"
									: "minor",
						summary: d.title,
					})),
				}
			: undefined,
	};
}

export function ProtocolMatrixCellAdapter(
	scenarios: HoldoutScenarioRecord[],
	matrix: RcMatrixCell[],
	waivers: Array<{
		id: string;
		scenario_id: string;
		platform: string;
		reason: string;
		granted_by: string;
		granted_at: string;
		expires_at: string | null;
	}>,
	bundles: EvidenceBundleRecord[],
	targets: string[] = ["macos", "windows", "linux"],
): RcScenarioRow[] {
	const cellLookup = new Map<string, RcMatrixCell>();
	for (const c of matrix) {
		cellLookup.set(`${c.scenarioId}:${c.platform}`, c);
	}
	const waiverLookup = new Map(waivers.map((w) => [`${w.scenario_id}:${w.platform}`, w]));
	const bundleLookup = new Map(bundles.map((b) => [b.id, b]));
	const targetList = targets.length > 0 ? targets : ["macos", "windows", "linux"];

	return scenarios.map((scenario) => {
		const cells: Record<string, RcScenarioCell> = {};
		for (const target of targetList) {
			const c = cellLookup.get(`${scenario.id}:${target}`);
			if (!c) {
				cells[target] = {
					scenarioId: scenario.id,
					platform: target,
					status: "SKIP_ENV",
					binarySha256: "",
					sha256Verified: false,
					sha256Mismatch: false,
					durationSec: 0,
					summary: `Non ciblé sur ${target}`,
				};
				continue;
			}
			const waiver = c.waiverId ? waiverLookup.get(`${scenario.id}:${target}`) : undefined;
			const bundle = c.bundleId ? bundleLookup.get(c.bundleId) : undefined;
			const actualSha = c.binarySha256 ?? "";
			const hasExecutedSha = Boolean(actualSha);
			cells[target] = {
				scenarioId: scenario.id,
				platform: target,
				status: c.status,
				carriedOverFrom: c.carriedFromRelease,
				...(typeof c.carryOverHops === "number" ? { carryOverHops: c.carryOverHops } : {}),
				staleReason: c.invalidatedByPaths?.join(", "),
				...(c.invalidationKind ? { invalidationKind: c.invalidationKind } : {}),
				waiver: waiver
					? {
							id: waiver.id,
							scenarioId: waiver.scenario_id,
							platform: waiver.platform,
							reason: waiver.reason,
							grantedBy: waiver.granted_by,
							grantedAt: waiver.granted_at,
							expiresAt: waiver.expires_at ?? undefined,
						}
					: undefined,
				evidenceBundleId: c.bundleId,
				binarySha256: actualSha,
				sha256Verified: hasExecutedSha && !c.sha256Mismatch,
				sha256Mismatch: Boolean(c.sha256Mismatch),
				durationSec: bundle?.durationSec ?? 0,
				summary: c.reason ?? c.status,
			};
		}

		const publicSpec = !scenario.holdout ? scenario.spec : undefined;
		const checks = Array.isArray(publicSpec?.checks)
			? (publicSpec.checks as RcScenarioCheck[])
			: undefined;
		const rubric = Array.isArray(publicSpec?.rubric) ? (publicSpec.rubric as string[]) : undefined;
		const platformExceptions = Array.isArray(publicSpec?.platformExceptions)
			? (publicSpec.platformExceptions as Array<{
					platform: string;
					reason: string;
					ruleId?: string;
				}>)
			: undefined;
		const assertions =
			publicSpec?.assertions && typeof publicSpec.assertions === "object"
				? (publicSpec.assertions as Record<string, string | number | boolean>)
				: undefined;

		return {
			id: scenario.id,
			domain: scenario.domain,
			title: scenario.title,
			priority: scenario.priority,
			gate: scenario.gate,
			mode: scenario.mode,
			watchPaths: scenario.watchPaths,
			...(checks && checks.length > 0 ? { checks } : {}),
			...(rubric && rubric.length > 0 ? { rubric } : {}),
			...(platformExceptions && platformExceptions.length > 0 ? { platformExceptions } : {}),
			...(assertions ? { assertions } : {}),
			cells,
		};
	});
}
