import type {
	IntentOrigin,
	ItemJudgment,
	NormalizedIssue,
	NormalizedPr,
	NormalizedRepoSnapshot,
	RepoRulesBundle,
	WorkflowMode,
	WorkflowPhase,
	WorkflowTier,
} from "@rusuban/protocol";
import {
	evaluatePrGates,
	isHumanMergeOrderEligible,
	isPrMergeEligible,
	type MaintainerGateResult,
} from "./gates.js";
import { isRulesPr, matchedEvidenceZones } from "./locks.js";

const ROLES = new Set(["agent", "third"]);
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NOT_A_LOGIN = new Set([
	"human",
	"person",
	"owner",
	"me",
	"you",
	"user",
	"maintainer",
	"maintainers",
]);

export function externalItemKey(repo: string, number: number): string {
	return `${repo}#${number}`;
}

export function isPersonOwner(owner: string | undefined | null): boolean {
	return (
		typeof owner === "string" &&
		!ROLES.has(owner) &&
		LOGIN_RE.test(owner) &&
		!NOT_A_LOGIN.has(owner.toLowerCase())
	);
}

export function normalizeRefKey(
	ref: string | number | null | undefined,
	repo: string,
): string | null {
	if (typeof ref === "number" && Number.isInteger(ref) && ref > 0) {
		return `${repo}#${ref}`;
	}
	const m = /^(?:([\w.-]+\/[\w.-]+))?#?(\d+)$/.exec(String(ref ?? "").trim());
	return m ? `${m[1] ?? repo}#${Number(m[2])}` : null;
}

export interface TriagePolicy {
	workflowMode: WorkflowMode;
	/** Automatically route triaged bugs with green CI directly to QA & autonomous delivery. */
	autoRouteBugsToQa: boolean;
	/** Require explicit human decision before features leave triage/review. */
	requireHumanDecisionForFeatures: boolean;
	/** Consolidate open issues addressed by an open PR under that PR's intent (no duplicate cards). */
	consolidateLinkedIssuesToPr: boolean;
}

export const DEFAULT_TRIAGE_POLICY: TriagePolicy = {
	workflowMode: "release-train",
	autoRouteBugsToQa: true,
	requireHumanDecisionForFeatures: true,
	consolidateLinkedIssuesToPr: true,
};

export interface TriageQueueEntry {
	item: string;
	type: "pr" | "issue";
	reason:
		| "unjudged"
		| "new-commit"
		| "ci-approval"
		| "lock-blocked"
		| "conflict"
		| "missing-card"
		| "revisit-due";
	head?: string;
	detail?: string;
	runIds?: number[];
	waiting?: string[];
	revisitAt?: string | null;
}

export interface TriagedIntent {
	ref: string;
	title: string;
	tier: WorkflowTier;
	phase: WorkflowPhase;
	ownerAgent: string;
	branch: string;
	summary: string;
	origin: IntentOrigin;
	gates: MaintainerGateResult[];
	mergeEligible: boolean;
	humanMergeEligible: boolean;
	requiresHumanDecision: boolean;
}

function hasOpenDecision(j: ItemJudgment | undefined): boolean {
	return Boolean(j?.decision && !j.decision.resolvedAt);
}

export function computeTriageQueue(input: {
	snapshot: NormalizedRepoSnapshot;
	judgments: Record<string, ItemJudgment>;
	rules?: Partial<RepoRulesBundle> | null;
	nowMs?: number;
}): TriageQueueEntry[] {
	const { snapshot, judgments, rules, nowMs = Date.now() } = input;
	if (rules?.observeOnly !== false) {
		return [];
	}
	const out: TriageQueueEntry[] = [];
	const prs = snapshot.prs.filter((p) => !isRulesPr(p));

	for (const pr of prs) {
		const key = externalItemKey(pr.repo, pr.n);
		const j = judgments[key];
		const gates = evaluatePrGates(pr, j, { rules, armed: true });
		if (!j) {
			out.push({ item: key, type: "pr", reason: "unjudged", head: pr.head });
		} else if (j.pr?.head !== pr.head) {
			out.push({ item: key, type: "pr", reason: "new-commit", head: pr.head });
		} else if (!hasOpenDecision(j) && j.pr.auto) {
			const lockStop = gates.find(
				(g) => (g.name === "Locks" || g.name === "Evidence") && g.state === "fail",
			);
			const mergeStop = gates.find((g) => g.name === "Mergeable" && g.state === "fail");
			if (lockStop) {
				out.push({
					item: key,
					type: "pr",
					reason: "lock-blocked",
					head: pr.head,
					detail: `${lockStop.name}: ${lockStop.detail}`,
				});
			} else if (mergeStop && !pr.draft) {
				out.push({
					item: key,
					type: "pr",
					reason: "conflict",
					head: pr.head,
					detail: mergeStop.detail,
				});
			}
		}

		if (pr.ci.state === "action_required") {
			out.push({
				item: key,
				type: "pr",
				reason: "ci-approval",
				head: pr.head,
				runIds: pr.ci.runIds,
				waiting: pr.ci.waiting,
			});
		}
	}

	for (const issue of snapshot.issues) {
		const key = externalItemKey(issue.repo, issue.n);
		if (!judgments[key]) {
			out.push({ item: key, type: "issue", reason: "unjudged" });
		}
	}

	const openKeys = new Set([
		...prs.map((p) => externalItemKey(p.repo, p.n)),
		...snapshot.issues.map((i) => externalItemKey(i.repo, i.n)),
	]);

	for (const [key, j] of Object.entries(judgments)) {
		if (!openKeys.has(key)) continue;
		const type = j.type ?? (j.pr ? "pr" : "issue");
		if (isPersonOwner(j.owner) && !hasOpenDecision(j)) {
			out.push({ item: key, type, reason: "missing-card" });
		}
		if (ROLES.has(j.owner) && !(Date.parse(j.revisitAt ?? "") > nowMs)) {
			out.push({
				item: key,
				type,
				reason: "revisit-due",
				revisitAt: j.revisitAt ?? null,
			});
		}
	}

	return out;
}

/**
 * Routes an external PR/MR from an IntentSource plugin into the exact Rusuban SDLC workflow phase:
 * - Draft PR -> `dev`
 * - Unjudged PR -> `discovery` (agentic pre-triage)
 * - Triaged Feature PR -> `discovery` (if awaiting human go/no-go before QA) or `ci`/`qa_critical` with decision required
 * - Triaged Bug PR (`pr.auto: true`) -> `ci` while CI/conflicts pending, then directly `qa_critical` (and `rc` in continuous mode once green)
 */
export function triagePrToIntent(input: {
	pr: NormalizedPr;
	judgment?: ItemJudgment | null;
	rules?: Partial<RepoRulesBundle> | null;
	armed?: boolean;
	policy?: Partial<TriagePolicy>;
	cloudEvidenceState?: "ok" | "fail" | null;
}): TriagedIntent {
	const policy: TriagePolicy = { ...DEFAULT_TRIAGE_POLICY, ...input.policy };
	const { pr, judgment, rules, armed = false, cloudEvidenceState } = input;
	const gates = evaluatePrGates(pr, judgment, { rules, armed, cloudEvidenceState });
	const byName = new Map(gates.map((g) => [g.name, g]));

	const ci = byName.get("CI");
	const mergeable = byName.get("Mergeable");
	const evidence = byName.get("Evidence");
	const nonSwitchAllGreen = gates
		.filter((g) => g.name !== "Switch")
		.every((g) => g.state === "ok" || g.state === "na");

	const isFeature = judgment?.kind === "feature";
	const requiresHumanDecision = Boolean(
		(policy.requireHumanDecisionForFeatures && isFeature) ||
			isPersonOwner(judgment?.owner) ||
			judgment?.pr?.auto === false,
	);

	let phase: WorkflowPhase;
	if (pr.draft) {
		phase = "dev";
	} else if (!judgment) {
		phase = "discovery";
	} else if (
		ci?.state === "fail" ||
		ci?.state === "wait" ||
		ci?.state === "todo" ||
		mergeable?.state === "fail"
	) {
		phase = "ci";
	} else if (
		evidence?.state === "todo" ||
		evidence?.state === "wait" ||
		evidence?.state === "fail" ||
		!nonSwitchAllGreen
	) {
		phase = "qa_critical";
	} else {
		phase = policy.workflowMode === "continuous" ? "rc" : "qa_critical";
	}

	const touchesEvidence = matchedEvidenceZones(pr, rules?.locks ?? {}).length > 0;
	const tier: WorkflowTier = isFeature
		? 2
		: touchesEvidence || judgment?.priority === "P0" || judgment?.pr?.auto === false
			? 1
			: 0;

	const linkedKeys = [
		...new Set([
			...pr.closes.map((n) => externalItemKey(pr.repo, n)),
			...pr.refs.map((n) => externalItemKey(pr.repo, n)),
			...(judgment?.links?.issues ?? [])
				.map((r) => normalizeRefKey(r, pr.repo))
				.filter((k): k is string => k !== null),
		]),
	];

	return {
		ref: `#${pr.n}`,
		title: judgment?.label || pr.title,
		tier,
		phase,
		ownerAgent: judgment?.owner || (pr.author ? `@${pr.author}` : "unassigned"),
		branch: pr.headRef,
		summary:
			judgment?.next ||
			(pr.draft ? "PR en brouillon" : `PR #${pr.n} (${pr.additions}+ / ${pr.deletions}-)`),
		origin: {
			provider: pr.provider,
			kind: "pr",
			externalKey: externalItemKey(pr.repo, pr.n),
			repo: pr.repo,
			number: pr.n,
			url: pr.url,
			author: pr.author,
			isExternalContributor: Boolean(pr.headRepo && pr.headRepo !== pr.repo),
			headSha: pr.head,
			headRef: pr.headRef,
			headRepo: pr.headRepo,
			baseRef: pr.base,
			linkedExternalKeys: linkedKeys,
		},
		gates,
		mergeEligible: isPrMergeEligible(gates),
		humanMergeEligible: isHumanMergeOrderEligible(gates).eligible,
		requiresHumanDecision,
	};
}

export function triageIssueToIntent(input: {
	issue: NormalizedIssue;
	judgment?: ItemJudgment | null;
	policy?: Partial<TriagePolicy>;
}): TriagedIntent {
	const policy: TriagePolicy = { ...DEFAULT_TRIAGE_POLICY, ...input.policy };
	const { issue, judgment } = input;
	const kind = judgment?.kind ?? "other";
	const isFeature = kind === "feature";
	const tier: WorkflowTier = isFeature ? 2 : kind === "bug" && judgment?.priority === "P0" ? 1 : 0;

	let phase: WorkflowPhase = "discovery";
	if (judgment?.owner === "agent" && kind === "bug") {
		phase = "dev";
	}

	const requiresHumanDecision = Boolean(
		(policy.requireHumanDecisionForFeatures && isFeature) || isPersonOwner(judgment?.owner),
	);

	return {
		ref: `#${issue.n}`,
		title: judgment?.label || issue.title,
		tier,
		phase,
		ownerAgent: judgment?.owner || (issue.author ? `@${issue.author}` : "triage"),
		branch: "",
		summary: judgment?.next || `Issue #${issue.n} (${issue.comments} commentaire(s))`,
		origin: {
			provider: issue.provider,
			kind: "issue",
			externalKey: externalItemKey(issue.repo, issue.n),
			repo: issue.repo,
			number: issue.n,
			url: issue.url,
			author: issue.author,
			linkedExternalKeys: (judgment?.links?.issues ?? [])
				.map((r) => normalizeRefKey(r, issue.repo))
				.filter((k): k is string => k !== null),
		},
		gates: [],
		mergeEligible: false,
		humanMergeEligible: false,
		requiresHumanDecision,
	};
}

export interface TriageSnapshotResult {
	todo: TriageQueueEntry[];
	intents: TriagedIntent[];
	autoMergeCandidate: {
		number: number;
		headSha: string;
		method: "merge" | "squash" | "rebase";
	} | null;
}

/**
 * Full autonomous triage pass: takes a normalized snapshot from ANY IntentSourcePlugin
 * (GitHub, GitLab, Jira...), applies `.rusuban/` rules + agent judgments + TriagePolicy,
 * and outputs workflow-ready intents, the agentic pre-triage queue, and at most 1 auto-merge candidate.
 */
export function triageExternalSnapshot(input: {
	snapshot: NormalizedRepoSnapshot;
	judgments: Record<string, ItemJudgment>;
	rules?: Partial<RepoRulesBundle> | null;
	armed?: boolean;
	policy?: Partial<TriagePolicy>;
	resolveCloudEvidence?: (pr: NormalizedPr) => "ok" | "fail" | null;
	nowMs?: number;
}): TriageSnapshotResult {
	const policy: TriagePolicy = { ...DEFAULT_TRIAGE_POLICY, ...input.policy };
	const todo = computeTriageQueue({
		snapshot: input.snapshot,
		judgments: input.judgments,
		rules: input.rules,
		nowMs: input.nowMs,
	});

	const prIntents: TriagedIntent[] = [];
	const coveredIssueKeys = new Set<string>();
	for (const pr of input.snapshot.prs) {
		const key = externalItemKey(pr.repo, pr.n);
		const intent = triagePrToIntent({
			pr,
			judgment: input.judgments[key] ?? null,
			rules: input.rules,
			armed: input.armed,
			policy,
			cloudEvidenceState: input.resolveCloudEvidence?.(pr) ?? null,
		});
		prIntents.push(intent);
		if (policy.consolidateLinkedIssuesToPr) {
			for (const linked of intent.origin.linkedExternalKeys) {
				coveredIssueKeys.add(linked);
			}
		}
	}

	const issueIntents: TriagedIntent[] = [];
	for (const issue of input.snapshot.issues) {
		const key = externalItemKey(issue.repo, issue.n);
		if (policy.consolidateLinkedIssuesToPr && coveredIssueKeys.has(key)) {
			continue;
		}
		issueIntents.push(
			triageIssueToIntent({
				issue,
				judgment: input.judgments[key] ?? null,
				policy,
			}),
		);
	}

	const intents = [...prIntents, ...issueIntents];
	const mergeMethod = input.rules?.locks?.mergeMethod ?? "rebase";
	const candidate = prIntents.find((i) => i.mergeEligible && i.origin.number && i.origin.headSha);

	return {
		todo,
		intents,
		autoMergeCandidate:
			candidate?.origin.number && candidate.origin.headSha
				? {
						number: candidate.origin.number,
						headSha: candidate.origin.headSha,
						method: mergeMethod,
					}
				: null,
	};
}
