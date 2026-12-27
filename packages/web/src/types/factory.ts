export type PillarId = "workflow" | "runners" | "quality" | "rc" | "plugins";

export type QualitySubTab = "refract" | "e2e" | "evidence";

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

export interface IntentOrigin {
	provider: "github" | "gitlab" | "jira" | "linear" | "manual";
	kind: "issue" | "pr" | "ticket" | "manual";
	externalKey: string;
	repo?: string;
	number?: number;
	url?: string;
	author?: string | null;
	isExternalContributor?: boolean;
	headSha?: string;
	headRef?: string;
	headRepo?: string | null;
	baseRef?: string;
	linkedExternalKeys: string[];
}

export interface PhaseDefinition {
	id: SdlcPhase;
	label: string;
	shortLabel: string;
}

export interface DeterministicGate {
	id: string;
	label: string;
	rule: string;
	passed: boolean;
	blockingReason?: string;
	checkedAt: string;
}

export type AcpHarness = "codex" | "claude" | "antigravity" | "opencode";
export type AcpRoleKey = "discovery" | "dev" | "qa-critic" | "release";

export interface FeatureAcpOverride {
	harness?: AcpHarness;
	model?: string;
	updatedBy?: string;
	updatedAt?: string;
}

export interface ProjectAcpConfig {
	defaultHarness: AcpHarness;
	defaultModel?: string;
	roleHarnesses: Record<string, AcpHarness>;
	roleModels: Record<string, string>;
	fallbackOrder: AcpHarness[];
	featureOverrides: Record<string, FeatureAcpOverride>;
}

export interface FeaturePipelineItem {
	id: string;
	ref: string;
	title: string;
	tier: Tier;
	phase: SdlcPhase;
	ownerAgent: string;
	branch: string;
	summary: string;
	rcTag?: string;
	updatedAt: string;
	origin?: IntentOrigin;
	acpOverride?: FeatureAcpOverride;
	mergeEligible?: boolean;
	humanMergeEligible?: boolean;
	gates: DeterministicGate[];
}

export type DecisionCardKind = "brief" | "mockup" | "waiver" | "rule" | "spec";

export interface DecisionCardOption {
	id: string;
	label: string;
	effect: string;
	recommended?: boolean;
}

export interface DecisionCard {
	id: string;
	kind: DecisionCardKind;
	featureRef: string;
	title: string;
	context: string;
	authorAgent: string;
	createdAt: string;
	status: "pending" | "approved" | "rejected";
	options: DecisionCardOption[];
	previewMeta?: string;
	answerNote?: string;
	answeredAt?: string;
	answeredBy?: string;
}

export type RunnerOs = "macos" | "linux" | "windows";
export type TrustMode = "dedicated-qa" | "ephemeral-vm" | "personal";
export type OsControlMode = "root-daemon" | "standard";

export interface RunnerLease {
	id: string;
	jobId: string;
	holder: string;
	featureRef: string;
	acquiredAt: string;
	expiresAt: string;
}

export interface RunnerNode {
	id: string;
	name: string;
	os: RunnerOs;
	osVersion: string;
	arch: string;
	status: "online" | "offline" | "busy";
	trust: TrustMode;
	osControl: OsControlMode;
	capabilities: string[];
	hardware: string;
	heartbeatAt: string;
	tccReady: boolean;
	lease?: RunnerLease;
	vncUrl?: string;
}

export interface EnrollTokenResponse {
	token: string;
	expiresAt: string;
	os: RunnerOs;
	trust: TrustMode;
	command: string;
}

export interface RefractStateEntry {
	id: string;
	group: string;
	surface: string;
	status: "PASS" | "DRIFT" | "FAIL";
	diffRatio: number;
	baselineLabel: string;
	candidateLabel: string;
	message: string;
}

export interface RefractInvariant {
	id: string;
	name: string;
	file: string;
	status: "PASS" | "FAIL";
	detail: string;
}

export interface RefractContractSummary {
	totalContracts: number;
	cleanContracts: number;
	brokenContracts: number;
	diffCoreSummary: string;
	changedFiles: string[];
}

export interface RefractSummary {
	runId: string;
	commitSha: string;
	executedAt: string;
	states: RefractStateEntry[];
	invariants: RefractInvariant[];
	contracts: RefractContractSummary;
}

export interface TimestampedDefect {
	id: string;
	timestampSec: number;
	timestampLabel: string;
	severity: "critical" | "major" | "minor";
	summary: string;
	evidenceBundleId: string;
}

export type RunEngine = "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";

export type RunStatus = "queued" | "running" | "PASS" | "WARN" | "FAIL" | "STALLED" | "cancelled";

export interface RunSummary {
	id: string;
	projectId: string;
	featureRef: string;
	runnerId?: string;
	engine: RunEngine;
	title: string;
	status: RunStatus;
	satisfactionScore?: number;
	durationSec: number;
	summary?: Record<string, unknown>;
	startedAt: string;
	finishedAt?: string;
}

export type NotificationChannelKind = "discord" | "ntfy" | "slack" | "webhook";

export type NotificationEventKind =
	| "run.completed"
	| "run.failed"
	| "run.stalled"
	| "runner.dropped"
	| "rc.gate_changed"
	| "decision.required";

export interface PublicNotificationChannel {
	id: string;
	projectId: string;
	name: string;
	kind: NotificationChannelKind;
	maskedUrl: string;
	hasSecret: boolean;
	events: NotificationEventKind[];
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface NotificationDeliveryRecord {
	id: string;
	projectId: string;
	channelId: string;
	channelName: string;
	kind: NotificationChannelKind;
	eventType: string;
	title: string;
	status: "sent" | "failed";
	httpStatus?: number;
	error?: string;
	createdAt: string;
}

export interface E2eRun {
	id: string;
	engine: "dev-probe" | "e2e-computer-use";
	title: string;
	featureRef?: string;
	releaseTag?: string;
	evidenceBundleId?: string;
	platform: RunnerOs;
	runnerName: string;
	status: RunStatus;
	satisfactionScore: number;
	durationSec: number;
	createdAt: string;
	mechanicalChecks: {
		frozenFrameRuns: number;
		blackFrames: number;
		decodeExitCode: number;
		monotonicTimecode: boolean;
		audioTrackPresent: boolean;
	};
	defects: TimestampedDefect[];
}

export interface EvidenceScreenshot {
	id: string;
	label: string;
	url: string;
	timestampSec: number;
}

export interface PlatformEvidence {
	platform: RunnerOs;
	runnerName: string;
	osLabel: string;
	hasEvidence?: boolean;
	sourceBundleId?: string;
	binarySha256: string;
	expectedSha256: string;
	sha256Verified: boolean;
	videoUrl: string;
	contactSheetUrl: string;
	screenshots: EvidenceScreenshot[];
	metrics: {
		codec: string;
		resolution: string;
		fps: number;
		durationSec: number;
		ssimAvg: number;
		ssimMin: number;
		maxFrozenFrameRun: number;
		decodeExitCode: number;
		monotonicTimecode: boolean;
		cpuPeakPct: number;
		ramPeakMb: number;
	};
}

export interface EvidenceBundle {
	id: string;
	sourceBundleIds?: string[];
	scenarioId: string;
	title: string;
	featureRef: string;
	releaseTag: string;
	createdAt: string;
	platforms: Record<RunnerOs, PlatformEvidence>;
}

export type RcVerdict = "PROMOTE_READY" | "BLOCKED_CUT_NEXT_RC" | "NEEDS_OWNER_DECISION";
export type RcPriority = "P0" | "P1" | "P2" | "P3";
export type RcGateKind = "smoke-core" | "release-blocker" | "core" | "advisory";
export type RcTransferMode = "strict" | "balanced" | "surgical";
export type RcCellStatus =
	| "PASS"
	| "FAIL"
	| "CARRIED_OVER"
	| "STALE"
	| "SKIP_ENV"
	| "WAIVED"
	| "NOT_RUN";

export interface ProjectRcPolicy {
	mode: RcTransferMode;
	maxCarryOverHops: number;
	globalInvalidatePaths: string[];
	targets: string[];
	targetRoots: Record<string, string[]>;
}

export interface RcWaiver {
	id: string;
	scenarioId: string;
	platform: string;
	reason: string;
	grantedBy: string;
	grantedAt: string;
	expiresAt?: string;
}

export interface RcScenarioCheck {
	id: string;
	label: string;
	kind: "control" | "action" | "assertion";
	detail?: string;
}

export interface RcMatrixCell {
	scenarioId: string;
	platform: string;
	status: RcCellStatus;
	carriedOverFrom?: string;
	carryOverHops?: number;
	staleReason?: string;
	invalidationKind?: string;
	waiver?: RcWaiver;
	evidenceBundleId?: string;
	binarySha256: string;
	sha256Verified: boolean;
	sha256Mismatch?: boolean;
	durationSec: number;
	summary: string;
}

export interface RcScenarioRow {
	id: string;
	domain: string;
	title: string;
	priority: RcPriority;
	gate: RcGateKind;
	mode: "static" | "animated-sequence" | "measurement" | "human-only";
	watchPaths: string[];
	checks?: RcScenarioCheck[];
	rubric?: string[];
	platformExceptions?: Array<{ platform: string; reason: string; ruleId?: string }>;
	assertions?: Record<string, string | number | boolean>;
	cells: Record<string, RcMatrixCell>;
}

export interface RcReleaseCampaign {
	tag: string;
	project: string;
	commitSha: string;
	verdict: RcVerdict;
	blockingReasons: string[];
	githubIssueNumber: number;
	githubIssueUrl: string;
	createdAt: string;
	expectedSha256: Record<string, string>;
	targets?: string[];
	policyMode?: RcTransferMode;
	changedFilesCount?: number;
	globalInvalidatedBy?: string[];
	counts: {
		p0Passed: number;
		p0Total: number;
		carriedOver: number;
		stale: number;
		waived: number;
		failed: number;
	};
	scenarios: RcScenarioRow[];
}

export interface ProjectSummary {
	id: string;
	name: string;
	repo: string;
	defaultBranch: string;
	workflowMode?: WorkflowMode;
}

export interface RepoLocksConfig {
	mergeMethod?: "merge" | "squash" | "rebase";
	lockedPaths?: string[];
	sizeExempt?: string[];
	requiredChecks?: string[];
	ignoredChecks?: string[];
	requiredReviewers?: string[];
	maxLines?: number;
	maxFiles?: number;
	evidence?: Array<{ paths: string[]; what: string }>;
}

export interface RepoRulesBundle {
	repo: string;
	ref: string;
	treeSha: string | null;
	observeOnly: boolean;
	files: Array<{ name: string; text: string }>;
	locks: RepoLocksConfig | null;
	errors: string[];
	loadedAt: string;
	checkedAt: string;
}

export interface MaintainerOverview {
	workflowMode: WorkflowMode;
	mergeSwitch: { armed: boolean; updatedBy: string; updatedAt: string };
	githubAuthMode: "github-app" | "token" | "unconfigured";
	githubAppSlug?: string;
	syncedAt: string | null;
	rules: RepoRulesBundle | null;
	stats: {
		openPrs: number;
		openIssues: number;
		merged7d: number;
		judgmentsStored: number;
		todoCount: number;
	};
}

export interface GitHubPluginStatus {
	provider: "github";
	capabilities: string[];
	authMode: "github-app" | "token" | "unconfigured";
	appIdConfigured: boolean;
	appSlug: string;
	allowedOwners?: string[];
	installUrl: string;
	appSettingsUrl?: string;
	setupUrl: string;
	webhookUrl: string;
	installations: Array<{
		id: number;
		accountLogin: string;
		accountType: string;
		appSlug?: string;
		repositorySelection?: "all" | "selected";
		htmlUrl?: string;
	}>;
	installationError?: string;
}

export interface GitHubCatalogRepo {
	id: number;
	name: string;
	fullName: string;
	owner: string;
	defaultBranch: string;
	private: boolean;
	description: string;
	htmlUrl: string;
	archived: boolean;
	installationId: number;
	registeredProjectId: string | null;
	workflowMode: WorkflowMode | null;
}

export interface GitHubCatalogInstallation {
	id: number;
	accountLogin: string;
	accountType: string;
	appSlug?: string;
	repositorySelection: "all" | "selected";
	htmlUrl: string;
	avatarUrl?: string;
	repositories: GitHubCatalogRepo[];
	error?: string;
}

export interface GitHubCatalogResponse {
	authMode: "github-app" | "token" | "unconfigured";
	appSlug: string;
	allowedOwners: string[];
	installUrl: string;
	appSettingsUrl: string;
	installations: GitHubCatalogInstallation[];
	error?: string;
}

export interface CutRcResponse {
	campaign: RcReleaseCampaign;
	repo: string;
	workflowDispatched: boolean;
	dispatchError?: string;
	githubWorkflowUrl: string;
	promoteWorkflowUrl: string;
	ghCommand: string;
}

export interface DashboardOverview {
	mode: "live" | "demo";
	project: ProjectSummary;
	projects: ProjectSummary[];
	features: FeaturePipelineItem[];
	cards: DecisionCard[];
	runners: RunnerNode[];
	runs?: RunSummary[];
	refract: RefractSummary;
	e2eRuns: E2eRun[];
	evidenceBundles: EvidenceBundle[];
	releases: RcReleaseCampaign[];
	activeReleaseTag: string;
	rcPolicy?: ProjectRcPolicy;
	acpConfig?: ProjectAcpConfig;
	maintainer?: MaintainerOverview;
	fetchedAt: string;
}
