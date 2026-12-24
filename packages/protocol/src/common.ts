import { z } from "zod";

export const TargetOsSchema = z.enum(["macos", "windows", "linux"]);
export type TargetOs = z.infer<typeof TargetOsSchema>;

/**
 * Platform-agnostic qualification target identifier (e.g. "macos", "windows", "linux",
 * "ios", "android", "web", "chromium", "webkit", "api", "cli").
 */
export const TargetIdSchema = z
	.string()
	.min(1)
	.regex(
		/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
		"Expected an alphanumeric target identifier (e.g. web, ios, android, macos, api)",
	);
export type TargetId = z.infer<typeof TargetIdSchema>;

export const RcTransferModeSchema = z.enum(["strict", "balanced", "surgical"]);
export type RcTransferMode = z.infer<typeof RcTransferModeSchema>;

export const Sha256Schema = z
	.string()
	.regex(/^[a-fA-F0-9]{64}$/, "Expected a 64-character hexadecimal SHA-256 digest");
export type Sha256 = z.infer<typeof Sha256Schema>;

export const IsoDateTimeSchema = z.string().datetime({ offset: true });
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>;

export const McpRoleSchema = z.enum(["discovery", "dev", "qa-critic", "release", "owner"]);
export type McpRole = z.infer<typeof McpRoleSchema>;

export const ActorKindSchema = z.enum(["human", "agent", "ci", "system"]);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const ActorSchema = z.object({
	kind: ActorKindSchema,
	id: z.string().min(1),
	login: z.string().min(1).optional(),
	role: McpRoleSchema.optional(),
	displayName: z.string().min(1).optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const ScenarioPrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type ScenarioPriority = z.infer<typeof ScenarioPrioritySchema>;

export const ScenarioGateSchema = z.enum(["smoke-core", "release-blocker", "core", "advisory"]);
export type ScenarioGate = z.infer<typeof ScenarioGateSchema>;

export const ScenarioModeSchema = z.enum([
	"static",
	"animated-sequence",
	"measurement",
	"human-only",
]);
export type ScenarioMode = z.infer<typeof ScenarioModeSchema>;

export const ScenarioStatusSchema = z.enum([
	"PASS",
	"FAIL",
	"CARRIED_OVER",
	"STALE",
	"SKIP_ENV",
	"WAIVED",
	"NOT_RUN",
]);
export type ScenarioStatus = z.infer<typeof ScenarioStatusSchema>;

export const RcVerdictKindSchema = z.enum([
	"PROMOTE_READY",
	"BLOCKED_CUT_NEXT_RC",
	"NEEDS_OWNER_DECISION",
]);
export type RcVerdictKind = z.infer<typeof RcVerdictKindSchema>;

/**
 * Thrown whenever an agent, CI job, or MCP client attempts to approve a decision card,
 * grant a waiver, or bypass a deterministic gate (FR-091).
 */
export class Fr091ViolationError extends Error {
	readonly code = "FR_091_SELF_APPROVAL_FORBIDDEN" as const;

	constructor(message: string) {
		super(message);
		this.name = "Fr091ViolationError";
	}
}

export function normalizeSha256(digest: string): string {
	return digest.trim().toLowerCase();
}
