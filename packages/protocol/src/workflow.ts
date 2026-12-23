import { z } from "zod";
import {
	type Actor,
	ActorSchema,
	Fr091ViolationError,
	IsoDateTimeSchema,
	type RcVerdictKind,
} from "./common.js";

export const WORKFLOW_MODES = ["release-train", "continuous"] as const;
export const WorkflowModeSchema = z.enum(WORKFLOW_MODES);
export type WorkflowMode = z.infer<typeof WorkflowModeSchema>;

export const WORKFLOW_PHASES = [
	"discovery",
	"mockup",
	"spec",
	"dev",
	"ci",
	"qa_critical",
	"merged",
	"rc",
	"delivered",
] as const;

export const RELEASE_TRAIN_PHASES = [
	"discovery",
	"mockup",
	"spec",
	"dev",
	"ci",
	"qa_critical",
	"merged",
] as const;

export const CONTINUOUS_PHASES = [
	"discovery",
	"mockup",
	"spec",
	"dev",
	"ci",
	"qa_critical",
	"rc",
	"delivered",
] as const;

export function getWorkflowPhasesForMode(mode: WorkflowMode): readonly WorkflowPhase[] {
	return mode === "release-train" ? RELEASE_TRAIN_PHASES : CONTINUOUS_PHASES;
}

export const WorkflowPhaseSchema = z.enum(WORKFLOW_PHASES);
export type WorkflowPhase = z.infer<typeof WorkflowPhaseSchema>;

export const WorkflowTierSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type WorkflowTier = z.infer<typeof WorkflowTierSchema>;

export const DecisionChannelSchema = z.enum(["web", "cli", "api-human", "mcp"]);
export type DecisionChannel = z.infer<typeof DecisionChannelSchema>;

export const DecisionCardKindSchema = z.enum([
	"brief_approval",
	"mockup_approval",
	"spec_approval",
	"waiver_request",
	"rule_change",
	"desktop_lease",
	"release_signoff",
	"clarification",
]);
export type DecisionCardKind = z.infer<typeof DecisionCardKindSchema>;

export const DecisionCardStatusSchema = z.enum([
	"open",
	"resolved",
	"rejected",
	"replaced",
	"expired",
]);
export type DecisionCardStatus = z.infer<typeof DecisionCardStatusSchema>;

export const DecisionCardOptionSchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	effect: z.enum(["approve", "reject", "custom"]).default("custom"),
	description: z.string().optional(),
});
export type DecisionCardOption = z.infer<typeof DecisionCardOptionSchema>;

export const DecisionCardAnswerSchema = z.object({
	decision: z.enum(["approve", "reject", "custom"]),
	optionId: z.string().min(1).optional(),
	note: z.string().optional(),
	answeredBy: ActorSchema.refine((actor) => actor.kind === "human", {
		message: "FR-091: Only a human actor may answer a decision card",
	}),
	answeredVia: z.enum(["web", "cli", "api-human"]),
	answeredAt: IsoDateTimeSchema,
});
export type DecisionCardAnswer = z.infer<typeof DecisionCardAnswerSchema>;

export const DecisionCardSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	featureId: z.string().min(1).optional(),
	releaseTag: z.string().min(1).optional(),
	kind: DecisionCardKindSchema,
	status: DecisionCardStatusSchema,
	urgency: z.enum(["now", "digest"]),
	blocking: z.boolean().default(true),
	title: z.string().min(1),
	question: z.string().min(1),
	context: z.string().min(1),
	recommendation: z.string().optional(),
	options: z.array(DecisionCardOptionSchema).min(1),
	requestedBy: ActorSchema,
	assignedTo: z.string().min(1),
	createdAt: IsoDateTimeSchema,
	resolvedAt: IsoDateTimeSchema.optional(),
	answer: DecisionCardAnswerSchema.optional(),
});
export type DecisionCard = z.infer<typeof DecisionCardSchema>;

export const FeatureArtifactsSchema = z.object({
	briefRef: z.string().min(1).optional(),
	mockupRef: z.string().min(1).optional(),
	specRef: z.string().min(1).optional(),
	ciRunId: z.string().min(1).optional(),
	evidenceBundleIds: z.array(z.string().min(1)).default([]),
});
export type FeatureArtifacts = z.infer<typeof FeatureArtifactsSchema>;

export const FeatureSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	title: z.string().min(1),
	description: z.string().optional(),
	tier: WorkflowTierSchema,
	phase: WorkflowPhaseSchema,
	branch: z.string().min(1).optional(),
	prNumber: z.number().int().positive().optional(),
	releaseTag: z.string().min(1).optional(),
	artifacts: FeatureArtifactsSchema.default({ evidenceBundleIds: [] }),
	openCardIds: z.array(z.string().min(1)).default([]),
	createdAt: IsoDateTimeSchema,
	updatedAt: IsoDateTimeSchema,
});
export type Feature = z.infer<typeof FeatureSchema>;

export const GateCheckStatusSchema = z.enum(["pass", "fail", "pending", "skipped"]);
export type GateCheckStatus = z.infer<typeof GateCheckStatusSchema>;

export const GateCheckResultSchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	status: GateCheckStatusSchema,
	blocking: z.boolean().default(true),
	reason: z.string().min(1),
	evidenceRef: z.string().min(1).optional(),
});
export type GateCheckResult = z.infer<typeof GateCheckResultSchema>;

export const GateEvaluationSchema = z.object({
	featureId: z.string().min(1),
	fromPhase: WorkflowPhaseSchema,
	toPhase: WorkflowPhaseSchema,
	tier: WorkflowTierSchema,
	passed: z.boolean(),
	checks: z.array(GateCheckResultSchema),
	blockingReasons: z.array(z.string()),
	evaluatedAt: IsoDateTimeSchema,
});
export type GateEvaluation = z.infer<typeof GateEvaluationSchema>;

export interface FeatureGateContext {
	briefApproved?: boolean;
	mockupApproved?: boolean;
	specApproved?: boolean;
	implementationReady?: boolean;
	ciGreen?: boolean;
	ciRunId?: string;
	refractPassed?: boolean;
	e2eCriticalPassed?: boolean;
	rcVerdict?: RcVerdictKind;
	openCards?: readonly DecisionCard[];
	now?: string;
}

export interface AnswerDecisionCardInput {
	decision: "approve" | "reject" | "custom";
	optionId?: string;
	note?: string;
	answeredBy: Actor;
	answeredVia: DecisionChannel;
	answeredAt?: string;
}

/**
 * Enforces FR-091: neither non-human actors nor any MCP channel may approve/answer
 * decision cards or waivers.
 */
export function assertHumanDecisionAuthority(
	actor: Actor,
	via: DecisionChannel,
	action = "decision",
): void {
	if (via === "mcp") {
		throw new Fr091ViolationError(
			`FR-091 violation: ${action} cannot be executed via MCP (agents cannot self-approve).`,
		);
	}
	if (actor.kind !== "human") {
		throw new Fr091ViolationError(
			`FR-091 violation: ${action} requires actor.kind === "human", received "${actor.kind}".`,
		);
	}
}

export function answerDecisionCard(
	card: DecisionCard,
	input: AnswerDecisionCardInput,
): DecisionCard {
	assertHumanDecisionAuthority(input.answeredBy, input.answeredVia, "answerDecisionCard");
	if (card.status !== "open") {
		throw new Error(`Decision card "${card.id}" is "${card.status}" and cannot be answered.`);
	}
	if (input.optionId !== undefined) {
		const found = card.options.some((opt) => opt.id === input.optionId);
		if (!found) {
			throw new Error(`Option "${input.optionId}" does not exist on decision card "${card.id}".`);
		}
	}
	const answeredAt = input.answeredAt ?? new Date().toISOString();
	const via = input.answeredVia as "web" | "cli" | "api-human";
	return {
		...card,
		status: input.decision === "reject" ? "rejected" : "resolved",
		resolvedAt: answeredAt,
		answer: {
			decision: input.decision,
			...(input.optionId !== undefined ? { optionId: input.optionId } : {}),
			...(input.note !== undefined ? { note: input.note } : {}),
			answeredBy: input.answeredBy,
			answeredVia: via,
			answeredAt,
		},
	};
}

/**
 * Validates SDLC phase progression according to feature tier and project workflowMode:
 * - `continuous` (SaaS/web): discovery -> mockup -> spec -> dev -> ci -> qa_critical -> rc -> delivered
 * - `release-train` (desktop/SDK/binary): discovery -> mockup -> spec -> dev -> ci -> qa_critical -> merged
 *   (then RC & Promotion pillar batches merged intentions into a Release Candidate -> Delivered)
 * - Tier 0 (hotfix/chore): also permits discovery -> dev (skipping mockup & spec) and ci -> merged/rc
 * - Tier 1 (scoped feature): also permits discovery -> spec (skipping mockup)
 */
export function canTransitionPhase(
	from: WorkflowPhase,
	to: WorkflowPhase,
	tier: WorkflowTier,
	mode: WorkflowMode = "continuous",
): { allowed: boolean; reason?: string } {
	if (from === to) {
		return { allowed: false, reason: `Feature is already in phase "${from}".` };
	}
	const sequence = getWorkflowPhasesForMode(mode);
	const fromIdx = sequence.indexOf(from);
	const toIdx = sequence.indexOf(to);
	if (fromIdx === -1 || toIdx === -1) {
		return {
			allowed: false,
			reason: `Phase "${fromIdx === -1 ? from : to}" is not part of workflow mode "${mode}".`,
		};
	}
	if (toIdx < fromIdx) {
		return {
			allowed: false,
			reason: `Backward transition from "${from}" to "${to}" is not a forward SDLC gate.`,
		};
	}
	if (toIdx === fromIdx + 1) {
		return { allowed: true };
	}
	if (tier === 0 && from === "discovery" && to === "dev") {
		return { allowed: true };
	}
	if (tier === 0 && from === "ci" && (to === "merged" || to === "rc")) {
		return { allowed: true };
	}
	if (tier === 1 && from === "discovery" && to === "spec") {
		return { allowed: true };
	}
	return {
		allowed: false,
		reason: `Tier ${tier} feature cannot jump directly from "${from}" to "${to}".`,
	};
}

export function evaluateFeatureGate(
	feature: Feature,
	toPhase: WorkflowPhase,
	context: FeatureGateContext & { workflowMode?: WorkflowMode },
): GateEvaluation {
	const evaluatedAt = context.now ?? new Date().toISOString();
	const checks: GateCheckResult[] = [];
	const mode = context.workflowMode ?? "continuous";

	const transition = canTransitionPhase(feature.phase, toPhase, feature.tier, mode);
	checks.push({
		id: "phase_transition",
		label: "SDLC phase transition order",
		status: transition.allowed ? "pass" : "fail",
		blocking: true,
		reason: transition.allowed
			? `Transition ${feature.phase} -> ${toPhase} is permitted for Tier ${feature.tier}.`
			: (transition.reason ?? "Invalid phase transition."),
	});

	const blockingCardIds =
		context.openCards !== undefined
			? context.openCards
					.filter((card) => card.status === "open" && card.blocking !== false)
					.map((card) => card.id)
			: [...feature.openCardIds];
	checks.push({
		id: "no_open_blocking_cards",
		label: "Human decision cards resolved",
		status: blockingCardIds.length === 0 ? "pass" : "fail",
		blocking: true,
		reason:
			blockingCardIds.length === 0
				? "No blocking human decision cards remain open."
				: `${blockingCardIds.length} blocking decision card(s) still open: ${blockingCardIds.join(", ")}.`,
	});

	if (
		toPhase === "mockup" ||
		(feature.phase === "discovery" && (toPhase === "spec" || toPhase === "dev"))
	) {
		const ok = context.briefApproved === true;
		checks.push({
			id: "brief_approved",
			label: "Discovery brief approved by human",
			status: ok ? "pass" : "fail",
			blocking: true,
			reason: ok
				? "Discovery brief is approved."
				: "Discovery brief requires human approval before leaving discovery.",
			...(feature.artifacts.briefRef ? { evidenceRef: feature.artifacts.briefRef } : {}),
		});
	}

	if (toPhase === "spec" && feature.phase === "mockup") {
		const ok = context.mockupApproved === true;
		checks.push({
			id: "mockup_approved",
			label: "UX mockup approved by human",
			status: ok ? "pass" : "fail",
			blocking: true,
			reason: ok ? "UX mockup is approved." : "UX mockup approval card has not been approved.",
			...(feature.artifacts.mockupRef ? { evidenceRef: feature.artifacts.mockupRef } : {}),
		});
	}

	if (toPhase === "dev" && feature.phase === "spec") {
		const ok = context.specApproved === true;
		checks.push({
			id: "spec_approved",
			label: "Specification approved",
			status: ok ? "pass" : "fail",
			blocking: true,
			reason: ok ? "Specification is approved." : "Specification has not been approved.",
			...(feature.artifacts.specRef ? { evidenceRef: feature.artifacts.specRef } : {}),
		});
	}

	if (toPhase === "ci") {
		const ok = context.implementationReady ?? Boolean(feature.branch || feature.prNumber);
		checks.push({
			id: "implementation_ready",
			label: "Branch or PR ready for CI",
			status: ok ? "pass" : "fail",
			blocking: true,
			reason: ok
				? "Implementation branch/PR is linked."
				: "Feature must reference a branch or PR before entering CI.",
		});
	}

	if (toPhase === "qa_critical") {
		const ok = context.ciGreen === true;
		checks.push({
			id: "ci_green",
			label: "CI checks green on current head",
			status: ok ? "pass" : "fail",
			blocking: true,
			reason: ok ? "All required CI checks passed." : "CI is not green on the current head.",
			...((context.ciRunId ?? feature.artifacts.ciRunId)
				? { evidenceRef: context.ciRunId ?? feature.artifacts.ciRunId }
				: {}),
		});
	}

	if (toPhase === "rc" || toPhase === "merged") {
		const refractOk = context.refractPassed === true;
		const e2eOk = context.e2eCriticalPassed === true;
		checks.push({
			id: "refract_pass",
			label: "Refract parity suite passed",
			status: refractOk ? "pass" : "fail",
			blocking: true,
			reason: refractOk
				? "Refract parity checks passed."
				: "Refract parity checks have not passed.",
		});
		checks.push({
			id: "e2e_critical_pass",
			label: "Critical outer-loop E2E QA passed",
			status: e2eOk ? "pass" : "fail",
			blocking: true,
			reason: e2eOk ? "Critical E2E QA review passed." : "Critical E2E QA review has not passed.",
		});
	}

	if (toPhase === "delivered") {
		const ok = context.rcVerdict === "PROMOTE_READY";
		checks.push({
			id: "rc_gate_promote_ready",
			label: "RC Gate verdict PROMOTE_READY",
			status: ok ? "pass" : "fail",
			blocking: true,
			reason: ok
				? "RC Gate verdict is PROMOTE_READY."
				: `RC Gate verdict is "${context.rcVerdict ?? "NOT_EVALUATED"}" (expected PROMOTE_READY).`,
		});
	}

	const blockingReasons = checks
		.filter((check) => check.blocking && check.status !== "pass" && check.status !== "skipped")
		.map((check) => check.reason);

	return {
		featureId: feature.id,
		fromPhase: feature.phase,
		toPhase,
		tier: feature.tier,
		passed: blockingReasons.length === 0,
		checks,
		blockingReasons,
		evaluatedAt,
	};
}
