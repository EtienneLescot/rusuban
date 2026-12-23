import { describe, expect, it } from "vitest";
import { EvidenceBundleSchema, HoldoutScenarioSchema, toCtrfReport } from "./index.js";

const NOW = "2026-12-23T10:00:00Z";
const SHA = "b".repeat(64);

describe("EvidenceBundle & CTRF compatibility", () => {
	it("validates EvidenceBundleSchema with ffprobe/SSIM metadata and converts to CTRF", () => {
		const bundle = EvidenceBundleSchema.parse({
			bundleId: "bundle-rc2-mac-1",
			project: "sample-app",
			ref: "v2.6.0-rc.2",
			releaseTag: "v2.6.0-rc.2",
			binarySha256: SHA,
			platform: "macos",
			engine: "refract",
			artifacts: [
				{
					id: "art-video-1",
					kind: "video",
					scenarioId: "timeline-scrub",
					r2Key: "sample-app/v2.6.0-rc.2/macos/timeline-scrub.mp4",
					mimeType: "video/mp4",
					sizeBytes: 1_245_000,
					ffprobe: {
						codec: "h264",
						fps: 60,
						durationSec: 4.2,
						width: 1920,
						height: 1080,
						hasAudio: false,
					},
					ssim: {
						minSsim: 0.96,
						meanSsim: 0.99,
						frozenFrameRuns: 0,
						maxFrozenFrameRun: 1,
						blackFrameCount: 0,
						monotonicTimecode: true,
						decodeExitCode: 0,
					},
				},
				{
					id: "art-sheet-1",
					kind: "contact-sheet",
					scenarioId: "timeline-scrub",
					r2Key: "sample-app/v2.6.0-rc.2/macos/timeline-scrub.sheet.png",
					mimeType: "image/png",
				},
			],
			mechanicalChecks: [
				{
					id: "chk-1",
					name: "timeline-scrub monotonic timecode",
					scenarioId: "timeline-scrub",
					status: "passed",
					durationMs: 4200,
				},
				{
					id: "chk-2",
					name: "export audio sync",
					scenarioId: "export-sync",
					status: "failed",
					durationMs: 8100,
					message: "Audio offset drifted by 180ms",
				},
			],
			criticalReview: {
				reviewer: "qa-critic-agent",
				satisfactionScore: 72,
				summary: "Scrubbing is smooth; audio drift visible at 3.4s",
				passed: false,
				defects: [
					{
						id: "def-1",
						scenarioId: "export-sync",
						severity: "major",
						title: "Audio desync near clip boundary",
						description: "Waveform lags cursor by ~180ms during rapid scrub.",
						videoTimestampSec: 3.4,
						artifactId: "art-video-1",
					},
				],
				reviewedAt: NOW,
			},
			createdAt: NOW,
		});

		const ctrf = toCtrfReport(bundle);
		expect(ctrf.results.tool.name).toBe("rusuban-refract");
		expect(ctrf.results.summary.tests).toBe(2);
		expect(ctrf.results.summary.passed).toBe(1);
		expect(ctrf.results.summary.failed).toBe(1);
		expect(ctrf.results.tests[1]?.suite).toBe("export-sync");
		expect(ctrf.results.extra.criticalReview?.defects[0]?.videoTimestampSec).toBe(3.4);
	});

	it("validates HoldoutScenarioSchema", () => {
		const holdout = HoldoutScenarioSchema.parse({
			id: "holdout-crash-recovery",
			projectId: "sample-app",
			title: "Recover unsaved project after abrupt quit",
			domain: "persistence",
			priority: "P1",
			gate: "core",
			platforms: ["macos", "windows"],
			preconditions: ["App open with unsaved recording"],
			steps: ["Force-quit process", "Relaunch app", "Verify recovery prompt"],
			rubric: ["Zero data loss on timeline tracks"],
			createdAt: NOW,
			updatedAt: NOW,
		});
		expect(holdout.hiddenFromDev).toBe(true);
	});
});
