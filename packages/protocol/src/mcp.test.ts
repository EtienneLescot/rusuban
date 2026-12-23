import { describe, expect, it } from "vitest";
import {
	assertMcpResourceAccess,
	assertMcpToolAccess,
	type EvidenceBundle,
	Fr091ViolationError,
	filterCatalogForRole,
	getMcpRoleProfile,
	isMcpResourceAllowed,
	isMcpToolAllowed,
	MCP_FORBIDDEN_FR091_TOOLS,
	McpAccessDeniedError,
	McpRoleSchema,
	redactEvidenceForRole,
} from "./index.js";

const NOW = "2026-12-23T10:00:00Z";
const SHA = "c".repeat(64);

describe("MCP Role Profiles & Holdout Isolation", () => {
	it("defines all 5 roles with FR-091 card/waiver self-approval disabled", () => {
		for (const role of McpRoleSchema.options) {
			const profile = getMcpRoleProfile(role);
			expect(profile.canApproveCardsOrWaivers).toBe(false);
			for (const forbiddenTool of MCP_FORBIDDEN_FR091_TOOLS) {
				expect(isMcpToolAllowed(role, forbiddenTool)).toBe(false);
				expect(() => assertMcpToolAccess(role, forbiddenTool)).toThrow(Fr091ViolationError);
			}
		}
	});

	it("prevents dev and discovery from accessing holdout tools or resources", () => {
		expect(isMcpResourceAllowed("dev", "rusuban://projects/sample-app/holdouts")).toBe(false);
		expect(isMcpResourceAllowed("discovery", "rusuban://projects/sample-app/holdouts")).toBe(false);
		expect(isMcpResourceAllowed("qa-critic", "rusuban://projects/sample-app/holdouts")).toBe(true);
		expect(isMcpResourceAllowed("release", "rusuban://projects/sample-app/holdouts")).toBe(true);

		expect(() => assertMcpResourceAccess("dev", "rusuban://projects/sample-app/holdouts")).toThrow(
			McpAccessDeniedError,
		);
		expect(() => assertMcpToolAccess("dev", "qa_run_e2e_critical")).toThrow(McpAccessDeniedError);
		expect(() => assertMcpToolAccess("dev", "dev_probe_run")).not.toThrow();
	});

	it("filters holdout scenarios and redacts holdout evidence details for dev", () => {
		const filtered = filterCatalogForRole("dev", [
			{
				id: "public-1",
				title: "Public check",
				domain: "core",
				priority: "P0",
				gate: "smoke-core",
				mode: "static",
				watchPaths: [],
				platforms: ["macos"],
			},
			{
				id: "holdout-1",
				title: "Secret holdout scenario",
				domain: "persistence",
				priority: "P1",
				gate: "core",
				mode: "static",
				watchPaths: [],
				platforms: ["macos"],
				holdout: true,
			},
		]);
		expect(filtered.map((s) => s.id)).toEqual(["public-1"]);

		const bundle: EvidenceBundle = {
			bundleId: "b-1",
			project: "sample-app",
			ref: "v2.6.0-rc.2",
			binarySha256: SHA,
			platform: "macos",
			engine: "e2e-computer-use",
			artifacts: [
				{
					id: "a-pub",
					kind: "screenshot",
					scenarioId: "public-1",
					r2Key: "pub.png",
					mimeType: "image/png",
				},
				{
					id: "a-holdout",
					kind: "video",
					scenarioId: "holdout-1",
					r2Key: "secret.mp4",
					mimeType: "video/mp4",
				},
			],
			mechanicalChecks: [
				{
					id: "m-1",
					name: "Holdout step failed",
					scenarioId: "holdout-1",
					status: "failed",
					durationMs: 1200,
					message: "Secret step assertion failed",
				},
			],
			criticalReview: {
				reviewer: "qa-critic",
				satisfactionScore: 60,
				summary: "Found holdout issue",
				passed: false,
				defects: [
					{
						id: "d-1",
						scenarioId: "holdout-1",
						severity: "major",
						title: "Holdout crash",
						description: "Crashed on secret input",
					},
				],
				reviewedAt: NOW,
			},
			createdAt: NOW,
		};

		const redacted = redactEvidenceForRole("dev", bundle, new Set(["holdout-1"]));
		expect(redacted.artifacts.map((a) => a.id)).toEqual(["a-pub"]);
		expect(redacted.mechanicalChecks[0]?.name).toBe("[REDACTED HOLDOUT CHECK]");
		expect(redacted.mechanicalChecks[0]?.scenarioId).toBeUndefined();
		expect(redacted.criticalReview?.summary).toBe("[REDACTED HOLDOUT REVIEW SUMMARY]");
		expect(redacted.criticalReview?.defects[0]?.title).toBe("[REDACTED HOLDOUT DEFECT]");
		expect(redacted.criticalReview?.defects[0]?.scenarioId).toBeUndefined();
		expect(redacted.criticalReview?.defects[0]?.artifactId).toBeUndefined();

		const fullForCritic = redactEvidenceForRole("qa-critic", bundle, new Set(["holdout-1"]));
		expect(fullForCritic.artifacts).toHaveLength(2);
		expect(fullForCritic.criticalReview?.defects[0]?.title).toBe("Holdout crash");
	});
});
