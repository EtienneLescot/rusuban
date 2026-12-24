import { describe, expect, it } from "vitest";
import {
	evaluateRcGate,
	matchesWatchPath,
	type ScenarioCatalogEntry,
	type Waiver,
	WaiverSchema,
} from "./index.js";

const NOW = "2026-12-23T10:00:00Z";
const SHA_MAC = "1".repeat(64);
const SHA_WIN = "2".repeat(64);
const SHA_WRONG = "9".repeat(64);

const CATALOG: ScenarioCatalogEntry[] = [
	{
		id: "smoke-launch",
		title: "App launches and opens studio",
		domain: "core",
		priority: "P0",
		gate: "smoke-core",
		mode: "static",
		watchPaths: ["electron/**"],
		platforms: ["macos", "windows"],
	},
	{
		id: "timeline-scrub",
		title: "Timeline scrubbing stays 60fps",
		domain: "editor",
		priority: "P1",
		gate: "core",
		mode: "animated-sequence",
		watchPaths: ["src/timeline/**", "crates/compositor/**"],
		platforms: ["macos", "windows"],
	},
	{
		id: "webcam-pip",
		title: "Webcam PiP overlay",
		domain: "capture",
		priority: "P2",
		gate: "core",
		mode: "static",
		watchPaths: ["src/webcam/**"],
		platforms: ["macos", "windows"],
	},
	{
		id: "apple-picker",
		title: "macOS 15.2 Control Centre source picker",
		domain: "capture",
		priority: "P1",
		gate: "advisory",
		mode: "human-only",
		watchPaths: ["electron/native/screencapturekit/**"],
		platforms: ["macos"],
	},
];

function makeWaiver(overrides: Partial<Waiver> = {}): Waiver {
	return WaiverSchema.parse({
		id: "waiver-1",
		projectId: "sample-app",
		releaseTag: "v2.6.0-rc.2",
		scenarioId: "webcam-pip",
		platform: "windows",
		reason: "Virtual webcam driver unavailable on CI VM; verified manually",
		approvedBy: { kind: "human", id: "u-1", login: "owner-alice" },
		signature: "sig_owner_alice_20261223",
		approvedAt: "2026-12-23T09:55:00Z",
		expiresAt: "2026-12-30T00:00:00Z",
		...overrides,
	});
}

describe("RC Gate Evaluation & Smart Carry-Over", () => {
	it("matches POSIX watchPaths globs accurately", () => {
		expect(matchesWatchPath("src/timeline/Scrubber.tsx", "src/timeline/**")).toBe(true);
		expect(matchesWatchPath("src\\timeline\\Scrubber.tsx", "src/timeline/**")).toBe(true);
		expect(matchesWatchPath("src/export/Mp4.ts", "src/timeline/**")).toBe(false);
		expect(matchesWatchPath("crates/compositor/src/lib.rs", "crates/compositor/**")).toBe(true);
	});

	it("returns PROMOTE_READY when P0 passes freshly, untouched P1 carries over, and P2 is waived", () => {
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			previousReleaseTag: "v2.6.0-rc.1",
			catalog: CATALOG,
			expectedSha256ByPlatform: { macos: SHA_MAC, windows: SHA_WIN },
			changedFiles: ["src/export/encoder.ts"],
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
				{ scenarioId: "apple-picker", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
			],
			previousResults: [
				{ scenarioId: "timeline-scrub", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{
					scenarioId: "timeline-scrub",
					platform: "windows",
					status: "PASS",
					binarySha256: SHA_WIN,
				},
				{ scenarioId: "webcam-pip", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
			],
			waivers: [makeWaiver()],
			evaluatedAt: NOW,
		});

		expect(verdict.verdict).toBe("PROMOTE_READY");
		expect(verdict.summary.passed).toBe(3);
		expect(verdict.summary.carriedOver).toBe(3);
		expect(verdict.summary.waived).toBe(1);
		expect(verdict.blockingReasons).toEqual([]);
	});

	it("blocks promotion if P0 fails or smoke-core was only run in rc.(N-1)", () => {
		const missingSmoke = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			previousReleaseTag: "v2.6.0-rc.1",
			catalog: CATALOG.slice(0, 1),
			previousResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
			],
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
			],
			evaluatedAt: NOW,
		});
		expect(missingSmoke.verdict).toBe("BLOCKED_CUT_NEXT_RC");
		expect(missingSmoke.matrix.find((c) => c.platform === "windows")?.status).toBe("NOT_RUN");

		const failedP0 = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			catalog: CATALOG.slice(0, 1),
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "FAIL", binarySha256: SHA_WIN },
			],
			evaluatedAt: NOW,
		});
		expect(failedP0.verdict).toBe("BLOCKED_CUT_NEXT_RC");
		expect(failedP0.byPriority.P0.failed).toBe(1);
	});

	it("rejects mismatched binary SHA-256 even when test reported PASS", () => {
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			catalog: CATALOG.slice(0, 2),
			expectedSha256ByPlatform: { macos: SHA_MAC, windows: SHA_WIN },
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
				{
					scenarioId: "timeline-scrub",
					platform: "macos",
					status: "PASS",
					binarySha256: SHA_WRONG,
				},
				{
					scenarioId: "timeline-scrub",
					platform: "windows",
					status: "PASS",
					binarySha256: SHA_WIN,
				},
			],
			evaluatedAt: NOW,
		});

		expect(verdict.verdict).toBe("BLOCKED_CUT_NEXT_RC");
		expect(verdict.summary.sha256Mismatches).toBe(1);
		const macScrub = verdict.matrix.find(
			(c) => c.scenarioId === "timeline-scrub" && c.platform === "macos",
		);
		expect(macScrub?.status).toBe("FAIL");
		expect(macScrub?.sha256Mismatch).toBe(true);
	});

	it("marks untouched scenarios CARRIED_OVER and invalidates touched watchPaths to STALE", () => {
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			previousReleaseTag: "v2.6.0-rc.1",
			catalog: CATALOG.slice(0, 3),
			changedFiles: ["src/timeline/drag.ts"],
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
			],
			previousResults: [
				{ scenarioId: "timeline-scrub", platform: "macos", status: "PASS" },
				{ scenarioId: "timeline-scrub", platform: "windows", status: "PASS" },
				{ scenarioId: "webcam-pip", platform: "macos", status: "PASS" },
				{ scenarioId: "webcam-pip", platform: "windows", status: "PASS" },
			],
			evaluatedAt: NOW,
		});

		expect(verdict.verdict).toBe("NEEDS_OWNER_DECISION");
		expect(verdict.summary.stale).toBe(2);
		expect(verdict.summary.carriedOver).toBe(2);
		const staleCell = verdict.matrix.find((c) => c.scenarioId === "timeline-scrub");
		expect(staleCell?.status).toBe("STALE");
		expect(staleCell?.invalidatedByPaths).toEqual(["src/timeline/drag.ts"]);
	});

	it("enforces FR-091 on waivers and blocks waivers on P0/smoke-core", () => {
		expect(() =>
			WaiverSchema.parse({
				id: "bad-waiver",
				projectId: "sample-app",
				releaseTag: "v2.6.0-rc.2",
				scenarioId: "webcam-pip",
				platform: "windows",
				reason: "Agent tried to self-waive",
				approvedBy: { kind: "agent", id: "release-1", role: "release" },
				signature: "fake",
				approvedAt: NOW,
			}),
		).toThrow(/FR-091/);

		const p0Waiver = makeWaiver({ scenarioId: "smoke-launch", platform: "macos" });
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			catalog: CATALOG.slice(0, 1),
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "FAIL", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
			],
			waivers: [p0Waiver],
			evaluatedAt: NOW,
		});
		expect(verdict.verdict).toBe("BLOCKED_CUT_NEXT_RC");
		expect(verdict.blockingReasons.some((r) => r.includes("waivers cannot override"))).toBe(true);
	});

	it("ignores expired waivers and returns NEEDS_OWNER_DECISION for pending human-only checks", () => {
		const expiredWaiver = makeWaiver({ expiresAt: "2026-12-23T09:00:00Z" });
		const subset = CATALOG.filter((entry) => entry.id !== "timeline-scrub");
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			catalog: subset,
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
				{ scenarioId: "webcam-pip", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
			],
			waivers: [expiredWaiver],
			evaluatedAt: NOW,
		});
		expect(verdict.verdict).toBe("NEEDS_OWNER_DECISION");
		expect(
			verdict.matrix.find((c) => c.scenarioId === "webcam-pip" && c.platform === "windows")?.status,
		).toBe("NOT_RUN");
		expect(verdict.matrix.find((c) => c.scenarioId === "apple-picker")?.status).toBe("NOT_RUN");
	});

	it("ignores waivers signed for a different projectId", () => {
		const crossProjectWaiver = makeWaiver({ projectId: "other-project" });
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v2.6.0-rc.2",
			catalog: CATALOG.filter((entry) => entry.id === "smoke-launch" || entry.id === "webcam-pip"),
			currentResults: [
				{ scenarioId: "smoke-launch", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "smoke-launch", platform: "windows", status: "PASS", binarySha256: SHA_WIN },
				{ scenarioId: "webcam-pip", platform: "macos", status: "PASS", binarySha256: SHA_MAC },
				{ scenarioId: "webcam-pip", platform: "windows", status: "FAIL", binarySha256: SHA_WIN },
			],
			waivers: [crossProjectWaiver],
			evaluatedAt: NOW,
		});
		expect(verdict.verdict).toBe("BLOCKED_CUT_NEXT_RC");
		expect(
			verdict.matrix.find((c) => c.scenarioId === "webcam-pip" && c.platform === "windows")?.status,
		).toBe("FAIL");
	});

	it("supports agnostic targets (ios/android/web), target isolation, domain blast radius, strict/balanced/surgical modes, globalInvalidatePaths, and hop limits", () => {
		const mobileCatalog: ScenarioCatalogEntry[] = [
			{
				id: "app-smoke",
				title: "App boots cleanly",
				domain: "launch",
				priority: "P0",
				gate: "smoke-core",
				mode: "static",
				watchPaths: ["ios/App/**", "android/app/**"],
				platforms: ["ios", "android"],
			},
			{
				id: "checkout-pay",
				title: "Checkout payment flow",
				domain: "checkout",
				priority: "P0",
				gate: "release-blocker",
				mode: "animated-sequence",
				watchPaths: ["ios/Checkout/**", "android/checkout/**", "shared/billing/**"],
				platforms: ["ios", "android"],
			},
			{
				id: "checkout-receipt",
				title: "Checkout receipt view",
				domain: "checkout",
				priority: "P0",
				gate: "release-blocker",
				mode: "static",
				watchPaths: ["ios/Receipt/**", "android/receipt/**"],
				platforms: ["ios", "android"],
			},
			{
				id: "profile-settings",
				title: "Profile settings",
				domain: "profile",
				priority: "P0",
				gate: "release-blocker",
				mode: "static",
				watchPaths: ["ios/Profile/**", "android/profile/**"],
				platforms: ["ios", "android"],
			},
		];

		const prevAllPass = mobileCatalog.flatMap((s) =>
			s.platforms.map((platform) => ({
				scenarioId: s.id,
				platform,
				status: "PASS" as const,
				binarySha256: SHA_MAC,
				carryOverHops: 0,
			})),
		);

		const targetRoots = { ios: ["ios"], android: ["android"] };

		const balanced = evaluateRcGate({
			projectId: "mobile-app",
			releaseTag: "v3.0.0-rc.2",
			previousReleaseTag: "v3.0.0-rc.1",
			catalog: mobileCatalog,
			changedFiles: ["ios/Checkout/PayButton.swift"],
			previousResults: prevAllPass,
			policy: {
				mode: "balanced",
				maxCarryOverHops: 3,
				globalInvalidatePaths: ["Cargo.lock", "shared/abi/**"],
				targetRoots,
			},
			evaluatedAt: NOW,
		});
		const findCell = (v: typeof balanced, id: string, p: string) =>
			v.matrix.find((c) => c.scenarioId === id && c.platform === p);

		expect(findCell(balanced, "checkout-pay", "ios")?.status).toBe("STALE");
		expect(findCell(balanced, "checkout-pay", "ios")?.invalidationKind).toBe("watch-path");
		expect(findCell(balanced, "checkout-pay", "android")?.status).toBe("CARRIED_OVER");
		expect(findCell(balanced, "checkout-receipt", "ios")?.status).toBe("STALE");
		expect(findCell(balanced, "checkout-receipt", "ios")?.invalidationKind).toBe("domain-blast");
		expect(findCell(balanced, "checkout-receipt", "android")?.status).toBe("CARRIED_OVER");
		expect(findCell(balanced, "profile-settings", "ios")?.status).toBe("CARRIED_OVER");
		expect(findCell(balanced, "profile-settings", "android")?.status).toBe("CARRIED_OVER");

		const surgical = evaluateRcGate({
			projectId: "mobile-app",
			releaseTag: "v3.0.0-rc.2",
			previousReleaseTag: "v3.0.0-rc.1",
			catalog: mobileCatalog,
			changedFiles: ["ios/Checkout/PayButton.swift"],
			previousResults: prevAllPass,
			policy: {
				mode: "surgical",
				maxCarryOverHops: 3,
				globalInvalidatePaths: ["Cargo.lock"],
				targetRoots,
			},
			evaluatedAt: NOW,
		});
		expect(findCell(surgical, "checkout-pay", "ios")?.status).toBe("STALE");
		expect(findCell(surgical, "checkout-receipt", "ios")?.status).toBe("CARRIED_OVER");

		const strict = evaluateRcGate({
			projectId: "mobile-app",
			releaseTag: "v3.0.0-rc.2",
			previousReleaseTag: "v3.0.0-rc.1",
			catalog: mobileCatalog,
			changedFiles: ["ios/Checkout/PayButton.swift"],
			previousResults: prevAllPass,
			policy: { mode: "strict", maxCarryOverHops: 3, globalInvalidatePaths: [], targetRoots },
			evaluatedAt: NOW,
		});
		expect(strict.summary.carriedOver).toBe(0);
		expect(strict.summary.notRun).toBe(8);

		const globalHit = evaluateRcGate({
			projectId: "mobile-app",
			releaseTag: "v3.0.0-rc.2",
			previousReleaseTag: "v3.0.0-rc.1",
			catalog: mobileCatalog,
			changedFiles: ["Cargo.lock"],
			previousResults: prevAllPass,
			policy: {
				mode: "surgical",
				maxCarryOverHops: 3,
				globalInvalidatePaths: ["Cargo.lock"],
				targetRoots,
			},
			evaluatedAt: NOW,
		});
		expect(globalHit.summary.carriedOver).toBe(0);
		expect(findCell(globalHit, "profile-settings", "android")?.status).toBe("STALE");
		expect(findCell(globalHit, "profile-settings", "android")?.invalidationKind).toBe("global");

		const newSeries = evaluateRcGate({
			projectId: "mobile-app",
			releaseTag: "v3.0.0-rc.1",
			previousReleaseTag: "v2.5.0-rc.3",
			catalog: mobileCatalog,
			changedFiles: [],
			previousResults: prevAllPass,
			policy: { mode: "balanced", maxCarryOverHops: 3, globalInvalidatePaths: [], targetRoots },
			evaluatedAt: NOW,
		});
		expect(newSeries.summary.carriedOver).toBe(0);

		const hopExpired = evaluateRcGate({
			projectId: "mobile-app",
			releaseTag: "v3.0.0-rc.5",
			previousReleaseTag: "v3.0.0-rc.4",
			catalog: mobileCatalog.slice(3),
			changedFiles: [],
			previousResults: [
				{
					scenarioId: "profile-settings",
					platform: "ios",
					status: "CARRIED_OVER",
					carriedFromRelease: "v3.0.0-rc.1",
					carryOverHops: 3,
				},
			],
			policy: { mode: "balanced", maxCarryOverHops: 3, globalInvalidatePaths: [], targetRoots },
			evaluatedAt: NOW,
		});
		expect(findCell(hopExpired, "profile-settings", "ios")?.status).toBe("STALE");
		expect(findCell(hopExpired, "profile-settings", "ios")?.invalidationKind).toBe("hop-limit");
	});

	it("keeps the newest executedAt result even when currentResults are sorted newest-first (DESC)", () => {
		const verdict = evaluateRcGate({
			projectId: "sample-app",
			releaseTag: "v3.0.0-rc.1",
			catalog: [CATALOG[0]],
			expectedSha256ByPlatform: { macos: SHA_MAC, windows: SHA_WIN },
			currentResults: [
				{
					scenarioId: "smoke-launch",
					platform: "macos",
					status: "PASS",
					binarySha256: SHA_MAC,
					bundleId: "bundle-new-pass",
					executedAt: "2026-12-24T19:17:10.000Z",
				},
				{
					scenarioId: "smoke-launch",
					platform: "macos",
					status: "FAIL",
					binarySha256: SHA_MAC,
					bundleId: "bundle-old-fail",
					executedAt: "2026-12-24T19:15:58.000Z",
				},
				{
					scenarioId: "smoke-launch",
					platform: "windows",
					status: "FAIL",
					binarySha256: SHA_WIN,
					bundleId: "bundle-win-old-fail",
					executedAt: "2026-12-24T19:15:58.000Z",
				},
				{
					scenarioId: "smoke-launch",
					platform: "windows",
					status: "PASS",
					binarySha256: SHA_WIN,
					bundleId: "bundle-win-new-pass",
					executedAt: "2026-12-24T19:17:10.000Z",
				},
			],
			evaluatedAt: NOW,
		});

		expect(verdict.verdict).toBe("PROMOTE_READY");
		const macCell = verdict.matrix.find(
			(c) => c.scenarioId === "smoke-launch" && c.platform === "macos",
		);
		const winCell = verdict.matrix.find(
			(c) => c.scenarioId === "smoke-launch" && c.platform === "windows",
		);
		expect(macCell?.status).toBe("PASS");
		expect(macCell?.bundleId).toBe("bundle-new-pass");
		expect(winCell?.status).toBe("PASS");
		expect(winCell?.bundleId).toBe("bundle-win-new-pass");
	});
});
