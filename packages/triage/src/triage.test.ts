import type { ItemJudgment, NormalizedPr, RepoRulesBundle } from "@rusuban/protocol";
import { describe, expect, it } from "vitest";
import { triageExternalSnapshot, triageIssueToIntent, triagePrToIntent } from "./engine.js";
import { evaluatePrGates, isPrMergeEligible } from "./gates.js";
import { validateLocksConfig } from "./locks.js";

const SAMPLE_LOCKS_JSON = JSON.stringify({
	mergeMethod: "rebase",
	lockedPaths: [".github/**", "package.json", "Cargo.toml"],
	maxLines: 300,
	maxFiles: 15,
	sizeExempt: ["*.test.*", "docs/**"],
	requiredChecks: ["CodeRabbit"],
	ignoredChecks: ["nix build"],
	evidence: [
		{
			paths: ["crates/compositor/**", "*Preview*.tsx"],
			what: "pixel-identical export and ±5% perf",
		},
	],
});

function makePr(overrides: Partial<NormalizedPr> = {}): NormalizedPr {
	return {
		provider: "github",
		repo: "example-org/sample-app",
		n: 1504,
		title: "Fix compositor frame drop",
		body: "Fixes #1503",
		url: "https://github.com/example-org/sample-app/pull/1504",
		author: "contributor",
		draft: false,
		head: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
		headRef: "fix/frame-drop",
		headRepo: "contributor/sample-app",
		base: "main",
		additions: 24,
		deletions: 5,
		files: [{ path: "src/lib/audio.ts", additions: 24, deletions: 5, change: "MODIFIED" }],
		filesTruncated: false,
		refs: [1503],
		closes: [1503],
		mergeable: "MERGEABLE",
		canBeRebased: true,
		ci: { state: "success", runId: null, runIds: [], waiting: [] },
		checks: [
			{ name: "CodeRabbit", workflow: null, state: "success" },
			{ name: "test", workflow: "CI", state: "success" },
		],
		reviews: {},
		threadsOpen: 0,
		createdAt: "2026-12-20T10:00:00Z",
		updatedAt: "2026-12-23T10:00:00Z",
		...overrides,
	};
}

function makeRules(overrides: Partial<RepoRulesBundle> = {}): RepoRulesBundle {
	const parsed = validateLocksConfig(SAMPLE_LOCKS_JSON);
	return {
		repo: "example-org/sample-app",
		ref: "main",
		treeSha: "tree123",
		observeOnly: false,
		files: [{ name: "01-autonomy.md", text: "# Rules" }],
		locks: parsed.locks,
		errors: parsed.errors,
		loadedAt: "2026-12-23T10:00:00Z",
		checkedAt: "2026-12-23T10:00:00Z",
		...overrides,
	};
}

describe("@rusuban/triage autonomous intent triage module", () => {
	it("validates locks.json fail-closed on unknown fields or conflicting checks", () => {
		const ok = validateLocksConfig(SAMPLE_LOCKS_JSON);
		expect(ok.errors).toEqual([]);
		expect(ok.locks?.mergeMethod).toBe("rebase");

		const bad = validateLocksConfig(
			JSON.stringify({
				unknownField: true,
				requiredChecks: ["CI"],
				ignoredChecks: ["CI"],
			}),
		);
		expect(bad.locks).toBeNull();
		expect(bad.errors).toHaveLength(2);
	});

	it("routes unjudged PRs to pre-triage (discovery), bugs directly to QA/auto-merge, and features to human decision", () => {
		const rules = makeRules();

		// 1. Unjudged PR enters discovery pre-triage
		const unjudged = triagePrToIntent({ pr: makePr(), rules, armed: true });
		expect(unjudged.phase).toBe("discovery");

		// 2. Triaged feature PR requires human decision and never auto-merges
		const featureJudgment: ItemJudgment = {
			label: "Add new HUD theme",
			kind: "feature",
			owner: "maintainer",
			next: "Waiting on product decision",
			pr: { head: makePr().head, auto: false, why: "New visible UI feature" },
		};
		const featureIntent = triagePrToIntent({
			pr: makePr(),
			judgment: featureJudgment,
			rules,
			armed: true,
		});
		expect(featureIntent.requiresHumanDecision).toBe(true);
		expect(featureIntent.mergeEligible).toBe(false);
		expect(featureIntent.tier).toBe(2);

		// 3. Triaged bug PR touching compositor evidence zone goes straight to qa_critical,
		//    and becomes mergeEligible once 3-OS Cloud evidence is verified on head!
		const bugJudgment: ItemJudgment = {
			label: "Fix compositor frame drop",
			kind: "bug",
			owner: "agent",
			next: "Auto-QA and merge",
			pr: { head: makePr().head, auto: true, why: "Small bug fix" },
		};
		const compositorPr = makePr({
			files: [
				{ path: "crates/compositor/src/sync.rs", additions: 12, deletions: 4, change: "MODIFIED" },
			],
		});
		const pendingQa = triagePrToIntent({
			pr: compositorPr,
			judgment: bugJudgment,
			rules,
			armed: true,
		});
		expect(pendingQa.phase).toBe("qa_critical");
		expect(pendingQa.mergeEligible).toBe(false);

		const verifiedReleaseTrain = triagePrToIntent({
			pr: compositorPr,
			judgment: bugJudgment,
			rules,
			armed: true,
			policy: { workflowMode: "release-train" },
			cloudEvidenceState: "ok",
		});
		expect(verifiedReleaseTrain.phase).toBe("qa_critical");
		expect(verifiedReleaseTrain.mergeEligible).toBe(true);

		const verifiedContinuous = triagePrToIntent({
			pr: compositorPr,
			judgment: bugJudgment,
			rules,
			armed: true,
			policy: { workflowMode: "continuous" },
			cloudEvidenceState: "ok",
		});
		expect(verifiedContinuous.phase).toBe("rc");
		expect(verifiedContinuous.mergeEligible).toBe(true);
	});

	it("consolidates linked issues onto their addressing PR and exposes autoMergeCandidate when armed", () => {
		const rules = makeRules();
		const pr = makePr();
		const result = triageExternalSnapshot({
			snapshot: {
				provider: "github",
				repo: pr.repo,
				defaultBranch: "main",
				prs: [pr],
				issues: [
					{
						provider: "github",
						repo: pr.repo,
						n: 1503,
						title: "Audio stutter on Linux",
						body: "",
						url: "https://github.com/example-org/sample-app/issues/1503",
						author: "reporter",
						labels: ["bug"],
						comments: 2,
						createdAt: "2026-12-20T10:00:00Z",
						updatedAt: "2026-12-23T10:00:00Z",
					},
				],
				merged: [],
				pushes: [],
				checkedAt: "2026-12-23T12:00:00Z",
			},
			judgments: {
				"example-org/sample-app#1504": {
					label: "Fix audio stutter",
					kind: "bug",
					owner: "agent",
					next: "Ready to merge",
					pr: { head: pr.head, auto: true, why: "Small bug fix" },
				},
			},
			rules,
			armed: true,
		});

		// Issue #1503 is consolidated under PR #1504 (no duplicate intent)
		expect(result.intents).toHaveLength(1);
		expect(result.intents[0]?.ref).toBe("#1504");
		expect(result.autoMergeCandidate).toEqual({
			number: 1504,
			headSha: pr.head,
			method: "rebase",
		});

		const gatesPaused = evaluatePrGates(pr, undefined, { rules, armed: false });
		expect(isPrMergeEligible(gatesPaused)).toBe(false);

		const issueIntent = triageIssueToIntent({
			issue: {
				provider: "github",
				repo: pr.repo,
				n: 1505,
				title: "Add export presets",
				body: "",
				url: "https://github.com/example-org/sample-app/issues/1505",
				author: "user",
				labels: ["enhancement"],
				comments: 0,
				createdAt: "2026-12-20T10:00:00Z",
				updatedAt: "2026-12-23T10:00:00Z",
			},
			judgment: {
				label: "Add export presets",
				kind: "feature",
				owner: "maintainer",
				next: "Needs product approval",
			},
		});
		expect(issueIntent.phase).toBe("discovery");
		expect(issueIntent.requiresHumanDecision).toBe(true);
	});
});
