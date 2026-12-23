import { z } from "zod";
import {
	ActorSchema,
	IsoDateTimeSchema,
	normalizeSha256,
	type RcVerdictKind,
	RcVerdictKindSchema,
	ScenarioGateSchema,
	ScenarioModeSchema,
	type ScenarioPriority,
	ScenarioPrioritySchema,
	type ScenarioStatus,
	ScenarioStatusSchema,
	Sha256Schema,
	type TargetOs,
	TargetOsSchema,
} from "./common.js";

export const ScenarioCatalogEntrySchema = z.object({
	id: z.string().min(1),
	title: z.string().min(1),
	domain: z.string().min(1),
	priority: ScenarioPrioritySchema,
	gate: ScenarioGateSchema,
	mode: ScenarioModeSchema,
	watchPaths: z.array(z.string().min(1)).default([]),
	platforms: z.array(TargetOsSchema).min(1),
	holdout: z.boolean().optional(),
});
export type ScenarioCatalogEntry = z.infer<typeof ScenarioCatalogEntrySchema>;

export const WaiverSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	releaseTag: z.string().min(1),
	scenarioId: z.string().min(1),
	platform: TargetOsSchema,
	reason: z.string().min(1),
	approvedBy: ActorSchema.refine((actor) => actor.kind === "human", {
		message: "FR-091: Waivers must be approved by a human actor (agents cannot self-approve).",
	}),
	signature: z.string().min(1),
	approvedAt: IsoDateTimeSchema,
	expiresAt: IsoDateTimeSchema.optional(),
});
export type Waiver = z.infer<typeof WaiverSchema>;

export const RcObservedResultSchema = z.object({
	scenarioId: z.string().min(1),
	platform: TargetOsSchema,
	status: z.enum(["PASS", "FAIL", "SKIP_ENV"]),
	binarySha256: Sha256Schema,
	bundleId: z.string().min(1).optional(),
	reason: z.string().optional(),
	executedAt: IsoDateTimeSchema.optional(),
});
export type RcObservedResult = z.infer<typeof RcObservedResultSchema>;

export const RcPreviousCellSchema = z.object({
	scenarioId: z.string().min(1),
	platform: TargetOsSchema,
	status: ScenarioStatusSchema,
	binarySha256: Sha256Schema.optional(),
	bundleId: z.string().min(1).optional(),
});
export type RcPreviousCell = z.infer<typeof RcPreviousCellSchema>;

export const RcMatrixCellSchema = z.object({
	scenarioId: z.string().min(1),
	title: z.string().min(1),
	domain: z.string().min(1),
	priority: ScenarioPrioritySchema,
	gate: ScenarioGateSchema,
	mode: ScenarioModeSchema,
	platform: TargetOsSchema,
	status: ScenarioStatusSchema,
	binarySha256: Sha256Schema.optional(),
	bundleId: z.string().min(1).optional(),
	waiverId: z.string().min(1).optional(),
	carriedFromRelease: z.string().min(1).optional(),
	invalidatedByPaths: z.array(z.string()).optional(),
	sha256Mismatch: z.boolean().optional(),
	reason: z.string().optional(),
});
export type RcMatrixCell = z.infer<typeof RcMatrixCellSchema>;

export const RcStatusCountsSchema = z.object({
	total: z.number().int().nonnegative(),
	passed: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	carriedOver: z.number().int().nonnegative(),
	stale: z.number().int().nonnegative(),
	skipEnv: z.number().int().nonnegative(),
	waived: z.number().int().nonnegative(),
	notRun: z.number().int().nonnegative(),
	sha256Mismatches: z.number().int().nonnegative(),
});
export type RcStatusCounts = z.infer<typeof RcStatusCountsSchema>;

export const RcGateVerdictSchema = z.object({
	projectId: z.string().min(1),
	releaseTag: z.string().min(1),
	previousReleaseTag: z.string().min(1).optional(),
	evaluatedAt: IsoDateTimeSchema,
	verdict: RcVerdictKindSchema,
	summary: RcStatusCountsSchema,
	byPriority: z.object({
		P0: RcStatusCountsSchema,
		P1: RcStatusCountsSchema,
		P2: RcStatusCountsSchema,
		P3: RcStatusCountsSchema,
	}),
	blockingReasons: z.array(z.string()),
	ownerActionReasons: z.array(z.string()),
	matrix: z.array(RcMatrixCellSchema),
});
export type RcGateVerdict = z.infer<typeof RcGateVerdictSchema>;

export const EvaluateRcGateInputSchema = z.object({
	projectId: z.string().min(1),
	releaseTag: z.string().min(1),
	previousReleaseTag: z.string().min(1).optional(),
	catalog: z.array(ScenarioCatalogEntrySchema),
	expectedSha256ByPlatform: z
		.object({
			macos: Sha256Schema.optional(),
			windows: Sha256Schema.optional(),
			linux: Sha256Schema.optional(),
		})
		.optional(),
	currentResults: z.array(RcObservedResultSchema).default([]),
	previousResults: z.array(RcPreviousCellSchema).default([]),
	changedFiles: z.array(z.string()).default([]),
	waivers: z.array(WaiverSchema).default([]),
	evaluatedAt: IsoDateTimeSchema.optional(),
	allowP0CarryOver: z.boolean().optional(),
});
export type EvaluateRcGateInput = z.input<typeof EvaluateRcGateInputSchema>;

function emptyCounts(): RcStatusCounts {
	return {
		total: 0,
		passed: 0,
		failed: 0,
		carriedOver: 0,
		stale: 0,
		skipEnv: 0,
		waived: 0,
		notRun: 0,
		sha256Mismatches: 0,
	};
}

function recordStatusCount(
	counts: RcStatusCounts,
	status: ScenarioStatus,
	mismatch: boolean,
): void {
	counts.total += 1;
	if (mismatch) {
		counts.sha256Mismatches += 1;
	}
	switch (status) {
		case "PASS":
			counts.passed += 1;
			break;
		case "FAIL":
			counts.failed += 1;
			break;
		case "CARRIED_OVER":
			counts.carriedOver += 1;
			break;
		case "STALE":
			counts.stale += 1;
			break;
		case "SKIP_ENV":
			counts.skipEnv += 1;
			break;
		case "WAIVED":
			counts.waived += 1;
			break;
		case "NOT_RUN":
			counts.notRun += 1;
			break;
	}
}

function normalizePosixPath(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
	const normalized = normalizePosixPath(pattern);
	let regex = "^";
	let i = 0;
	while (i < normalized.length) {
		const ch = normalized.charAt(i);
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 3;
					continue;
				}
				regex += ".*";
				i += 2;
				continue;
			}
			regex += "[^/]*";
			i += 1;
			continue;
		}
		if (ch === "?") {
			regex += "[^/]";
			i += 1;
			continue;
		}
		if ("\\^$.|+()[]{}".includes(ch)) {
			regex += `\\${ch}`;
		} else {
			regex += ch;
		}
		i += 1;
	}
	regex += "$";
	return new RegExp(regex);
}

/**
 * Deterministic POSIX glob matcher for watchPaths vs changedFiles.
 * Supports `*`, `**`, and `?`.
 */
export function matchesWatchPath(filePath: string, pattern: string): boolean {
	const normalizedFile = normalizePosixPath(filePath);
	const normalizedPattern = normalizePosixPath(pattern);
	if (!normalizedPattern) return false;
	return globToRegExp(normalizedPattern).test(normalizedFile);
}

function findMatchingChangedPaths(
	watchPaths: readonly string[],
	changedFiles: readonly string[],
): string[] {
	if (watchPaths.length === 0 || changedFiles.length === 0) {
		return [];
	}
	const matches: string[] = [];
	for (const file of changedFiles) {
		if (watchPaths.some((pattern) => matchesWatchPath(file, pattern))) {
			matches.push(normalizePosixPath(file));
		}
	}
	return matches;
}

function isWaivable(entry: ScenarioCatalogEntry): boolean {
	return entry.priority !== "P0" && entry.gate !== "smoke-core" && entry.gate !== "release-blocker";
}

function isWaiverValid(waiver: Waiver, evaluatedAtMs: number): boolean {
	if (waiver.approvedBy.kind !== "human") {
		return false;
	}
	if (!waiver.signature.trim()) {
		return false;
	}
	if (waiver.expiresAt !== undefined) {
		const expMs = Date.parse(waiver.expiresAt);
		if (!Number.isFinite(expMs) || expMs <= evaluatedAtMs) {
			return false;
		}
	}
	return true;
}

function cellKey(scenarioId: string, platform: TargetOs): string {
	return `${scenarioId}::${platform}`;
}

/**
 * Pure deterministic RC gate evaluator:
 * 1. Verifies binary SHA-256 against expectedSha256ByPlatform when configured (rejects stale/mismatched builds).
 * 2. Requires fresh PASS for P0 (unless allowP0CarryOver is explicitly true) and for all `smoke-core` gates.
 * 3. Applies Smart Carry-Over from rc.(N-1) when watchPaths do not match changedFiles.
 * 4. Marks previously passed scenarios as STALE when any watchPath matches changedFiles.
 * 5. Applies valid, non-expired human-signed waivers on non-blocker (non-P0 / non-smoke-core / non-release-blocker) scenarios.
 * 6. Produces deterministic PROMOTE_READY | BLOCKED_CUT_NEXT_RC | NEEDS_OWNER_DECISION verdict.
 */
export function evaluateRcGate(rawInput: EvaluateRcGateInput): RcGateVerdict {
	const input = EvaluateRcGateInputSchema.parse(rawInput);
	const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();
	const evaluatedAtMs = Date.parse(evaluatedAt);

	const expectedByPlatform = new Map<TargetOs, string>();
	if (input.expectedSha256ByPlatform) {
		for (const [os, sha] of Object.entries(input.expectedSha256ByPlatform)) {
			if (sha) {
				expectedByPlatform.set(os as TargetOs, normalizeSha256(sha));
			}
		}
	}

	const currentMap = new Map<string, RcObservedResult>();
	for (const result of input.currentResults) {
		currentMap.set(cellKey(result.scenarioId, result.platform), result);
	}

	const prevMap = new Map<string, RcPreviousCell>();
	for (const prev of input.previousResults) {
		prevMap.set(cellKey(prev.scenarioId, prev.platform), prev);
	}

	const waiverMap = new Map<string, Waiver>();
	for (const waiver of input.waivers) {
		if (
			waiver.projectId === input.projectId &&
			waiver.releaseTag === input.releaseTag &&
			isWaiverValid(waiver, evaluatedAtMs)
		) {
			waiverMap.set(cellKey(waiver.scenarioId, waiver.platform), waiver);
		}
	}

	const summary = emptyCounts();
	const byPriority: Record<ScenarioPriority, RcStatusCounts> = {
		P0: emptyCounts(),
		P1: emptyCounts(),
		P2: emptyCounts(),
		P3: emptyCounts(),
	};
	const matrix: RcMatrixCell[] = [];
	const blockingReasons: string[] = [];
	const ownerActionReasons: string[] = [];

	for (const entry of input.catalog) {
		const touchedFiles = findMatchingChangedPaths(entry.watchPaths, input.changedFiles);

		for (const platform of entry.platforms) {
			const key = cellKey(entry.id, platform);
			const current = currentMap.get(key);
			const previous = prevMap.get(key);
			const waiver = waiverMap.get(key);
			const expectedSha = expectedByPlatform.get(platform);

			let status: ScenarioStatus = "NOT_RUN";
			let binarySha256: string | undefined;
			let bundleId: string | undefined;
			let waiverId: string | undefined;
			let carriedFromRelease: string | undefined;
			let invalidatedByPaths: string[] | undefined;
			let sha256Mismatch = false;
			let reason: string | undefined;

			if (current) {
				const actualSha = normalizeSha256(current.binarySha256);
				binarySha256 = actualSha;
				bundleId = current.bundleId;
				if (expectedSha && actualSha !== expectedSha) {
					status = "FAIL";
					sha256Mismatch = true;
					reason = `Binary SHA-256 mismatch on ${platform} for ${entry.id}: expected ${expectedSha}, got ${actualSha}.`;
				} else {
					status = current.status;
					reason = current.reason;
				}
			} else {
				const prevPassed =
					previous !== undefined &&
					(previous.status === "PASS" || previous.status === "CARRIED_OVER");
				const requiresFreshRun =
					entry.gate === "smoke-core" ||
					(entry.priority === "P0" && input.allowP0CarryOver !== true);

				if (touchedFiles.length > 0 && prevPassed) {
					status = "STALE";
					invalidatedByPaths = touchedFiles;
					reason = `Invalidated by changed watchPaths (${touchedFiles.join(", ")}); fresh run required.`;
				} else if (prevPassed && !requiresFreshRun) {
					status = "CARRIED_OVER";
					binarySha256 = previous.binarySha256 ? normalizeSha256(previous.binarySha256) : undefined;
					bundleId = previous.bundleId;
					carriedFromRelease = input.previousReleaseTag ?? "rc.prev";
					reason = `Carried over from ${carriedFromRelease} (watchPaths untouched).`;
				} else if (prevPassed && requiresFreshRun) {
					status = touchedFiles.length > 0 ? "STALE" : "NOT_RUN";
					if (touchedFiles.length > 0) {
						invalidatedByPaths = touchedFiles;
					}
					reason = `${entry.priority}/${entry.gate} requires a fresh run on ${input.releaseTag}.`;
				} else {
					status = "NOT_RUN";
					reason = `Scenario ${entry.id} has not run on ${platform} for ${input.releaseTag}.`;
				}
			}

			// Apply human-signed waiver only if not a SHA-256 mismatch and scenario is waivable
			if (
				(status === "FAIL" ||
					status === "STALE" ||
					status === "NOT_RUN" ||
					status === "SKIP_ENV") &&
				waiver
			) {
				if (sha256Mismatch) {
					blockingReasons.push(
						`${entry.id} [${platform}]: waiver cannot override binary SHA-256 mismatch.`,
					);
				} else if (!isWaivable(entry)) {
					blockingReasons.push(
						`${entry.id} [${platform}]: waivers cannot override ${entry.priority}/${entry.gate} gate.`,
					);
				} else {
					status = "WAIVED";
					waiverId = waiver.id;
					reason = `Waived by ${waiver.approvedBy.login ?? waiver.approvedBy.id}: ${waiver.reason}`;
				}
			}

			// Classify blocking vs owner decision reasons
			if (sha256Mismatch) {
				blockingReasons.push(reason ?? `${entry.id} [${platform}]: SHA-256 mismatch.`);
			} else if (status === "FAIL") {
				if (entry.gate === "advisory") {
					ownerActionReasons.push(
						`${entry.id} [${platform}]: advisory failure requires owner review or waiver.`,
					);
				} else {
					blockingReasons.push(
						`${entry.id} [${platform}] (${entry.priority}/${entry.gate}): failed${reason ? ` — ${reason}` : "."}`,
					);
				}
			} else if (status === "STALE" || status === "NOT_RUN" || status === "SKIP_ENV") {
				if (entry.mode === "human-only") {
					ownerActionReasons.push(
						`${entry.id} [${platform}]: human-only verification pending (${status}).`,
					);
				} else if (
					entry.priority === "P0" ||
					entry.gate === "smoke-core" ||
					entry.gate === "release-blocker"
				) {
					blockingReasons.push(
						`${entry.id} [${platform}] (${entry.priority}/${entry.gate}): required scenario is ${status}.`,
					);
				} else {
					ownerActionReasons.push(
						`${entry.id} [${platform}] (${entry.priority}/${entry.gate}): ${status} — run or grant waiver.`,
					);
				}
			}

			recordStatusCount(summary, status, sha256Mismatch);
			recordStatusCount(byPriority[entry.priority], status, sha256Mismatch);

			matrix.push({
				scenarioId: entry.id,
				title: entry.title,
				domain: entry.domain,
				priority: entry.priority,
				gate: entry.gate,
				mode: entry.mode,
				platform,
				status,
				...(binarySha256 !== undefined ? { binarySha256 } : {}),
				...(bundleId !== undefined ? { bundleId } : {}),
				...(waiverId !== undefined ? { waiverId } : {}),
				...(carriedFromRelease !== undefined ? { carriedFromRelease } : {}),
				...(invalidatedByPaths !== undefined ? { invalidatedByPaths } : {}),
				...(sha256Mismatch ? { sha256Mismatch } : {}),
				...(reason !== undefined ? { reason } : {}),
			});
		}
	}

	let verdict: RcVerdictKind;
	if (blockingReasons.length > 0) {
		verdict = "BLOCKED_CUT_NEXT_RC";
	} else if (ownerActionReasons.length > 0) {
		verdict = "NEEDS_OWNER_DECISION";
	} else {
		verdict = "PROMOTE_READY";
	}

	return {
		projectId: input.projectId,
		releaseTag: input.releaseTag,
		...(input.previousReleaseTag !== undefined
			? { previousReleaseTag: input.previousReleaseTag }
			: {}),
		evaluatedAt,
		verdict,
		summary,
		byPriority,
		blockingReasons,
		ownerActionReasons,
		matrix,
	};
}
