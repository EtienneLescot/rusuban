import { z } from "zod";
import { ActorSchema, IsoDateTimeSchema, TargetOsSchema } from "./common.js";
import type { DecisionCard } from "./workflow.js";

export const RunnerOsSchema = TargetOsSchema;
export type RunnerOs = z.infer<typeof RunnerOsSchema>;

export const RunnerArchSchema = z.enum(["arm64", "x64"]);
export type RunnerArch = z.infer<typeof RunnerArchSchema>;

export const RunnerTrustSchema = z.enum(["dedicated-qa", "ephemeral-vm", "personal"]);
export type RunnerTrust = z.infer<typeof RunnerTrustSchema>;

export const RunnerOsControlSchema = z.enum(["root-daemon", "standard"]);
export type RunnerOsControl = z.infer<typeof RunnerOsControlSchema>;

export const RunnerStatusSchema = z.enum(["online", "offline", "busy", "draining"]);
export type RunnerStatus = z.infer<typeof RunnerStatusSchema>;

export const KnownRunnerCapabilitySchema = z.enum([
	"desktop-qa",
	"refract",
	"acp-codex",
	"acp-claude",
	"acp-antigravity",
	"acp-opencode",
	"tart",
	"gpu",
	"display",
	"webcam",
	"mic",
	"ffmpeg",
	"cua-driver",
	"omniparser",
	"cloudflared",
]);
export type KnownRunnerCapability = z.infer<typeof KnownRunnerCapabilitySchema>;

export const RunnerCapabilitySchema = z.union([KnownRunnerCapabilitySchema, z.string().min(1)]);
export type RunnerCapability = z.infer<typeof RunnerCapabilitySchema>;

export const RunnerHardwareSchema = z.object({
	cpu: z.string().min(1).optional(),
	gpu: z.string().min(1).optional(),
	osVersion: z.string().min(1).optional(),
	display: z.boolean().optional(),
	webcam: z.boolean().optional(),
	mic: z.boolean().optional(),
	tccReady: z.boolean().optional(),
	tools: z.array(z.string().min(1)).optional(),
});
export type RunnerHardware = z.infer<typeof RunnerHardwareSchema>;

export const RunnerSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	os: RunnerOsSchema,
	arch: RunnerArchSchema,
	trust: RunnerTrustSchema,
	osControl: RunnerOsControlSchema,
	capabilities: z.array(RunnerCapabilitySchema),
	status: RunnerStatusSchema.default("online"),
	heartbeatAt: IsoDateTimeSchema,
	activeLeaseId: z.string().min(1).nullable().optional(),
	vncAccessUrl: z.string().url().nullable().optional(),
	runnerVersion: z.string().min(1).optional(),
	hardware: RunnerHardwareSchema.optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
});
export type Runner = z.infer<typeof RunnerSchema>;

export const LeaseStatusSchema = z.enum(["queued", "active", "released", "expired", "revoked"]);
export type LeaseStatus = z.infer<typeof LeaseStatusSchema>;

export const LeaseSchema = z.object({
	id: z.string().min(1),
	runnerId: z.string().min(1),
	runId: z.string().min(1),
	projectId: z.string().min(1),
	requestedBy: ActorSchema,
	status: LeaseStatusSchema,
	reason: z.string().min(1),
	acquiredAt: IsoDateTimeSchema,
	expiresAt: IsoDateTimeSchema,
	releasedAt: IsoDateTimeSchema.nullable().optional(),
	cardId: z.string().min(1).optional(),
});
export type Lease = z.infer<typeof LeaseSchema>;

export const EnrollTokenRequestSchema = z.object({
	os: RunnerOsSchema,
	trust: RunnerTrustSchema,
	name: z.string().min(1).optional(),
});
export type EnrollTokenRequest = z.infer<typeof EnrollTokenRequestSchema>;

export const EnrollTokenResponseSchema = z.object({
	token: z.string().min(1),
	expiresAt: IsoDateTimeSchema,
	command: z.string().min(1),
});
export type EnrollTokenResponse = z.infer<typeof EnrollTokenResponseSchema>;

/**
 * Root/privileged QA supervisor operations (install_build, reset_env, exec, ota_update)
 * are strictly forbidden on personal machines and require root-daemon control.
 */
export function canExecuteRootOperation(runner: Pick<Runner, "trust" | "osControl">): {
	allowed: boolean;
	reason?: string;
} {
	if (runner.trust === "personal") {
		return {
			allowed: false,
			reason: 'Root supervisor operations are refused when runner trust is "personal".',
		};
	}
	if (runner.osControl !== "root-daemon") {
		return {
			allowed: false,
			reason: `Root supervisor operations require osControl "root-daemon" (got "${runner.osControl}").`,
		};
	}
	return { allowed: true };
}

export function isLeaseActive(
	lease: Pick<Lease, "status" | "expiresAt">,
	nowIso = new Date().toISOString(),
): boolean {
	if (lease.status !== "active") {
		return false;
	}
	return Date.parse(lease.expiresAt) > Date.parse(nowIso);
}

/**
 * Enforces FR-063: leasing a "personal" machine requires an approved human
 * desktop_lease decision card.
 */
export function canAcquirePersonalDesktopLease(
	runner: Pick<Runner, "trust">,
	approvalCard?: DecisionCard,
): { allowed: boolean; reason?: string } {
	if (runner.trust !== "personal") {
		return { allowed: true };
	}
	if (approvalCard?.kind !== "desktop_lease") {
		return {
			allowed: false,
			reason: 'FR-063: Leasing a "personal" runner requires a human-approved desktop_lease card.',
		};
	}
	if (
		approvalCard.status !== "resolved" ||
		approvalCard.answer?.decision !== "approve" ||
		approvalCard.answer.answeredBy.kind !== "human"
	) {
		return {
			allowed: false,
			reason: `FR-063: Desktop lease card "${approvalCard.id}" is not human-approved.`,
		};
	}
	return { allowed: true };
}
