import { z } from "zod";
import { IsoDateTimeSchema, McpRoleSchema, Sha256Schema } from "./common.js";
import {
	RunnerArchSchema,
	RunnerCapabilitySchema,
	RunnerHardwareSchema,
	RunnerOsControlSchema,
	RunnerOsSchema,
	RunnerStatusSchema,
	RunnerTrustSchema,
} from "./runners.js";

export const WIRE_METHODS = [
	"runner.hello",
	"runner.heartbeat",
	"job.dispatch",
	"job.event",
	"job.result",
	"job.abort",
	"run.progress",
	"desktop.rpc",
	"supervisor.exec",
	"supervisor.install_build",
	"supervisor.ota_update",
	"acp.start",
	"acp.event",
	"acp.cancel",
] as const;

export const WireMethodSchema = z.enum(WIRE_METHODS);
export type WireMethod = z.infer<typeof WireMethodSchema>;

export const JsonRpcIdSchema = z.union([z.string().min(1), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcErrorSchema = z.object({
	code: z.number().int(),
	message: z.string(),
	data: z.unknown().optional(),
});
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

export const RunnerHelloParamsSchema = z.object({
	runnerId: z.string().min(1).optional(),
	name: z.string().min(1),
	os: RunnerOsSchema,
	arch: RunnerArchSchema,
	trust: RunnerTrustSchema,
	osControl: RunnerOsControlSchema,
	capabilities: z.array(RunnerCapabilitySchema),
	runnerVersion: z.string().min(1).optional(),
	hardware: RunnerHardwareSchema.optional(),
	vncAccessUrl: z.string().url().nullable().optional(),
});
export type RunnerHelloParams = z.infer<typeof RunnerHelloParamsSchema>;

export const RunnerHeartbeatParamsSchema = z.object({
	runnerId: z.string().min(1),
	status: RunnerStatusSchema,
	heartbeatAt: IsoDateTimeSchema,
	activeLeaseId: z.string().min(1).nullable().optional(),
	capabilities: z.array(RunnerCapabilitySchema).optional(),
	vncAccessUrl: z.string().url().nullable().optional(),
});
export type RunnerHeartbeatParams = z.infer<typeof RunnerHeartbeatParamsSchema>;

export const JobDispatchKindSchema = z.enum([
	"refract",
	"e2e-computer-use",
	"dev-probe",
	"ci",
	"acp",
]);
export type JobDispatchKind = z.infer<typeof JobDispatchKindSchema>;

export const JobDispatchParamsSchema = z.object({
	jobId: z.string().min(1),
	runId: z.string().min(1),
	leaseId: z.string().min(1),
	projectId: z.string().min(1),
	kind: JobDispatchKindSchema,
	payload: z.record(z.string(), z.unknown()),
	timeoutMs: z.number().int().positive().optional(),
});
export type JobDispatchParams = z.infer<typeof JobDispatchParamsSchema>;

export const JobEventParamsSchema = z.object({
	jobId: z.string().min(1),
	runId: z.string().min(1),
	sequence: z.number().int().nonnegative(),
	level: z.enum(["debug", "info", "warn", "error"]),
	message: z.string(),
	data: z.record(z.string(), z.unknown()).optional(),
	timestamp: IsoDateTimeSchema,
});
export type JobEventParams = z.infer<typeof JobEventParamsSchema>;

export const JobResultParamsSchema = z.object({
	jobId: z.string().min(1),
	runId: z.string().min(1),
	status: z.enum(["passed", "failed", "error", "cancelled"]),
	exitCode: z.number().int().optional(),
	bundleId: z.string().min(1).optional(),
	summary: z.string().optional(),
	error: z.string().optional(),
	finishedAt: IsoDateTimeSchema,
});
export type JobResultParams = z.infer<typeof JobResultParamsSchema>;

export const JobAbortParamsSchema = z.object({
	runId: z.string().min(1),
	leaseId: z.string().min(1).optional(),
	reason: z.string().optional(),
});
export type JobAbortParams = z.infer<typeof JobAbortParamsSchema>;

export const RunProgressParamsSchema = z.object({
	runId: z.string().min(1),
	projectId: z.string().min(1).optional(),
	runnerId: z.string().min(1),
	phase: z.string().min(1),
	message: z.string(),
	step: z.string().min(1).optional(),
	percent: z.number().min(0).max(100).optional(),
	at: IsoDateTimeSchema.optional(),
});
export type RunProgressParams = z.infer<typeof RunProgressParamsSchema>;

export const DesktopRpcMethodSchema = z.enum([
	"doctor",
	"launch_app",
	"list_windows",
	"activate_window",
	"screenshot",
	"click",
	"drag",
	"drag_trajectory",
	"scrub",
	"scroll",
	"press_key",
	"type_text",
	"record_start",
	"record_stop",
	"parity_capture",
]);
export type DesktopRpcMethod = z.infer<typeof DesktopRpcMethodSchema>;

export const DesktopRpcParamsSchema = z.object({
	leaseId: z.string().min(1),
	runId: z.string().min(1),
	action: DesktopRpcMethodSchema,
	args: z.record(z.string(), z.unknown()).default({}),
});
export type DesktopRpcParams = z.infer<typeof DesktopRpcParamsSchema>;

export const SupervisorExecParamsSchema = z.object({
	leaseId: z.string().min(1),
	runId: z.string().min(1),
	command: z.string().min(1),
	args: z.array(z.string()).default([]),
	cwd: z.string().min(1).optional(),
	env: z.record(z.string(), z.string()).optional(),
	timeoutMs: z.number().int().positive().optional(),
});
export type SupervisorExecParams = z.infer<typeof SupervisorExecParamsSchema>;

export const SupervisorInstallBuildParamsSchema = z.object({
	leaseId: z.string().min(1).optional(),
	runId: z.string().min(1).optional(),
	projectId: z.string().min(1),
	releaseTag: z.string().min(1),
	platform: RunnerOsSchema,
	artifactUrl: z.string().url(),
	sha256: Sha256Schema,
	packageType: z.enum(["dmg", "pkg", "deb", "rpm", "appimage", "nsis", "msi", "zip"]).optional(),
	silent: z.boolean().default(true),
});
export type SupervisorInstallBuildParams = z.infer<typeof SupervisorInstallBuildParamsSchema>;

export const SupervisorOtaUpdateParamsSchema = z.object({
	version: z.string().min(1),
	bundleUrl: z.string().url(),
	sha256: Sha256Schema,
	signature: z.string().min(1).optional(),
	preserveTcc: z.boolean().default(true),
});
export type SupervisorOtaUpdateParams = z.infer<typeof SupervisorOtaUpdateParamsSchema>;

export const ACP_HARNESSES = ["codex", "claude", "antigravity", "opencode"] as const;
export const AcpHarnessSchema = z.enum(ACP_HARNESSES);
export type AcpHarness = z.infer<typeof AcpHarnessSchema>;

export const ACP_ROLE_KEYS = ["discovery", "dev", "qa-critic", "release"] as const;
export const AcpRoleKeySchema = z.enum(ACP_ROLE_KEYS);
export type AcpRoleKey = z.infer<typeof AcpRoleKeySchema>;

const ACP_HARNESS_ALIAS_MAP: Record<string, AcpHarness> = {
	codex: "codex",
	"codex-acp": "codex",
	claude: "claude",
	"claude-acp": "claude",
	"claude-code": "claude",
	"claude-code-acp": "claude",
	"claude-agent-acp": "claude",
	antigravity: "antigravity",
	agy: "antigravity",
	"agy-acp": "antigravity",
	gravity: "antigravity",
	opencode: "opencode",
	"opencode-acp": "opencode",
};

export function normalizeAcpHarness(input: string | null | undefined): AcpHarness | null {
	if (!input) return null;
	const key = input.trim().toLowerCase();
	return ACP_HARNESS_ALIAS_MAP[key] ?? null;
}

export function acpHarnessCapability(
	harness: AcpHarness,
): "acp-codex" | "acp-claude" | "acp-antigravity" | "acp-opencode" {
	return `acp-${harness}`;
}

export const FeatureAcpOverrideSchema = z.object({
	harness: AcpHarnessSchema.optional(),
	model: z.string().min(1).optional(),
	updatedBy: z.string().optional(),
	updatedAt: z.string().optional(),
});
export type FeatureAcpOverride = z.infer<typeof FeatureAcpOverrideSchema>;

export const ProjectAcpConfigSchema = z.object({
	defaultHarness: AcpHarnessSchema.default("claude"),
	defaultModel: z.string().min(1).optional(),
	roleHarnesses: z.record(z.string(), AcpHarnessSchema).default({}),
	roleModels: z.record(z.string(), z.string().min(1)).default({}),
	fallbackOrder: z.array(AcpHarnessSchema).default(["claude", "codex", "antigravity", "opencode"]),
	featureOverrides: z.record(z.string(), FeatureAcpOverrideSchema).default({}),
});
export type ProjectAcpConfig = z.infer<typeof ProjectAcpConfigSchema>;

export type AcpSelectionSource =
	| "explicit"
	| "feature-override"
	| "role-default"
	| "project-default"
	| "fallback";

export interface ResolvedAcpSelection {
	harness: AcpHarness;
	requestedHarness: AcpHarness;
	harnessSource: AcpSelectionSource;
	model?: string;
	modelSource?: "explicit" | "feature-override" | "role-default" | "project-default";
	requiredCapability: "acp-codex" | "acp-claude" | "acp-antigravity" | "acp-opencode";
	fallbackUsed: boolean;
	runnerSupportsHarness: boolean | null;
}

export function resolveEffectiveAcpSelection(input: {
	config?: Partial<ProjectAcpConfig> | null;
	featureRef?: string;
	role?: AcpRoleKey;
	explicitHarness?: string;
	explicitModel?: string;
	runnerCapabilities?: string[];
}): ResolvedAcpSelection {
	const cfg = input.config ?? {};
	const featureOverride =
		input.featureRef && cfg.featureOverrides ? cfg.featureOverrides[input.featureRef] : undefined;
	const roleKey = input.role ?? "dev";

	let requestedHarness: AcpHarness = "claude";
	let harnessSource: AcpSelectionSource = "project-default";

	const normExplicit = normalizeAcpHarness(input.explicitHarness);
	if (normExplicit) {
		requestedHarness = normExplicit;
		harnessSource = "explicit";
	} else if (featureOverride?.harness) {
		requestedHarness = featureOverride.harness;
		harnessSource = "feature-override";
	} else if (cfg.roleHarnesses?.[roleKey]) {
		requestedHarness = cfg.roleHarnesses[roleKey];
		harnessSource = "role-default";
	} else if (cfg.defaultHarness) {
		requestedHarness = cfg.defaultHarness;
		harnessSource = "project-default";
	}

	let model: string | undefined;
	let modelSource: ResolvedAcpSelection["modelSource"];
	const cleanExplicitModel = input.explicitModel?.trim();
	if (cleanExplicitModel) {
		model = cleanExplicitModel;
		modelSource = "explicit";
	} else if (featureOverride?.model?.trim()) {
		model = featureOverride.model.trim();
		modelSource = "feature-override";
	} else if (cfg.roleModels?.[roleKey]?.trim()) {
		model = cfg.roleModels[roleKey].trim();
		modelSource = "role-default";
	} else if (cfg.defaultModel?.trim()) {
		model = cfg.defaultModel.trim();
		modelSource = "project-default";
	}

	let harness = requestedHarness;
	let fallbackUsed = false;
	let runnerSupportsHarness: boolean | null = null;

	if (input.runnerCapabilities) {
		const capSet = new Set(input.runnerCapabilities);
		const requestedCap = acpHarnessCapability(requestedHarness);
		if (capSet.has(requestedCap)) {
			runnerSupportsHarness = true;
		} else if (harnessSource !== "explicit") {
			const order =
				cfg.fallbackOrder && cfg.fallbackOrder.length > 0
					? cfg.fallbackOrder
					: (["claude", "codex", "antigravity", "opencode"] as const);
			const match = order.find((candidate) => capSet.has(acpHarnessCapability(candidate)));
			if (match) {
				harness = match;
				harnessSource = "fallback";
				fallbackUsed = true;
				runnerSupportsHarness = true;
			} else {
				runnerSupportsHarness = false;
			}
		} else {
			runnerSupportsHarness = false;
		}
	}

	return {
		harness,
		requestedHarness,
		harnessSource,
		...(model ? { model, modelSource } : {}),
		requiredCapability: acpHarnessCapability(harness),
		fallbackUsed,
		runnerSupportsHarness,
	};
}

export const AcpStartParamsSchema = z.object({
	runId: z.string().min(1),
	projectId: z.string().min(1),
	leaseId: z.string().min(1).optional(),
	harness: AcpHarnessSchema,
	role: McpRoleSchema,
	mcpUrl: z.string().url(),
	mcpToken: z.string().min(1),
	repoUrl: z.string().min(1),
	branch: z.string().min(1),
	prompt: z.string().min(1),
	worktreeRef: z.string().min(1).optional(),
	model: z.string().min(1).optional(),
});
export type AcpStartParams = z.infer<typeof AcpStartParamsSchema>;

export const AcpEventParamsSchema = z.object({
	runId: z.string().min(1),
	sessionId: z.string().min(1).optional(),
	sequence: z.number().int().nonnegative(),
	eventType: z.string().min(1),
	payload: z.record(z.string(), z.unknown()),
	timestamp: IsoDateTimeSchema,
});
export type AcpEventParams = z.infer<typeof AcpEventParamsSchema>;

export const AcpCancelParamsSchema = z.object({
	runId: z.string().min(1),
	reason: z.string().optional(),
});
export type AcpCancelParams = z.infer<typeof AcpCancelParamsSchema>;

const makeRpcCallSchema = <M extends WireMethod, P extends z.ZodTypeAny>(method: M, params: P) =>
	z.object({
		jsonrpc: z.literal("2.0"),
		id: JsonRpcIdSchema.optional(),
		method: z.literal(method),
		params,
	});

export const RunnerHelloCallSchema = makeRpcCallSchema("runner.hello", RunnerHelloParamsSchema);
export const RunnerHeartbeatCallSchema = makeRpcCallSchema(
	"runner.heartbeat",
	RunnerHeartbeatParamsSchema,
);
export const JobDispatchCallSchema = makeRpcCallSchema("job.dispatch", JobDispatchParamsSchema);
export const JobEventCallSchema = makeRpcCallSchema("job.event", JobEventParamsSchema);
export const JobResultCallSchema = makeRpcCallSchema("job.result", JobResultParamsSchema);
export const JobAbortCallSchema = makeRpcCallSchema("job.abort", JobAbortParamsSchema);
export const RunProgressCallSchema = makeRpcCallSchema("run.progress", RunProgressParamsSchema);
export const DesktopRpcCallSchema = makeRpcCallSchema("desktop.rpc", DesktopRpcParamsSchema);
export const SupervisorExecCallSchema = makeRpcCallSchema(
	"supervisor.exec",
	SupervisorExecParamsSchema,
);
export const SupervisorInstallBuildCallSchema = makeRpcCallSchema(
	"supervisor.install_build",
	SupervisorInstallBuildParamsSchema,
);
export const SupervisorOtaUpdateCallSchema = makeRpcCallSchema(
	"supervisor.ota_update",
	SupervisorOtaUpdateParamsSchema,
);
export const AcpStartCallSchema = makeRpcCallSchema("acp.start", AcpStartParamsSchema);
export const AcpEventCallSchema = makeRpcCallSchema("acp.event", AcpEventParamsSchema);
export const AcpCancelCallSchema = makeRpcCallSchema("acp.cancel", AcpCancelParamsSchema);

export const WireCallSchema = z.discriminatedUnion("method", [
	RunnerHelloCallSchema,
	RunnerHeartbeatCallSchema,
	JobDispatchCallSchema,
	JobEventCallSchema,
	JobResultCallSchema,
	JobAbortCallSchema,
	RunProgressCallSchema,
	DesktopRpcCallSchema,
	SupervisorExecCallSchema,
	SupervisorInstallBuildCallSchema,
	SupervisorOtaUpdateCallSchema,
	AcpStartCallSchema,
	AcpEventCallSchema,
	AcpCancelCallSchema,
]);
export type WireCall = z.infer<typeof WireCallSchema>;

export const JsonRpcSuccessResponseSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: JsonRpcIdSchema,
	result: z.unknown(),
});
export type JsonRpcSuccessResponse = z.infer<typeof JsonRpcSuccessResponseSchema>;

export const JsonRpcErrorResponseSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: JsonRpcIdSchema.nullable(),
	error: JsonRpcErrorSchema,
});
export type JsonRpcErrorResponse = z.infer<typeof JsonRpcErrorResponseSchema>;

export const WireMessageSchema = z.union([
	WireCallSchema,
	JsonRpcSuccessResponseSchema,
	JsonRpcErrorResponseSchema,
]);
export type WireMessage = z.infer<typeof WireMessageSchema>;

export type ParsedWireMessage =
	| { kind: "request"; message: WireCall & { id: JsonRpcId } }
	| { kind: "notification"; message: WireCall & { id?: undefined } }
	| { kind: "response"; message: JsonRpcSuccessResponse }
	| { kind: "error"; message: JsonRpcErrorResponse };

export function createWireRequest<M extends WireCall["method"]>(
	id: JsonRpcId,
	method: M,
	params: Extract<WireCall, { method: M }>["params"],
): Extract<WireCall, { method: M }> & { id: JsonRpcId } {
	return {
		jsonrpc: "2.0",
		id,
		method,
		params,
	} as Extract<WireCall, { method: M }> & { id: JsonRpcId };
}

export function createWireNotification<M extends WireCall["method"]>(
	method: M,
	params: Extract<WireCall, { method: M }>["params"],
): Extract<WireCall, { method: M }> {
	return {
		jsonrpc: "2.0",
		method,
		params,
	} as Extract<WireCall, { method: M }>;
}

export function createWireSuccess(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
	return { jsonrpc: "2.0", id, result };
}

export function createWireError(
	id: JsonRpcId | null,
	code: number,
	message: string,
	data?: unknown,
): JsonRpcErrorResponse {
	return {
		jsonrpc: "2.0",
		id,
		error: data !== undefined ? { code, message, data } : { code, message },
	};
}

export function safeParseWireMessage(
	raw: string | unknown,
): { ok: true; data: ParsedWireMessage } | { ok: false; error: string } {
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			return {
				ok: false,
				error: `Invalid JSON payload: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { ok: false, error: "JSON-RPC 2.0 message must be a JSON object." };
	}

	const kindCount =
		Number("method" in parsed) + Number("result" in parsed) + Number("error" in parsed);
	if (kindCount === 0) {
		return {
			ok: false,
			error: "JSON-RPC 2.0 message must contain method, result, or error.",
		};
	}
	if (kindCount > 1) {
		return {
			ok: false,
			error:
				"Ambiguous JSON-RPC 2.0 message: cannot contain more than one of method, result, or error.",
		};
	}

	if ("method" in parsed) {
		const callResult = WireCallSchema.safeParse(parsed);
		if (!callResult.success) {
			return { ok: false, error: callResult.error.message };
		}
		if (callResult.data.id !== undefined) {
			return {
				ok: true,
				data: {
					kind: "request",
					message: callResult.data as WireCall & { id: JsonRpcId },
				},
			};
		}
		return {
			ok: true,
			data: {
				kind: "notification",
				message: callResult.data as WireCall & { id?: undefined },
			},
		};
	}

	if ("error" in parsed) {
		const errResult = JsonRpcErrorResponseSchema.safeParse(parsed);
		if (!errResult.success) {
			return { ok: false, error: errResult.error.message };
		}
		return { ok: true, data: { kind: "error", message: errResult.data } };
	}

	if ("result" in parsed) {
		const resResult = JsonRpcSuccessResponseSchema.safeParse(parsed);
		if (!resResult.success) {
			return { ok: false, error: resResult.error.message };
		}
		return { ok: true, data: { kind: "response", message: resResult.data } };
	}

	return {
		ok: false,
		error: "JSON-RPC 2.0 message must contain method, result, or error.",
	};
}

export function parseWireMessage(raw: string | unknown): ParsedWireMessage {
	const result = safeParseWireMessage(raw);
	if (!result.ok) {
		throw new Error(result.error);
	}
	return result.data;
}
