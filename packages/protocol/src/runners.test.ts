import { describe, expect, it } from "vitest";
import {
	canAcquirePersonalDesktopLease,
	canExecuteRootOperation,
	type DecisionCard,
	isLeaseActive,
	LeaseSchema,
	RunnerSchema,
} from "./index.js";

const NOW = "2026-12-23T10:00:00Z";

describe("Runners & Leases", () => {
	it("validates RunnerSchema and enforces trust-mode root operation guardrails", () => {
		const macQa = RunnerSchema.parse({
			id: "runner-mac-cloud-1",
			name: "Mac Cloud QA",
			os: "macos",
			arch: "arm64",
			trust: "dedicated-qa",
			osControl: "root-daemon",
			capabilities: ["desktop-qa", "refract", "tart", "ffmpeg"],
			heartbeatAt: NOW,
			vncAccessUrl: "https://vnc.cloud.example.test/mac-1",
		});
		expect(canExecuteRootOperation(macQa).allowed).toBe(true);

		const personalMac = RunnerSchema.parse({
			id: "runner-personal-1",
			name: "Dev Laptop",
			os: "macos",
			arch: "arm64",
			trust: "personal",
			osControl: "standard",
			capabilities: ["acp-codex", "acp-claude"],
			heartbeatAt: NOW,
		});
		const rootCheck = canExecuteRootOperation(personalMac);
		expect(rootCheck.allowed).toBe(false);
		expect(rootCheck.reason).toContain("personal");

		const qaWithoutRoot = RunnerSchema.parse({
			id: "runner-std",
			name: "QA Standard",
			os: "linux",
			arch: "x64",
			trust: "dedicated-qa",
			osControl: "standard",
			capabilities: ["refract"],
			heartbeatAt: NOW,
		});
		expect(canExecuteRootOperation(qaWithoutRoot).allowed).toBe(false);
	});

	it("validates LeaseSchema, expiry, and FR-063 personal desktop lease rule", () => {
		const lease = LeaseSchema.parse({
			id: "lease-1",
			runnerId: "runner-mac-cloud-1",
			runId: "run-42",
			projectId: "sample-app",
			requestedBy: { kind: "agent", id: "qa-1", role: "qa-critic" },
			status: "active",
			reason: "Run RC v2.6.0-rc.2 Refract + E2E suite",
			acquiredAt: "2026-12-23T09:50:00Z",
			expiresAt: "2026-12-23T10:50:00Z",
		});
		expect(isLeaseActive(lease, "2026-12-23T10:00:00Z")).toBe(true);
		expect(isLeaseActive(lease, "2026-12-23T11:00:00Z")).toBe(false);

		expect(canAcquirePersonalDesktopLease({ trust: "dedicated-qa" }).allowed).toBe(true);
		expect(canAcquirePersonalDesktopLease({ trust: "personal" }).allowed).toBe(false);

		const approvedCard: DecisionCard = {
			id: "card-lease-1",
			projectId: "sample-app",
			kind: "desktop_lease",
			status: "resolved",
			urgency: "now",
			blocking: true,
			title: "Allow QA on Dev Laptop",
			question: "Grant 30 min lease?",
			context: "Only personal machine with webcam.",
			options: [{ id: "yes", label: "Approve", effect: "approve" }],
			requestedBy: { kind: "agent", id: "qa-1", role: "qa-critic" },
			assignedTo: "owner-alice",
			createdAt: NOW,
			resolvedAt: NOW,
			answer: {
				decision: "approve",
				optionId: "yes",
				answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
				answeredVia: "web",
				answeredAt: NOW,
			},
		};
		expect(canAcquirePersonalDesktopLease({ trust: "personal" }, approvedCard).allowed).toBe(true);

		const customCard: DecisionCard = {
			...approvedCard,
			answer: {
				decision: "custom",
				note: "Ask again later",
				answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
				answeredVia: "web",
				answeredAt: NOW,
			},
		};
		expect(canAcquirePersonalDesktopLease({ trust: "personal" }, customCard).allowed).toBe(false);

		const rejectedCard: DecisionCard = {
			...approvedCard,
			status: "rejected",
			answer: {
				decision: "reject",
				answeredBy: { kind: "human", id: "u-1", login: "owner-alice" },
				answeredVia: "web",
				answeredAt: NOW,
			},
		};
		expect(canAcquirePersonalDesktopLease({ trust: "personal" }, rejectedCard).allowed).toBe(false);
	});
});
