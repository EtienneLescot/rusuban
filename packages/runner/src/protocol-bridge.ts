import {
	type AcpCancelParams,
	type AcpEventParams,
	type AcpHarness,
	createWireError,
	createWireNotification,
	createWireRequest,
	createWireSuccess,
	type DesktopRpcMethod,
	type DesktopRpcParams,
	type FfprobeMetadata,
	isForbiddenFr091Tool,
	type JobAbortParams,
	type JsonRpcErrorResponse,
	type JsonRpcId,
	type JsonRpcSuccessResponse,
	type McpRole,
	type ParsedWireMessage,
	type AcpStartParams as ProtocolAcpStartParams,
	type SupervisorExecParams as ProtocolSupervisorExecParams,
	type RunnerArch,
	type RunnerCapability,
	type RunnerHardware,
	type RunnerHeartbeatParams,
	type RunnerHelloParams,
	type RunnerOs,
	type RunnerOsControl,
	type RunnerTrust,
	type RunProgressParams,
	type SsimMetadata,
	type SupervisorInstallBuildParams,
	type SupervisorOtaUpdateParams,
	safeParseWireMessage,
	type WireCall,
} from "@rusuban/protocol";

export type {
	AcpCancelParams,
	AcpEventParams,
	AcpHarness,
	DesktopRpcMethod,
	DesktopRpcParams,
	FfprobeMetadata,
	JobAbortParams,
	JsonRpcErrorResponse,
	JsonRpcId,
	JsonRpcSuccessResponse,
	McpRole,
	ParsedWireMessage,
	ProtocolAcpStartParams,
	ProtocolSupervisorExecParams,
	RunnerArch,
	RunnerCapability,
	RunnerHardware,
	RunnerHeartbeatParams,
	RunnerHelloParams,
	RunnerOs,
	RunnerOsControl,
	RunnerTrust,
	RunProgressParams,
	SsimMetadata,
	SupervisorInstallBuildParams,
	SupervisorOtaUpdateParams,
	WireCall,
};

export {
	createWireError,
	createWireNotification,
	createWireRequest,
	createWireSuccess,
	isForbiddenFr091Tool,
	safeParseWireMessage,
};

export type TrustMode = RunnerTrust;
export type OsControlMode = RunnerOsControl;
export type McpRoleProfile = McpRole;

export interface ToolInfo {
	available: boolean;
	path?: string;
	version?: string;
}

export type RunnerToolName =
	| "git"
	| "node"
	| "ffmpeg"
	| "ffprobe"
	| "refract"
	| "cua-driver"
	| "tart"
	| "codex"
	| "claude"
	| "antigravity"
	| "opencode"
	| "cloudflared";

export interface DisplayCapability {
	available: boolean;
	count: number;
	primaryResolution?: string;
}

export interface MediaDeviceCapability {
	available: boolean;
	devices: string[];
}

export interface TccReadiness {
	screenRecording: boolean;
	accessibility: boolean;
	automation?: boolean;
}

export interface RunnerCapabilities {
	os: RunnerOs;
	arch: RunnerArch;
	hostname: string;
	cpu: {
		model: string;
		cores: number;
	};
	gpu: string[];
	display: DisplayCapability;
	webcam: MediaDeviceCapability;
	mic: MediaDeviceCapability;
	tools: Record<RunnerToolName, ToolInfo>;
	osControl: OsControlMode;
	tccReady: TccReadiness;
}

export interface JsonRpcRequest<TParams = Record<string, unknown>> {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: TParams;
}

export interface JsonRpcNotification<TParams = Record<string, unknown>> {
	jsonrpc: "2.0";
	method: string;
	params?: TParams;
}

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface InstallBuildParams {
	artifactUrl: string;
	expectedSha256: string;
	packageType?: "dmg" | "pkg" | "zip" | "deb" | "rpm" | "appimage" | "nsis" | "msi";
	appName?: string;
	expectedTeamId?: string;
	expectedBundleId?: string;
	headers?: Record<string, string>;
}

export interface InstallBuildResult {
	ok: boolean;
	sha256: string;
	installedPath?: string;
	packageType: string;
	signatureVerified: boolean;
	details: string;
}

export interface ResetEnvParams {
	mode: "worktree" | "profile" | "tart-ephemeral";
	repoDir?: string;
	worktreePath?: string;
	profileDirs?: string[];
	tartBaseImage?: string;
	tartVmName?: string;
	tartAction?: "clone-start" | "stop-delete";
	headless?: boolean;
}

export interface ResetEnvResult {
	ok: boolean;
	mode: ResetEnvParams["mode"];
	vmName?: string;
	vmIp?: string;
	details: string;
}

export interface OtaUpdateParams {
	bundleUrl: string;
	expectedSha256: string;
	signatureBase64?: string;
	publicKeyPem?: string;
	targetDir?: string;
	expectedTeamId?: string;
	expectedBundleId?: string;
	allowDevAdhoc?: boolean;
	restart?: boolean;
}

export interface OtaUpdateResult {
	ok: boolean;
	sha256: string;
	signatureVerified: boolean;
	tccPreserved: boolean;
	restarted: boolean;
	details: string;
}

export interface VncTunnelParams {
	action: "start" | "stop" | "status";
	protocol?: "vnc" | "rdp";
	localPort?: number;
	tunnelToken?: string;
	hostname?: string;
	ttlSeconds?: number;
}

export interface VncTunnelResult {
	ok: boolean;
	running: boolean;
	protocol: "vnc" | "rdp";
	localEndpoint: string;
	hostname?: string;
	expiresAt?: string;
	details: string;
}

export interface SupervisorExecParams {
	command: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	timeoutMs?: number;
}

export interface AcpStartParams {
	runId: string;
	projectId?: string;
	leaseId?: string;
	harness: AcpHarness | "codex-acp" | "claude-acp" | "agy";
	repoDir: string;
	ref?: string;
	worktreeDir?: string;
	prompt: string;
	role: McpRole;
	mcpUrl: string;
	mcpBearerToken: string;
	model?: string;
	autoApproveSafeTools?: boolean;
	timeoutMs?: number;
}

export interface RefractCaptureParams {
	runId?: string;
	projectId?: string;
	leaseId?: string;
	projectDir: string;
	outputDir: string;
	platform?: RunnerOs;
	sequences?: boolean;
	states?: string;
	filter?: string;
	uploadUrls?: Record<string, string>;
}

export function isJsonRpcRequest(msg: unknown): msg is JsonRpcRequest {
	return (
		typeof msg === "object" &&
		msg !== null &&
		(msg as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
		"id" in msg &&
		(msg as { id?: unknown }).id !== undefined &&
		typeof (msg as { method?: unknown }).method === "string"
	);
}

export function isJsonRpcResponse(msg: unknown): msg is JsonRpcResponse {
	return (
		typeof msg === "object" &&
		msg !== null &&
		(msg as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
		"id" in msg &&
		(msg as { id?: unknown }).id !== undefined &&
		!("method" in msg)
	);
}
