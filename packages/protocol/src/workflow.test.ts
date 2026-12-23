import { describe, expect, it } from "vitest";
import {
	answerDecisionCard,
	assertHumanDecisionAuthority,
	canTransitionPhase,
	type DecisionCard,
	evaluateFeatureGate,
	type Feature,
	Fr091ViolationError,
} from "./index.js";

const NOW = "2026-12-23T10:00:00Z";

function makeFeature(overrides: Partial<Feature> = {}): Feature {
	return {
		id: "feat-timeline-scrub",
		projectId: "sample-app",
		title: "Smooth timeline scrubbing",
		tier: 2,
		phase: "discovery",
		artifacts: { evidenceBundleIds: [] },
		openCardIds: [],
		createdAt: NOW,
		updatedAt: NOW,
		...overrides,
	};
}

function makeCard(overrides: Partial<DecisionCard> = {}): DecisionCard {
	return {
		id: "card-brief-1",
		projectId: "sample-app",
		featureId: "feat-timeline-scrub",
		kind: "brief_approval",
		status: "open",
		urgency: "now",
		blocking: true,
		title: "Approve brief for timeline scrubbing",
		question: "Proceed to UX mockup phase?",
		context: "Tier 2 feature targeting macOS, Windows, and Linux.",
		options: [
			{ id: "approve", label: "Approve", effect: "approve" },
			{ id: "reject", label: "Reject", effect: "reject" },
		],
		requestedBy: { kind: "agent", id: "discovery-1", role: "discovery" },
		assignedTo: "owner-alice",
		createdAt: NOW,
		...overrides,
	};
}

describe("Workflow SDLC gates & FR-091", () => {
	it("enforces tier-aware forward transitions and blocks invalid jumps/backwards", () => {
		expect(canTransitionPhase("discovery", "mockup", 2).allowed).toBe(true);
		expect(canTransitionPhase("discovery", "dev", 2).allowed).toBe(false);
		expect(canTransitionPhase("discovery", "dev", 0).allowed).toBe(true);
		expect(canTransitionPhase("discovery", "spec", 1).allowed).toBe(true);
		expect(canTransitionPhase("qa_critical", "dev", 2).allowed).toBe(false);
		expect(canTransitionPhase("rc", "rc", 2).allowed).toBe(false);
	});

	it("evaluates deterministic gates with exact blocking reasons", () => {
		const blockedDiscovery = evaluateFeatureGate(makeFeature({ phase: "discovery" }), "mockup", {
			briefApproved: false,
			openCards: [makeCard()],
			now: NOW,
		});
		expect(blockedDiscovery.passed).toBe(false);
		expect(blockedDiscovery.blockingReasons).toHaveLength(2);
		expect(blockedDiscovery.blockingReasons[0]).toContain("card-brief-1");

		const readyQa = evaluateFeatureGate(
			makeFeature({ phase: "qa_critical", branch: "feat/scrub" }),
			"rc",
			{
				refractPassed: true,
				e2eCriticalPassed: true,
				openCards: [],
				now: NOW,
			},
		);
		expect(readyQa.passed).toBe(true);
		expect(readyQa.blockingReasons).toEqual([]);

		const blockedDelivery = evaluateFeatureGate(makeFeature({ phase: "rc" }), "delivered", {
			rcVerdict: "BLOCKED_CUT_NEXT_RC",
			now: NOW,
		});
		expect(blockedDelivery.passed).toBe(false);
		expect(blockedDelivery.blockingReasons[0]).toContain("BLOCKED_CUT_NEXT_RC");

		const blockedByFeatureCardIds = evaluateFeatureGate(
			makeFeature({ phase: "dev", branch: "feat/scrub", openCardIds: ["card-unresolved-9"] }),
			"ci",
			{ now: NOW },
		);
		expect(blockedByFeatureCardIds.passed).toBe(false);
		expect(blockedByFeatureCardIds.blockingReasons[0]).toContain("card-unresolved-9");
	});

	it("enforces FR-091: agents, CI, and MCP can never approve decision cards", () => {
		const card = makeCard();
		expect(() =>
			assertHumanDecisionAuthority({ kind: "agent", id: "dev-1", role: "dev" }, "web"),
		).toThrow(Fr091ViolationError);
		expect(() =>
			assertHumanDecisionAuthority({ kind: "human", id: "u-1", login: "owner-alice" }, "mcp"),
		).toThrow(Fr091ViolationError);

		expect(() =>
			answerDecisionCard(card, {
				decision: "approve",
				optionId: "approve",
				answeredBy: { kind: "agent", id: "release-1", role: "release" },
				answeredVia: "api-human",
			}),
		).toThrow(Fr091ViolationError);

		expect(() =>
			answerDecisionCard(card, {
				decision: "approve",
				optionId: "approve",
				answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
				answeredVia: "mcp",
			}),
		).toThrow(Fr091ViolationError);
	});

	it("allows human owners to answer open cards via web/cli/api-human and rejects double-answers", () => {
		const card = makeCard();
		const resolved = answerDecisionCard(card, {
			decision: "approve",
			optionId: "approve",
			note: "Looks good",
			answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
			answeredVia: "web",
			answeredAt: "2026-12-23T10:05:00Z",
		});
		expect(resolved.status).toBe("resolved");
		expect(resolved.answer?.answeredBy.login).toBe("owner-alice");

		expect(() =>
			answerDecisionCard(resolved, {
				decision: "reject",
				answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
				answeredVia: "web",
			}),
		).toThrow(/resolved/);

		expect(() =>
			answerDecisionCard(card, {
				decision: "approve",
				optionId: "nonexistent",
				answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
				answeredVia: "cli",
			}),
		).toThrow(/nonexistent/);
	});
});
