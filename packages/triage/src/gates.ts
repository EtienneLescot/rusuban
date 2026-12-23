import type {
	ItemJudgment,
	NormalizedPr,
	RepoLocksConfig,
	RepoRulesBundle,
} from "@rusuban/protocol";
import { isRulesPr, makeGlobMatcher, matchedEvidenceZones, sizeOfPr } from "./locks.js";

export const MAINTAINER_GATES = [
	"CI",
	"Reviews",
	"Threads",
	"Mergeable",
	"Judgment",
	"Locks",
	"Evidence",
	"Switch",
] as const;

export type MaintainerGateName = (typeof MAINTAINER_GATES)[number];
export type MaintainerGateState = "ok" | "na" | "wait" | "todo" | "fail";

export interface MaintainerGateResult {
	name: MaintainerGateName;
	state: MaintainerGateState;
	detail: string;
}

function few(list: readonly string[]): string {
	return `${list.slice(0, 2).join(", ")}${list.length > 2 ? "…" : ""}`;
}

function ciGate(
	pr: NormalizedPr,
	required: readonly string[],
	ignored: readonly string[],
): Omit<MaintainerGateResult, "name"> {
	const counts = (name: string) => !ignored.includes(name);
	const all = pr.checks ?? [];
	const checks = all.filter((c) => counts(c.name) && (!c.workflow || counts(c.workflow)));
	const named = (state: string) => [
		...new Set(checks.filter((c) => c.state === state).map((c) => c.name)),
	];
	const runsOf = (name: string) => checks.filter((c) => c.name === name || c.workflow === name);

	const failed = named("failure");
	if (failed.length > 0) return { state: "fail", detail: `CI failed: ${few(failed)}` };

	const skipped = required.filter((name) => {
		const runs = runsOf(name);
		return runs.length > 0 && runs.every((c) => c.state === "skipped");
	});
	if (skipped.length > 0) {
		return { state: "fail", detail: `Required but skipped: ${skipped.join(", ")}` };
	}

	const waiting = pr.ci?.waiting ?? [];
	const approval = [...waiting.filter(counts), ...named("waiting")];
	if (approval.length > 0 || (pr.ci?.state === "action_required" && waiting.length === 0)) {
		return {
			state: "wait",
			detail: `Awaiting approval: ${few([...new Set(approval)]) || "fork workflows"}`,
		};
	}

	if (checks.length === 0) {
		return {
			state: "todo",
			detail: all.length > 0 ? "Only ignored checks on the head" : "No check on the head",
		};
	}

	const pending = named("pending");
	if (pending.length > 0) return { state: "wait", detail: `CI running: ${few(pending)}` };

	const missing = required.filter((name) => runsOf(name).length === 0);
	if (missing.length > 0) {
		return { state: "wait", detail: `Required but not run: ${missing.join(", ")}` };
	}

	return { state: "ok", detail: "CI green on the head" };
}

function reviewsGate(
	pr: NormalizedPr,
	required: readonly string[],
): Omit<MaintainerGateResult, "name"> {
	const norm = (login: string) => login.toLowerCase().replace(/\[bot\]$/, "");
	const reviews = Object.entries(pr.reviews ?? {});
	const changes = reviews.filter(([, s]) => s === "CHANGES_REQUESTED").map(([l]) => `@${l}`);
	if (changes.length > 0) {
		return { state: "fail", detail: `Changes requested by ${changes.join(", ")}` };
	}
	if (required.length === 0) return { state: "na", detail: "No required reviewer" };
	const done = new Set(
		reviews.filter(([, s]) => s === "APPROVED" || s === "COMMENTED").map(([l]) => norm(l)),
	);
	const missing = required.filter((l) => !done.has(norm(l)));
	if (missing.length > 0) {
		return {
			state: "wait",
			detail: `Waiting for ${missing.map((l) => `@${l}`).join(", ")} on the head`,
		};
	}
	return { state: "ok", detail: "Required reviews on the head" };
}

function mergeableGate(
	pr: NormalizedPr,
	method?: "merge" | "squash" | "rebase",
): Omit<MaintainerGateResult, "name"> {
	if (pr.draft) return { state: "fail", detail: "Draft" };
	if (pr.mergeable === "CONFLICTING") {
		return { state: "fail", detail: `Conflicts with ${pr.base || "its base"}` };
	}
	if (pr.mergeable === "UNKNOWN") {
		return { state: "wait", detail: "GitHub is computing mergeability" };
	}
	if ((method ?? "rebase") === "rebase" && pr.canBeRebased === false) {
		return { state: "fail", detail: "Cannot be rebased (a merge commit?)" };
	}
	return { state: "ok", detail: `Mergeable into ${pr.base || "its base"}` };
}

function judgmentGate(
	pr: NormalizedPr,
	judgment: ItemJudgment | null | undefined,
	observeOnly: boolean,
): Omit<MaintainerGateResult, "name"> {
	if (observeOnly) return { state: "fail", detail: "Observe only: no rules in .rusuban/rules/" };
	if (!judgment) return { state: "todo", detail: "Not judged yet" };
	if (judgment.pr?.head !== pr.head) return { state: "todo", detail: "New commit: to judge again" };
	if (!judgment.pr.auto) {
		return { state: "fail", detail: judgment.pr.why || "Judged not to merge alone" };
	}
	return { state: "ok", detail: judgment.pr.why || "Judged mergeable alone" };
}

function locksGate(
	pr: NormalizedPr,
	rules: Partial<RepoRulesBundle>,
): Omit<MaintainerGateResult, "name"> {
	if (isRulesPr(pr)) {
		return { state: "fail", detail: "Changes .rusuban/: a person merges these" };
	}
	if (rules.errors && rules.errors.length > 0) {
		return { state: "fail", detail: `Invalid ${rules.errors[0]}` };
	}
	if (pr.filesTruncated) {
		return { state: "fail", detail: `Too many files to check (${pr.files.length} listed)` };
	}
	const renamed = pr.files.filter((f) => f.change === "RENAMED").map((f) => f.path);
	if (renamed.length > 0) {
		return { state: "fail", detail: `Renamed files: ${few(renamed)}` };
	}
	const locks = rules.locks ?? {};
	const paths = pr.files.map((f) => f.path);
	const locked = paths.filter(makeGlobMatcher(locks.lockedPaths));
	if (locked.length > 0) {
		return { state: "fail", detail: `Locked paths: ${few(locked)}` };
	}
	const size = sizeOfPr(pr, locks);
	if (
		(locks.maxLines && size.lines > locks.maxLines) ||
		(locks.maxFiles && size.files > locks.maxFiles)
	) {
		return { state: "fail", detail: `Size: ${size.lines} lines, ${size.files} files` };
	}
	return { state: "ok", detail: "Within the locks" };
}

function evidenceGate(
	pr: NormalizedPr,
	judgment: ItemJudgment | null | undefined,
	locks: RepoLocksConfig,
	cloudEvidenceState?: "ok" | "fail" | null,
): Omit<MaintainerGateResult, "name"> {
	const zones = matchedEvidenceZones(pr, locks);
	const ev = judgment?.pr?.evidence;
	if (zones.length === 0 && !ev?.needed) {
		return { state: "na", detail: "No proof needed" };
	}
	if (cloudEvidenceState === "ok") {
		return { state: "ok", detail: "3-OS Cloud evidence verified on head" };
	}
	if (cloudEvidenceState === "fail") {
		return { state: "fail", detail: "3-OS Cloud evidence failed on head" };
	}
	const what = `Proof needed: ${zones.map((z) => z.what).join("; ") || "as the judgment says"}`;
	if (ev?.head !== pr.head) return { state: "todo", detail: what };
	if (ev.state === "ok") return { state: "ok", detail: "Proof recorded on the head" };
	if (ev.state === "running") return { state: "wait", detail: "Proof running" };
	if (ev.state === "fail") return { state: "fail", detail: "The proof shows an impact" };
	return { state: "todo", detail: what };
}

/**
 * Computes the 8 deterministic server-side gates for a change request / PR.
 */
export function evaluatePrGates(
	pr: NormalizedPr,
	judgment: ItemJudgment | null | undefined,
	options: {
		rules?: Partial<RepoRulesBundle> | null;
		armed?: boolean;
		cloudEvidenceState?: "ok" | "fail" | null;
	} = {},
): MaintainerGateResult[] {
	const rules = options.rules ?? {};
	const locks = rules.locks ?? {};
	const armed = options.armed === true;

	const raw: Array<Omit<MaintainerGateResult, "name">> = [
		ciGate(pr, locks.requiredChecks ?? [], locks.ignoredChecks ?? []),
		reviewsGate(pr, locks.requiredReviewers ?? []),
		pr.threadsOpen > 0
			? { state: "fail", detail: `${pr.threadsOpen} open thread${pr.threadsOpen > 1 ? "s" : ""}` }
			: { state: "ok", detail: "No open thread" },
		mergeableGate(pr, locks.mergeMethod),
		judgmentGate(pr, judgment, rules.observeOnly !== false),
		locksGate(pr, rules),
		evidenceGate(pr, judgment, locks, options.cloudEvidenceState),
		armed ? { state: "ok", detail: "Merges armed" } : { state: "fail", detail: "Merges paused" },
	];

	return raw.map((g, idx) => ({
		name: MAINTAINER_GATES[idx] as MaintainerGateName,
		...g,
	}));
}

export function isPrMergeEligible(gates: readonly MaintainerGateResult[]): boolean {
	return gates.every((g) => g.state === "ok" || g.state === "na");
}

export function isHumanMergeOrderEligible(gates: readonly MaintainerGateResult[]): {
	eligible: boolean;
	blocking: MaintainerGateResult[];
} {
	const mandatory = new Set<MaintainerGateName>(["CI", "Threads", "Mergeable", "Switch"]);
	const blocking = gates.filter(
		(g) => mandatory.has(g.name) && g.state !== "ok" && g.state !== "na",
	);
	return { eligible: blocking.length === 0, blocking };
}
