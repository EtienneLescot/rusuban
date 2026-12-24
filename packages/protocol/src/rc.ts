import { z } from "zod";
import {
	ActorSchema,
	IsoDateTimeSchema,
	normalizeSha256,
	type RcTransferMode,
	RcTransferModeSchema,
	type RcVerdictKind,
	RcVerdictKindSchema,
	ScenarioGateSchema,
	ScenarioModeSchema,
	type ScenarioPriority,
	ScenarioPrioritySchema,
	type ScenarioStatus,
	ScenarioStatusSchema,
	Sha256Schema,
	type TargetId,
	TargetIdSchema,
} from "./common.js";

export const ScenarioCatalogEntrySchema = z.object({
	id: z.string().min(1),
	title: z.string().min(1),
	domain: z.string().min(1),
	priority: ScenarioPrioritySchema,
	gate: ScenarioGateSchema,
	mode: ScenarioModeSchema,
	watchPaths: z.array(z.string().min(1)).default([]),
	platforms: z.array(TargetIdSchema).min(1),
	holdout: z.boolean().optional(),
});
export type ScenarioCatalogEntry = z.infer<typeof ScenarioCatalogEntrySchema>;

export const WaiverSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	releaseTag: z.string().min(1),
	scenarioId: z.string().min(1),
	platform: TargetIdSchema,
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
	platform: TargetIdSchema,
	status: z.enum(["PASS", "FAIL", "SKIP_ENV"]),
	binarySha256: Sha256Schema,
	bundleId: z.string().min(1).optional(),
	reason: z.string().optional(),
	executedAt: IsoDateTimeSchema.optional(),
});
export type RcObservedResult = z.infer<typeof RcObservedResultSchema>;

export const RcPreviousCellSchema = z.object({
	scenarioId: z.string().min(1),
	platform: TargetIdSchema,
	status: ScenarioStatusSchema,
	binarySha256: Sha256Schema.optional(),
	bundleId: z.string().min(1).optional(),
	carriedFromRelease: z.string().min(1).optional(),
	carryOverHops: z.number().int().nonnegative().optional(),
});
export type RcPreviousCell = z.infer<typeof RcPreviousCellSchema>;

export const RcInvalidationKindSchema = z.enum([
	"global",
	"watch-path",
	"domain-blast",
	"hop-limit",
	"policy-strict",
	"smoke-core",
	"new-series",
]);
export type RcInvalidationKind = z.infer<typeof RcInvalidationKindSchema>;

export const RcCarryOverPolicySchema = z.object({
	mode: RcTransferModeSchema.default("balanced"),
	maxCarryOverHops: z.number().int().min(0).max(20).default(3),
	globalInvalidatePaths: z.array(z.string().min(1)).default([]),
	targetRoots: z.record(TargetIdSchema, z.array(z.string().min(1))).default({}),
});
export type RcCarryOverPolicy = z.infer<typeof RcCarryOverPolicySchema>;

export const RcMatrixCellSchema = z.object({
	scenarioId: z.string().min(1),
	title: z.string().min(1),
	domain: z.string().min(1),
	priority: ScenarioPrioritySchema,
	gate: ScenarioGateSchema,
	mode: ScenarioModeSchema,
	platform: TargetIdSchema,
	status: ScenarioStatusSchema,
	binarySha256: Sha256Schema.optional(),
	bundleId: z.string().min(1).optional(),
	waiverId: z.string().min(1).optional(),
	carriedFromRelease: z.string().min(1).optional(),
	carryOverHops: z.number().int().nonnegative().optional(),
	invalidatedByPaths: z.array(z.string()).optional(),
	invalidationKind: RcInvalidationKindSchema.optional(),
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
	policyMode: RcTransferModeSchema.optional(),
	globalInvalidatedBy: z.array(z.string()).optional(),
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
	expectedSha256ByPlatform: z.record(TargetIdSchema, Sha256Schema.optional()).optional(),
	currentResults: z.array(RcObservedResultSchema).default([]),
	previousResults: z.array(RcPreviousCellSchema).default([]),
	changedFiles: z.array(z.string()).default([]),
	waivers: z.array(WaiverSchema).default([]),
	evaluatedAt: IsoDateTimeSchema.optional(),
	allowP0CarryOver: z.boolean().optional(),
	policy: RcCarryOverPolicySchema.optional(),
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

/**
 * Extracts the release series prefix from an RC tag (e.g. `v3.0.0-rc.2` -> `v3.0.0`,
 * `0.0.0-native.3.0.0.rc.6` -> `0.0.0-native.3.0.0`).
 */
export function extractReleaseSeries(tag: string): string {
	return tag
		.trim()
		.toLowerCase()
		.replace(/(?:[.\-_])rc(?:[.\-_]?\d+)?$/i, "");
}

/**
 * Returns true when two release tags belong to the same RC series (so carry-over is eligible).
 * Cross-series transitions (e.g. `v2.5.0-rc.4` -> `v3.0.0-rc.1`) always force a 100% fresh RC1.
 */
export function isSameReleaseSeries(prevTag: string | undefined, currentTag: string): boolean {
	if (!prevTag?.trim()) return false;
	const prevSeries = extractReleaseSeries(prevTag);
	const currSeries = extractReleaseSeries(currentTag);
	return Boolean(prevSeries && currSeries && prevSeries === currSeries);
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

function cellKey(scenarioId: string, platform: TargetId): string {
	return `${scenarioId}::${platform}`;
}

function domainTargetKey(domain: string, platform: TargetId): string {
	return `${domain}::${platform}`;
}

/**
 * Filters `changedFiles` down to the files relevant to `target` using `targetRoots`:
 * - A file matching one or more target roots ONLY applies to those matching targets (target isolation).
 * - A file outside all declared target roots (shared core, API schemas, lockfiles, CI) applies to ALL targets.
 */
function resolveChangedFilesForTarget(
	target: TargetId,
	changedFiles: readonly string[],
	targetRoots: Record<string, string[]>,
): string[] {
	const rootEntries = Object.entries(targetRoots).filter(([, globs]) => globs.length > 0);
	if (rootEntries.length === 0) {
		return [...changedFiles];
	}
	const relevant: string[] = [];
	for (const file of changedFiles) {
		const owningTargets: string[] = [];
		for (const [rootTarget, globs] of rootEntries) {
			const expanded = globs.flatMap((g) => {
				const clean = normalizePosixPath(g).replace(/\/+$/, "");
				return clean.includes("*") ? [clean] : [clean, `${clean}/**`];
			});
			if (expanded.some((pattern) => matchesWatchPath(file, pattern))) {
				owningTargets.push(rootTarget);
			}
		}
		if (owningTargets.length === 0 || owningTargets.includes(target)) {
			relevant.push(file);
		}
	}
	return relevant;
}

/**
 * Pure deterministic, platform-agnostic RC gate evaluator:
 * 1. Verifies binary/artifact SHA-256 against expectedSha256ByPlatform when configured.
 * 2. Enforces 100% fresh runs on RC1 (no previous tag in the same release series).
 * 3. Applies transfer policy (`strict` | `balanced` | `surgical`):
 *    - `strict`: 100% fresh runs on every RC (zero carry-over).
 *    - `balanced`: smoke-core + previous FAILs + target-isolated watchPaths + domain blast radius + globalInvalidatePaths + hop limit.
 *    - `surgical`: smoke-core + previous FAILs + exact target-isolated watchPaths + globalInvalidatePaths + hop limit (no domain blast).
 * 4. Applies valid, non-expired human-signed waivers on non-blocker scenarios (FR-091).
 * 5. Produces deterministic PROMOTE_READY | BLOCKED_CUT_NEXT_RC | NEEDS_OWNER_DECISION verdict.
 */
export function evaluateRcGate(rawInput: EvaluateRcGateInput): RcGateVerdict {
	const input = EvaluateRcGateInputSchema.parse(rawInput);
	const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();
	const evaluatedAtMs = Date.parse(evaluatedAt);

	const policy = input.policy;
	const policyMode: RcTransferMode | undefined = policy?.mode;
	const targetRoots = policy?.targetRoots ?? {};
	const globalInvalidatedBy = policy
		? findMatchingChangedPaths(policy.globalInvalidatePaths, input.changedFiles)
		: [];
	const sameSeries = input.previousReleaseTag
		? isSameReleaseSeries(input.previousReleaseTag, input.releaseTag)
		: false;

	const expectedByPlatform = new Map<TargetId, string>();
	if (input.expectedSha256ByPlatform) {
		for (const [target, sha] of Object.entries(input.expectedSha256ByPlatform)) {
			if (sha) {
				expectedByPlatform.set(target, normalizeSha256(sha));
			}
		}
	}

	const currentMap = new Map<string, RcObservedResult>();
	for (const result of input.currentResults) {
		const key = cellKey(result.scenarioId, result.platform);
		const existing = currentMap.get(key);
		if (!existing) {
			currentMap.set(key, result);
			continue;
		}
		const existingTs = existing.executedAt ? Date.parse(existing.executedAt) : Number.NaN;
		const incomingTs = result.executedAt ? Date.parse(result.executedAt) : Number.NaN;
		if (!Number.isNaN(existingTs) && !Number.isNaN(incomingTs)) {
			if (incomingTs >= existingTs) {
				currentMap.set(key, result);
			}
		} else if (!Number.isNaN(incomingTs) || Number.isNaN(existingTs)) {
			currentMap.set(key, result);
		}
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

	// Pass 1: compute target-isolated changed files and direct watchPath hits per (scenario, target)
	// plus domain blast-radius rollup per (domain, target) for `balanced` mode.
	const changedByTargetCache = new Map<TargetId, string[]>();
	const getChangedForTarget = (target: TargetId): string[] => {
		const cached = changedByTargetCache.get(target);
		if (cached) return cached;
		const resolved = resolveChangedFilesForTarget(target, input.changedFiles, targetRoots);
		changedByTargetCache.set(target, resolved);
		return resolved;
	};

	const directHitsByCell = new Map<string, string[]>();
	const domainBlastByDomainTarget = new Map<string, Set<string>>();

	for (const entry of input.catalog) {
		for (const platform of entry.platforms) {
			const targetChanged = getChangedForTarget(platform);
			const touched = findMatchingChangedPaths(entry.watchPaths, targetChanged);
			directHitsByCell.set(cellKey(entry.id, platform), touched);
			if (touched.length > 0) {
				const dk = domainTargetKey(entry.domain, platform);
				let set = domainBlastByDomainTarget.get(dk);
				if (!set) {
					set = new Set<string>();
					domainBlastByDomainTarget.set(dk, set);
				}
				for (const f of touched) set.add(f);
			}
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

	// Pass 2: evaluate every (scenario, target) cell deterministically
	for (const entry of input.catalog) {
		for (const platform of entry.platforms) {
			const key = cellKey(entry.id, platform);
			const current = currentMap.get(key);
			const previous = prevMap.get(key);
			const waiver = waiverMap.get(key);
			const expectedSha = expectedByPlatform.get(platform);
			const touchedFiles = directHitsByCell.get(key) ?? [];
			const domainBlastFiles = Array.from(
				domainBlastByDomainTarget.get(domainTargetKey(entry.domain, platform)) ?? [],
			);

			let status: ScenarioStatus = "NOT_RUN";
			let binarySha256: string | undefined;
			let bundleId: string | undefined;
			let waiverId: string | undefined;
			let carriedFromRelease: string | undefined;
			let carryOverHops: number | undefined;
			let invalidatedByPaths: string[] | undefined;
			let invalidationKind: RcInvalidationKind | undefined;
			let sha256Mismatch = false;
			let reason: string | undefined;

			if (current) {
				const actualSha = normalizeSha256(current.binarySha256);
				binarySha256 = actualSha;
				bundleId = current.bundleId;
				if (expectedSha && actualSha !== expectedSha) {
					status = "FAIL";
					sha256Mismatch = true;
					reason = `Artifact SHA-256 mismatch on ${platform} for ${entry.id}: expected ${expectedSha}, got ${actualSha}.`;
				} else {
					status = current.status;
					carryOverHops = 0;
					reason = current.reason;
				}
			} else {
				const prevPassed =
					previous !== undefined &&
					(previous.status === "PASS" || previous.status === "CARRIED_OVER");
				const nextHops = (previous?.carryOverHops ?? 0) + 1;

				if (!prevPassed) {
					status = "NOT_RUN";
					reason =
						previous?.status === "FAIL"
							? `Previous RC failed on ${platform}; fresh run required on ${input.releaseTag}.`
							: `Scenario ${entry.id} has not run on ${platform} for ${input.releaseTag}.`;
				} else if (input.previousReleaseTag && !sameSeries) {
					status = "NOT_RUN";
					invalidationKind = "new-series";
					reason = `New release series (${input.releaseTag} vs ${input.previousReleaseTag}); 100% fresh run required.`;
				} else if (policyMode === "strict") {
					status = "NOT_RUN";
					invalidationKind = "policy-strict";
					reason = `Strict transfer policy requires a fresh run on ${input.releaseTag}.`;
				} else if (entry.gate === "smoke-core") {
					status = touchedFiles.length > 0 || globalInvalidatedBy.length > 0 ? "STALE" : "NOT_RUN";
					invalidationKind = "smoke-core";
					if (touchedFiles.length > 0) invalidatedByPaths = touchedFiles;
					else if (globalInvalidatedBy.length > 0) invalidatedByPaths = globalInvalidatedBy;
					reason = `${entry.priority}/smoke-core always requires a fresh run on ${input.releaseTag}.`;
				} else if (globalInvalidatedBy.length > 0) {
					status = "STALE";
					invalidationKind = "global";
					invalidatedByPaths = globalInvalidatedBy;
					reason = `Global invalidation triggered by shared critical paths (${globalInvalidatedBy.slice(0, 3).join(", ")}).`;
				} else if (touchedFiles.length > 0) {
					status = "STALE";
					invalidationKind = "watch-path";
					invalidatedByPaths = touchedFiles;
					reason = `Invalidated on ${platform} by changed watchPaths (${touchedFiles.join(", ")}); fresh run required.`;
				} else if (policyMode === "balanced" && domainBlastFiles.length > 0) {
					status = "STALE";
					invalidationKind = "domain-blast";
					invalidatedByPaths = domainBlastFiles;
					reason = `Invalidated by domain blast radius (${entry.domain} on ${platform}: ${domainBlastFiles.slice(0, 3).join(", ")}).`;
				} else if (policy && nextHops > policy.maxCarryOverHops) {
					status = "STALE";
					invalidationKind = "hop-limit";
					reason = `Carry-over limit reached (${policy.maxCarryOverHops} consecutive RCs max); fresh run required.`;
				} else if (!policy && entry.priority === "P0" && input.allowP0CarryOver !== true) {
					// Legacy behavior when caller omits `policy`
					status = "NOT_RUN";
					reason = `${entry.priority}/${entry.gate} requires a fresh run on ${input.releaseTag}.`;
				} else {
					status = "CARRIED_OVER";
					binarySha256 = previous.binarySha256 ? normalizeSha256(previous.binarySha256) : undefined;
					bundleId = previous.bundleId;
					carriedFromRelease = previous.carriedFromRelease ?? input.previousReleaseTag ?? "rc.prev";
					carryOverHops = nextHops;
					reason = `Carried over from ${carriedFromRelease} (hop ${nextHops}; ${platform} scope untouched).`;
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
						`${entry.id} [${platform}]: waiver cannot override artifact SHA-256 mismatch.`,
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
				...(carryOverHops !== undefined ? { carryOverHops } : {}),
				...(invalidatedByPaths !== undefined ? { invalidatedByPaths } : {}),
				...(invalidationKind !== undefined ? { invalidationKind } : {}),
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
		...(policyMode ? { policyMode } : {}),
		...(globalInvalidatedBy.length > 0 ? { globalInvalidatedBy } : {}),
		summary,
		byPriority,
		blockingReasons,
		ownerActionReasons,
		matrix,
	};
}
