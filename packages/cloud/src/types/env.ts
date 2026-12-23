import type { FleetCoordinatorDO } from "../durable-objects/fleet-coordinator.js";
import type { ProjectDO } from "../durable-objects/project.js";
import type { RunDO } from "../durable-objects/run.js";

export type RunnerOs = "macos" | "windows" | "linux";
export type TrustMode = "dedicated-qa" | "ephemeral-vm" | "personal";
export type OsControlMode = "root-daemon" | "standard";
export type Tier = 0 | 1 | 2;
export type WorkflowMode = "release-train" | "continuous";
export type SdlcPhase =
	| "discovery"
	| "mockup"
	| "spec"
	| "dev"
	| "ci"
	| "qa_critical"
	| "merged"
	| "rc"
	| "delivered";

export type McpRole = "discovery" | "dev" | "qa-critic" | "release" | "owner";

export type RcVerdict = "PROMOTE_READY" | "BLOCKED_CUT_NEXT_RC" | "NEEDS_OWNER_DECISION";
export type RcPriority = "P0" | "P1" | "P2" | "P3";
export type RcGateKind = "smoke-core" | "release-blocker" | "core" | "advisory";
export type RcCellStatus =
	| "PASS"
	| "FAIL"
	| "CARRIED_OVER"
	| "STALE"
	| "SKIP_ENV"
	| "WAIVED"
	| "NOT_RUN";

export interface CloudEnv {
	FLEET_COORDINATOR: DurableObjectNamespace<FleetCoordinatorDO>;
	PROJECT_DO: DurableObjectNamespace<ProjectDO>;
	RUN_DO: DurableObjectNamespace<RunDO>;
	DB: D1Database;
	EVIDENCE_BUCKET: R2Bucket;
	ASSETS?: Fetcher;
	ENVIRONMENT?: string;
	RUSUBAN_DOMAIN?: string;
	RUSUBAN_ZONE?: string;
	CF_ACCESS_AUD?: string;
	CF_ACCESS_TEAM_DOMAIN?: string;
	CF_ACCESS_CLIENT_ID?: string;
	CF_ACCESS_CLIENT_SECRET?: string;
	GITHUB_WEBHOOK_SECRET?: string;
	GITHUB_TOKEN?: string;
	GITHUB_APP_ID?: string;
	GITHUB_APP_PRIVATE_KEY?: string;
	GITHUB_APP_SLUG?: string;
	GITHUB_ALLOWED_OWNERS?: string;
	RUNNER_BOOTSTRAP_SECRET?: string;
	CI_AUTH_TOKEN?: string;
	MCP_AUTH_SECRET?: string;
	DEV_ALLOW_UNAUTHENTICATED?: string;
}

export interface AuthPrincipal {
	actor: string;
	email?: string;
	authType: "cf-access-jwt" | "cf-access-service-token" | "ci-bearer" | "mcp-token" | "dev-local";
	role: McpRole;
	projectId?: string;
}
