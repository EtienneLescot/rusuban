import { z } from "zod";
import {
	IsoDateTimeSchema,
	ScenarioGateSchema,
	ScenarioPrioritySchema,
	Sha256Schema,
	TargetOsSchema,
} from "./common.js";

export const EvidenceEngineSchema = z.enum(["refract", "e2e-computer-use", "dev-probe", "ci"]);
export type EvidenceEngine = z.infer<typeof EvidenceEngineSchema>;

export const EvidencePlatformSchema = z.enum(["macos", "windows", "linux", "web"]);
export type EvidencePlatform = z.infer<typeof EvidencePlatformSchema>;

export const ArtifactKindSchema = z.enum([
	"screenshot",
	"video",
	"contact-sheet",
	"metrics",
	"log",
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const FfprobeMetadataSchema = z.object({
	codec: z.string().min(1).optional(),
	fps: z.number().nonnegative().optional(),
	durationSec: z.number().nonnegative().optional(),
	width: z.number().int().positive().optional(),
	height: z.number().int().positive().optional(),
	hasAudio: z.boolean().optional(),
	audioCodec: z.string().min(1).optional(),
	bitrate: z.number().nonnegative().optional(),
});
export type FfprobeMetadata = z.infer<typeof FfprobeMetadataSchema>;

export const SsimMetadataSchema = z.object({
	minSsim: z.number().min(0).max(1).optional(),
	meanSsim: z.number().min(0).max(1).optional(),
	frozenFrameRuns: z.number().int().nonnegative().optional(),
	maxFrozenFrameRun: z.number().int().nonnegative().optional(),
	blackFrameCount: z.number().int().nonnegative().optional(),
	monotonicTimecode: z.boolean().optional(),
	decodeExitCode: z.number().int().optional(),
});
export type SsimMetadata = z.infer<typeof SsimMetadataSchema>;

export const EvidenceArtifactSchema = z.object({
	id: z.string().min(1),
	kind: ArtifactKindSchema,
	scenarioId: z.string().min(1).optional(),
	r2Key: z.string().min(1),
	url: z.string().min(1).optional(),
	mimeType: z.string().min(1),
	sizeBytes: z.number().int().nonnegative().optional(),
	sha256: Sha256Schema.optional(),
	ffprobe: FfprobeMetadataSchema.optional(),
	ssim: SsimMetadataSchema.optional(),
	createdAt: IsoDateTimeSchema.optional(),
});
export type EvidenceArtifact = z.infer<typeof EvidenceArtifactSchema>;

export const MechanicalCheckStatusSchema = z.enum([
	"passed",
	"failed",
	"skipped",
	"pending",
	"other",
]);
export type MechanicalCheckStatus = z.infer<typeof MechanicalCheckStatusSchema>;

export const MechanicalCheckSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	scenarioId: z.string().min(1).optional(),
	status: MechanicalCheckStatusSchema,
	durationMs: z.number().nonnegative(),
	message: z.string().optional(),
	trace: z.string().optional(),
	assertions: z.record(z.string(), z.unknown()).optional(),
});
export type MechanicalCheck = z.infer<typeof MechanicalCheckSchema>;

export const DefectSeveritySchema = z.enum(["blocker", "critical", "major", "minor", "nit"]);
export type DefectSeverity = z.infer<typeof DefectSeveritySchema>;

export const CriticalDefectSchema = z.object({
	id: z.string().min(1),
	scenarioId: z.string().min(1).optional(),
	severity: DefectSeveritySchema,
	title: z.string().min(1),
	description: z.string().min(1),
	videoTimestampSec: z.number().nonnegative().optional(),
	artifactId: z.string().min(1).optional(),
	expected: z.string().optional(),
	actual: z.string().optional(),
});
export type CriticalDefect = z.infer<typeof CriticalDefectSchema>;

export const CriticalReviewSchema = z.object({
	reviewer: z.string().min(1),
	satisfactionScore: z.number().min(0).max(100),
	summary: z.string().min(1),
	passed: z.boolean(),
	defects: z.array(CriticalDefectSchema),
	reviewedAt: IsoDateTimeSchema,
});
export type CriticalReview = z.infer<typeof CriticalReviewSchema>;

export const CtrfSummarySchema = z.object({
	tool: z.object({
		name: z.string().min(1),
		version: z.string().optional(),
	}),
	summary: z.object({
		tests: z.number().int().nonnegative(),
		passed: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		pending: z.number().int().nonnegative(),
		skipped: z.number().int().nonnegative(),
		other: z.number().int().nonnegative().default(0),
		start: z.number().nonnegative(),
		stop: z.number().nonnegative(),
	}),
});
export type CtrfSummary = z.infer<typeof CtrfSummarySchema>;

export const EvidenceBundleSchema = z.object({
	bundleId: z.string().min(1),
	project: z.string().min(1),
	ref: z.string().min(1),
	releaseTag: z.string().min(1).optional(),
	featureId: z.string().min(1).optional(),
	runId: z.string().min(1).optional(),
	runnerId: z.string().min(1).optional(),
	binarySha256: Sha256Schema,
	platform: EvidencePlatformSchema,
	engine: EvidenceEngineSchema,
	ctrf: CtrfSummarySchema.optional(),
	artifacts: z.array(EvidenceArtifactSchema),
	mechanicalChecks: z.array(MechanicalCheckSchema),
	criticalReview: CriticalReviewSchema.optional(),
	createdAt: IsoDateTimeSchema,
});
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;

export const HoldoutScenarioSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	title: z.string().min(1),
	domain: z.string().min(1),
	priority: ScenarioPrioritySchema,
	gate: ScenarioGateSchema,
	platforms: z.array(TargetOsSchema).min(1),
	preconditions: z.array(z.string()).default([]),
	steps: z.array(z.string().min(1)).min(1),
	rubric: z.array(z.string().min(1)).min(1),
	hiddenFromDev: z.literal(true).default(true),
	createdAt: IsoDateTimeSchema,
	updatedAt: IsoDateTimeSchema,
});
export type HoldoutScenario = z.infer<typeof HoldoutScenarioSchema>;

export interface CtrfReport {
	results: {
		tool: { name: string; version?: string };
		summary: {
			tests: number;
			passed: number;
			failed: number;
			pending: number;
			skipped: number;
			other: number;
			start: number;
			stop: number;
		};
		tests: Array<{
			name: string;
			status: MechanicalCheckStatus;
			duration: number;
			message?: string;
			trace?: string;
			suite?: string;
		}>;
		extra: {
			bundleId: string;
			project: string;
			ref: string;
			binarySha256: string;
			platform: EvidencePlatform;
			engine: EvidenceEngine;
			criticalReview?: CriticalReview;
		};
	};
}

/**
 * Converts an EvidenceBundle into a standard CTRF (Common Test Report Format) report.
 */
export function toCtrfReport(bundle: EvidenceBundle): CtrfReport {
	const createdMs = Date.parse(bundle.createdAt);
	const totalDuration = bundle.mechanicalChecks.reduce((acc, c) => acc + c.durationMs, 0);
	const counts = {
		tests: bundle.mechanicalChecks.length,
		passed: 0,
		failed: 0,
		pending: 0,
		skipped: 0,
		other: 0,
	};
	for (const check of bundle.mechanicalChecks) {
		counts[check.status] += 1;
	}
	const start = bundle.ctrf?.summary.start ?? (Number.isFinite(createdMs) ? createdMs : 0);
	const stop = bundle.ctrf?.summary.stop ?? start + totalDuration;

	return {
		results: {
			tool: bundle.ctrf?.tool ?? { name: `rusuban-${bundle.engine}` },
			summary: bundle.ctrf?.summary ?? {
				...counts,
				start,
				stop,
			},
			tests: bundle.mechanicalChecks.map((check) => ({
				name: check.name,
				status: check.status,
				duration: check.durationMs,
				...(check.message !== undefined ? { message: check.message } : {}),
				...(check.trace !== undefined ? { trace: check.trace } : {}),
				...(check.scenarioId !== undefined ? { suite: check.scenarioId } : {}),
			})),
			extra: {
				bundleId: bundle.bundleId,
				project: bundle.project,
				ref: bundle.ref,
				binarySha256: bundle.binarySha256,
				platform: bundle.platform,
				engine: bundle.engine,
				...(bundle.criticalReview !== undefined ? { criticalReview: bundle.criticalReview } : {}),
			},
		},
	};
}
