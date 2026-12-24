import { z } from "zod";
import { Fr091ViolationError, type McpRole, McpRoleSchema } from "./common.js";
import type { EvidenceBundle } from "./evidence.js";
import type { ScenarioCatalogEntry } from "./rc.js";

export const MCP_TOOL_NAMES = [
	"project_list",
	"project_register",
	"project_sync_source",
	"feature_create",
	"feature_status",
	"feature_check_gate",
	"feature_advance_phase",
	"maintainer_todo",
	"item_judge",
	"github_approve_fork_ci",
	"github_post_comment",
	"decision_create_card",
	"decision_list",
	"fleet_find_runner",
	"runner_lease",
	"runner_release",
	"dev_probe_run",
	"desktop_qa_call",
	"acp_config_get",
	"acp_config_set",
	"acp_run_start",
	"qa_run_refract",
	"qa_run_e2e_critical",
	"evidence_create_upload_urls",
	"evidence_submit",
	"evidence_inspect",
	"rc_cut",
	"rc_start_campaign",
	"rc_evaluate_gate",
	"rc_request_waiver",
] as const;

export const McpToolNameSchema = z.enum(MCP_TOOL_NAMES);
export type McpToolName = z.infer<typeof McpToolNameSchema>;

/**
 * Actions that can NEVER be exposed as MCP tools to any role (FR-091),
 * preventing agents from approving their own cards/waivers or bypassing gates.
 */
export const MCP_FORBIDDEN_FR091_TOOLS = [
	"decision_answer_card",
	"decision_approve_card",
	"card_approve",
	"waiver_grant",
	"waiver_approve",
	"rc_grant_waiver",
	"gate_bypass",
	"merge_pr",
	"pr_merge",
	"merge_switch_arm",
	"set_merge_switch",
] as const;

export const MCP_RESOURCE_TEMPLATES = [
	"rusuban://projects/{id}/status",
	"rusuban://projects/{id}/acp",
	"rusuban://projects/{id}/features/{featId}",
	"rusuban://projects/{id}/releases/{tag}/gate",
	"rusuban://evidence/{bundleId}",
	"rusuban://fleet/runners",
	"rusuban://projects/{id}/holdouts",
] as const;

export const McpResourceTemplateSchema = z.enum(MCP_RESOURCE_TEMPLATES);
export type McpResourceTemplate = z.infer<typeof McpResourceTemplateSchema>;

export const McpRoleProfileSchema = z.object({
	role: McpRoleSchema,
	description: z.string().min(1),
	tools: z.array(McpToolNameSchema),
	resources: z.array(McpResourceTemplateSchema),
	canViewHoldouts: z.boolean(),
	canApproveCardsOrWaivers: z.literal(false),
});
export type McpRoleProfile = z.infer<typeof McpRoleProfileSchema>;

export const MCP_ROLE_PROFILES: Record<McpRole, McpRoleProfile> = {
	discovery: {
		role: "discovery",
		description:
			"Discovery & specification agent: reads project status, registers projects/intents, judges open issues/PRs, and creates decision cards.",
		tools: [
			"project_list",
			"project_register",
			"project_sync_source",
			"feature_create",
			"feature_status",
			"feature_check_gate",
			"feature_advance_phase",
			"maintainer_todo",
			"item_judge",
			"github_post_comment",
			"decision_create_card",
			"decision_list",
			"acp_config_get",
		],
		resources: [
			"rusuban://projects/{id}/status",
			"rusuban://projects/{id}/acp",
			"rusuban://projects/{id}/features/{featId}",
		],
		canViewHoldouts: false,
		canApproveCardsOrWaivers: false,
	},
	dev: {
		role: "dev",
		description:
			"Developer agent: runs dev probes, ACP tasks, approves audited fork CI, and uploads evidence. Holdout internals are hidden.",
		tools: [
			"project_list",
			"project_sync_source",
			"feature_create",
			"feature_status",
			"feature_check_gate",
			"feature_advance_phase",
			"maintainer_todo",
			"item_judge",
			"github_approve_fork_ci",
			"github_post_comment",
			"decision_create_card",
			"decision_list",
			"fleet_find_runner",
			"runner_lease",
			"runner_release",
			"dev_probe_run",
			"desktop_qa_call",
			"acp_config_get",
			"acp_config_set",
			"acp_run_start",
			"evidence_create_upload_urls",
			"evidence_submit",
			"evidence_inspect",
		],
		resources: [
			"rusuban://projects/{id}/status",
			"rusuban://projects/{id}/acp",
			"rusuban://projects/{id}/features/{featId}",
			"rusuban://evidence/{bundleId}",
			"rusuban://fleet/runners",
		],
		canViewHoldouts: false,
		canApproveCardsOrWaivers: false,
	},
	"qa-critic": {
		role: "qa-critic",
		description:
			"Independent outer-loop QA critic: executes Refract + holdout E2E scenarios and files defects.",
		tools: [
			"project_list",
			"feature_status",
			"feature_check_gate",
			"feature_advance_phase",
			"decision_create_card",
			"decision_list",
			"fleet_find_runner",
			"runner_lease",
			"runner_release",
			"desktop_qa_call",
			"acp_config_get",
			"qa_run_refract",
			"qa_run_e2e_critical",
			"evidence_create_upload_urls",
			"evidence_submit",
			"evidence_inspect",
		],
		resources: [
			"rusuban://projects/{id}/status",
			"rusuban://projects/{id}/acp",
			"rusuban://projects/{id}/features/{featId}",
			"rusuban://projects/{id}/releases/{tag}/gate",
			"rusuban://evidence/{bundleId}",
			"rusuban://fleet/runners",
			"rusuban://projects/{id}/holdouts",
		],
		canViewHoldouts: true,
		canApproveCardsOrWaivers: false,
	},
	release: {
		role: "release",
		description:
			"Release coordinator agent: cuts and starts RC campaigns, evaluates deterministic gates, and requests waivers.",
		tools: [
			"project_list",
			"project_register",
			"feature_status",
			"feature_check_gate",
			"feature_advance_phase",
			"decision_create_card",
			"decision_list",
			"fleet_find_runner",
			"runner_lease",
			"runner_release",
			"acp_config_get",
			"qa_run_refract",
			"qa_run_e2e_critical",
			"evidence_inspect",
			"rc_cut",
			"rc_start_campaign",
			"rc_evaluate_gate",
			"rc_request_waiver",
		],
		resources: [
			"rusuban://projects/{id}/status",
			"rusuban://projects/{id}/acp",
			"rusuban://projects/{id}/features/{featId}",
			"rusuban://projects/{id}/releases/{tag}/gate",
			"rusuban://evidence/{bundleId}",
			"rusuban://fleet/runners",
			"rusuban://projects/{id}/holdouts",
		],
		canViewHoldouts: true,
		canApproveCardsOrWaivers: false,
	},
	owner: {
		role: "owner",
		description:
			"Owner MCP read/orchestration profile. Even owner MCP sessions obey FR-091 (cards/waivers are answered in Web/CLI, never MCP).",
		tools: [...MCP_TOOL_NAMES],
		resources: [...MCP_RESOURCE_TEMPLATES],
		canViewHoldouts: true,
		canApproveCardsOrWaivers: false,
	},
};

export class McpAccessDeniedError extends Error {
	readonly code = "MCP_ACCESS_DENIED" as const;

	constructor(message: string) {
		super(message);
		this.name = "McpAccessDeniedError";
	}
}

export function getMcpRoleProfile(role: McpRole): McpRoleProfile {
	return MCP_ROLE_PROFILES[role];
}

export function isForbiddenFr091Tool(toolName: string): boolean {
	return (MCP_FORBIDDEN_FR091_TOOLS as readonly string[]).includes(toolName);
}

export function isMcpToolAllowed(role: McpRole, toolName: string): boolean {
	if (isForbiddenFr091Tool(toolName)) {
		return false;
	}
	const profile = MCP_ROLE_PROFILES[role];
	return (profile.tools as readonly string[]).includes(toolName);
}

function templateToRegExp(template: McpResourceTemplate): RegExp {
	const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = escaped.replace(/\\\{[^}]+\\\}/g, "[^/]+");
	return new RegExp(`^${pattern}$`);
}

export function isMcpResourceAllowed(role: McpRole, resourceUriOrTemplate: string): boolean {
	const profile = MCP_ROLE_PROFILES[role];
	if ((profile.resources as readonly string[]).includes(resourceUriOrTemplate)) {
		return true;
	}
	return profile.resources.some((template) =>
		templateToRegExp(template).test(resourceUriOrTemplate),
	);
}

export function assertMcpToolAccess(role: McpRole, toolName: string): void {
	if (isForbiddenFr091Tool(toolName)) {
		throw new Fr091ViolationError(
			`FR-091 violation: MCP tool "${toolName}" is permanently forbidden for all roles including "${role}".`,
		);
	}
	if (!isMcpToolAllowed(role, toolName)) {
		throw new McpAccessDeniedError(
			`Role "${role}" is not permitted to invoke MCP tool "${toolName}".`,
		);
	}
}

export function assertMcpResourceAccess(role: McpRole, resourceUriOrTemplate: string): void {
	if (!isMcpResourceAllowed(role, resourceUriOrTemplate)) {
		throw new McpAccessDeniedError(
			`Role "${role}" is not permitted to read MCP resource "${resourceUriOrTemplate}".`,
		);
	}
}

/**
 * Strips holdout scenario internals from catalog entries when accessed by roles
 * without holdout visibility (e.g. `dev`, `discovery`).
 */
export function filterCatalogForRole(
	role: McpRole,
	catalog: readonly ScenarioCatalogEntry[],
): ScenarioCatalogEntry[] {
	const profile = MCP_ROLE_PROFILES[role];
	if (profile.canViewHoldouts) {
		return [...catalog];
	}
	return catalog.filter((entry) => entry.holdout !== true);
}

/**
 * Redacts holdout scenario details from an EvidenceBundle when inspected by roles
 * that must not see holdout internals (`dev`, `discovery`).
 */
export function redactEvidenceForRole(
	role: McpRole,
	bundle: EvidenceBundle,
	holdoutScenarioIds: ReadonlySet<string> = new Set(),
): EvidenceBundle {
	const profile = MCP_ROLE_PROFILES[role];
	if (profile.canViewHoldouts) {
		return bundle;
	}
	const isHoldoutScenario = (scenarioId?: string): boolean =>
		scenarioId !== undefined && holdoutScenarioIds.has(scenarioId);

	const hasHoldoutDefect =
		bundle.criticalReview?.defects.some((defect) => isHoldoutScenario(defect.scenarioId)) ?? false;

	return {
		...bundle,
		artifacts: bundle.artifacts.filter((a) => !isHoldoutScenario(a.scenarioId)),
		mechanicalChecks: bundle.mechanicalChecks.map((check) => {
			if (!isHoldoutScenario(check.scenarioId)) {
				return check;
			}
			const { scenarioId: _s, trace: _t, assertions: _a, ...rest } = check;
			return {
				...rest,
				name: "[REDACTED HOLDOUT CHECK]",
				message: "Holdout details hidden for this role.",
			};
		}),
		...(bundle.criticalReview
			? {
					criticalReview: {
						...bundle.criticalReview,
						summary: hasHoldoutDefect
							? "[REDACTED HOLDOUT REVIEW SUMMARY]"
							: bundle.criticalReview.summary,
						defects: bundle.criticalReview.defects.map((defect) => {
							if (!isHoldoutScenario(defect.scenarioId)) {
								return defect;
							}
							const {
								scenarioId: _s,
								artifactId: _art,
								expected: _exp,
								actual: _act,
								...rest
							} = defect;
							return {
								...rest,
								title: "[REDACTED HOLDOUT DEFECT]",
								description: "Holdout defect details hidden for this role.",
							};
						}),
					},
				}
			: {}),
	};
}
