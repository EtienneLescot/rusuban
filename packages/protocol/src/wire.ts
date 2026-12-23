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
	"desktop.rpc",
	"supervisor.exec",
	"supervisor.install_build",
	"supervisor.ota_update",
	"acp.start",
	"acp.event",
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

export const AcpHarnessSchema = z.enum(["codex", "claude", "opencode"]);
export type AcpHarness = z.infer<typeof AcpHarnessSchema>;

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

export const WireCallSchema = z.discriminatedUnion("method", [
	RunnerHelloCallSchema,
	RunnerHeartbeatCallSchema,
	JobDispatchCallSchema,
	JobEventCallSchema,
	JobResultCallSchema,
	DesktopRpcCallSchema,
	SupervisorExecCallSchema,
	SupervisorInstallBuildCallSchema,
	SupervisorOtaUpdateCallSchema,
	AcpStartCallSchema,
	AcpEventCallSchema,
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
