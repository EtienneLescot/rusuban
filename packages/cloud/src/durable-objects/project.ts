import { DurableObject } from "cloudflare:workers";
import type {
	AcpHarness,
	ItemJudgment,
	NormalizedPr,
	NormalizedRepoSnapshot,
	RepoRulesBundle,
} from "@rusuban/protocol";
import { ACP_HARNESSES, ACP_ROLE_KEYS, normalizeAcpHarness } from "@rusuban/protocol";
import {
	evaluatePrGates,
	externalItemKey,
	isHumanMergeOrderEligible,
	isPrMergeEligible,
	type MaintainerGateResult,
	type TriagedIntent,
	type TriageQueueEntry,
	triageExternalSnapshot,
} from "@rusuban/triage";
import {
	type CreateNotificationChannelInput,
	CreateNotificationChannelSchema,
	dispatchNotificationToChannel,
	MAX_NOTIFICATION_DELIVERIES_PER_PROJECT,
	type NotificationChannelKind,
	type NotificationChannelRecord,
	type NotificationDeliveryRecord,
	type NotificationEvent,
	type NotificationEventType,
	type PublicNotificationChannel,
	toPublicNotificationChannel,
	type UpdateNotificationChannelInput,
	UpdateNotificationChannelSchema,
	validateNotificationWebhookUrl,
} from "../lib/notifications.js";
import {
	evaluateFeatureGateForDo,
	evaluateRcGate,
	filterCatalogForRole,
	type GateCheckResult,
	ProtocolMatrixCellAdapter,
	redactEvidenceForRole,
} from "../lib/project-helpers.js";
import type {
	CloudEnv,
	McpRole,
	RcCellStatus,
	RcGateKind,
	RcPriority,
	RcVerdict,
	RunnerOs,
	SdlcPhase,
	Tier,
	WorkflowMode,
} from "../types/env.js";
import type { RpcJsonObject } from "./run.js";

export interface FeatureRecord {
	id: string;
	ref: string;
	title: string;
	tier: Tier;
	phase: SdlcPhase;
	ownerAgent: string;
	branch: string;
	summary: string;
	ciGreen: boolean;
	qaCriticalPassed: boolean;
	rcTag?: string;
	gates: GateCheckResult[];
	createdAt: string;
	updatedAt: string;
}

export interface DecisionCardOption {
	id: string;
	label: string;
	effect: string;
	recommended?: boolean;
	merge?: boolean;
	message?: string;
}

export interface DecisionCardRecord {
	id: string;
	kind: "brief" | "mockup" | "waiver" | "rule" | "spec";
	featureRef: string;
	title: string;
	context: string;
	authorAgent: string;
	createdAt: string;
	status: "pending" | "approved" | "rejected";
	options: DecisionCardOption[];
	previewMeta?: string;
	answerDecision?: "approve" | "reject" | "custom";
	answerOptionId?: string;
	answerNote?: string;
	answeredAt?: string;
	answeredBy?: string;
}

export interface EvidenceBundleRecord {
	id: string;
	projectId: string;
	scenarioId: string;
	title: string;
	featureRef: string;
	releaseTag: string;
	platform: RunnerOs;
	runnerName: string;
	engine: "refract" | "e2e-computer-use" | "dev-probe" | "ci";
	binarySha256: string;
	expectedSha256: string;
	sha256Verified: boolean;
	passed: boolean;
	durationSec: number;
	artifacts: Array<{
		kind: "screenshot" | "video" | "contact-sheet" | "metrics" | "log";
		label?: string;
		r2Key: string;
		mediaUrl: string;
		timestampSec?: number;
		contentType?: string;
		sizeBytes?: number;
	}>;
	mechanicalChecks: Record<string, unknown>;
	criticalReview?: {
		satisfactionScore: number;
		defects: Array<{
			id: string;
			timestampSec: number;
			timestampLabel: string;
			severity: "critical" | "major" | "minor";
			summary: string;
		}>;
	};
	createdAt: string;
}

export type RcTransferMode = "strict" | "balanced" | "surgical";

export interface ProjectRcPolicy {
	mode: RcTransferMode;
	maxCarryOverHops: number;
	globalInvalidatePaths: string[];
	targets: string[];
	targetRoots: Record<string, string[]>;
}

export interface FeatureAcpOverrideRecord {
	harness?: AcpHarness;
	model?: string;
	updatedBy?: string;
	updatedAt?: string;
}

export interface ProjectAcpConfigRecord {
	defaultHarness: AcpHarness;
	defaultModel?: string;
	roleHarnesses: Record<string, AcpHarness>;
	roleModels: Record<string, string>;
	fallbackOrder: AcpHarness[];
	featureOverrides: Record<string, FeatureAcpOverrideRecord>;
}

export interface RcScenarioCheck {
	id: string;
	label: string;
	kind: "control" | "action" | "assertion";
	detail?: string;
}

export interface RcScenarioCell {
	scenarioId: string;
	platform: string;
	status: RcCellStatus;
	carriedOverFrom?: string;
	carryOverHops?: number;
	staleReason?: string;
	invalidationKind?: string;
	waiver?: {
		id: string;
		scenarioId: string;
		platform: string;
		reason: string;
		grantedBy: string;
		grantedAt: string;
		expiresAt?: string;
	};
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
	cells: Record<string, RcScenarioCell>;
}

export interface RcCampaignRecord {
	tag: string;
	project: string;
	commitSha: string;
	verdict: RcVerdict;
	blockingReasons: string[];
	githubIssueNumber: number;
	githubIssueUrl: string;
	createdAt: string;
	expectedSha256: Record<string, string>;
	targets: string[];
	policyMode: RcTransferMode;
	changedFilesCount: number;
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

export interface HoldoutScenarioRecord {
	id: string;
	domain: string;
	title: string;
	priority: RcPriority;
	gate: RcGateKind;
	mode: "static" | "animated-sequence" | "measurement" | "human-only";
	watchPaths: string[];
	platforms: string[];
	holdout: boolean;
	spec?: Record<string, unknown>;
}

/**
 * ProjectDO (sharded one per project via `env.PROJECT_DO.getByName(projectId)`):
 * Owns SDLC feature state machine (Tier 0/1/2), deterministic gate checks, human decision cards,
 * Holdout scenario registry, evidence bundles, waivers, and RC campaign evaluation via `@rusuban/protocol`.
 */
export class ProjectDO extends DurableObject<CloudEnv> {
	private lastWebhookSyncMs = 0;

	constructor(ctx: DurableObjectState, env: CloudEnv) {
		super(ctx, env);
		this.ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS project_meta (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					repo TEXT NOT NULL,
					default_branch TEXT NOT NULL DEFAULT 'main',
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS features (
					id TEXT PRIMARY KEY,
					ref TEXT UNIQUE NOT NULL,
					title TEXT NOT NULL,
					tier INTEGER NOT NULL,
					phase TEXT NOT NULL,
					owner_agent TEXT NOT NULL,
					branch TEXT NOT NULL DEFAULT '',
					summary TEXT NOT NULL DEFAULT '',
					ci_green INTEGER NOT NULL DEFAULT 0,
					qa_critical_passed INTEGER NOT NULL DEFAULT 0,
					rc_tag TEXT,
					gates_json TEXT NOT NULL DEFAULT '[]',
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS cards (
					id TEXT PRIMARY KEY,
					feature_ref TEXT NOT NULL,
					kind TEXT NOT NULL,
					title TEXT NOT NULL,
					context TEXT NOT NULL,
					author_agent TEXT NOT NULL,
					status TEXT NOT NULL DEFAULT 'pending',
					options_json TEXT NOT NULL DEFAULT '[]',
					preview_meta TEXT,
					answer_decision TEXT,
					answer_option_id TEXT,
					answer_note TEXT,
					answered_by TEXT,
					answered_at TEXT,
					created_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS holdout_scenarios (
					id TEXT PRIMARY KEY,
					domain TEXT NOT NULL,
					title TEXT NOT NULL,
					priority TEXT NOT NULL,
					gate TEXT NOT NULL,
					mode TEXT NOT NULL,
					watch_paths_json TEXT NOT NULL DEFAULT '[]',
					platforms_json TEXT NOT NULL DEFAULT '[]',
					holdout INTEGER NOT NULL DEFAULT 1,
					spec_json TEXT NOT NULL DEFAULT '{}',
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS evidence_bundles (
					id TEXT PRIMARY KEY,
					project_id TEXT NOT NULL,
					scenario_id TEXT NOT NULL,
					title TEXT NOT NULL,
					feature_ref TEXT NOT NULL DEFAULT '',
					release_tag TEXT NOT NULL DEFAULT '',
					platform TEXT NOT NULL,
					runner_name TEXT NOT NULL DEFAULT '',
					engine TEXT NOT NULL,
					binary_sha256 TEXT NOT NULL,
					expected_sha256 TEXT NOT NULL DEFAULT '',
					sha256_verified INTEGER NOT NULL DEFAULT 0,
					passed INTEGER NOT NULL DEFAULT 1,
					duration_sec REAL NOT NULL DEFAULT 0,
					artifacts_json TEXT NOT NULL DEFAULT '[]',
					mechanical_checks_json TEXT NOT NULL DEFAULT '{}',
					critical_review_json TEXT,
					created_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS rc_campaigns (
					tag TEXT PRIMARY KEY,
					project_id TEXT NOT NULL,
					commit_sha TEXT NOT NULL,
					verdict TEXT NOT NULL,
					blocking_reasons_json TEXT NOT NULL DEFAULT '[]',
					github_issue_number INTEGER NOT NULL DEFAULT 0,
					github_issue_url TEXT NOT NULL DEFAULT '',
					expected_sha256_json TEXT NOT NULL DEFAULT '{}',
					changed_files_json TEXT NOT NULL DEFAULT '[]',
					prev_tag TEXT,
					counts_json TEXT NOT NULL DEFAULT '{}',
					matrix_json TEXT NOT NULL DEFAULT '[]',
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS waivers (
					id TEXT PRIMARY KEY,
					release_tag TEXT NOT NULL,
					scenario_id TEXT NOT NULL,
					platform TEXT NOT NULL,
					reason TEXT NOT NULL,
					granted_by TEXT NOT NULL,
					granted_at TEXT NOT NULL,
					expires_at TEXT
				);
				CREATE TABLE IF NOT EXISTS maintainer_settings (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					merge_switch_armed INTEGER NOT NULL DEFAULT 0,
					updated_by TEXT NOT NULL DEFAULT '',
					updated_at TEXT NOT NULL DEFAULT ''
				);
				CREATE TABLE IF NOT EXISTS repo_rules (
					repo TEXT PRIMARY KEY,
					ref TEXT NOT NULL,
					tree_sha TEXT,
					observe_only INTEGER NOT NULL DEFAULT 1,
					files_json TEXT NOT NULL DEFAULT '[]',
					locks_json TEXT,
					errors_json TEXT NOT NULL DEFAULT '[]',
					loaded_at TEXT NOT NULL,
					checked_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS repo_snapshots (
					repo TEXT PRIMARY KEY,
					snapshot_json TEXT NOT NULL,
					synced_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS item_judgments (
					external_key TEXT PRIMARY KEY,
					judgment_json TEXT NOT NULL,
					judged_at TEXT NOT NULL,
					judged_by TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS feature_acp_overrides (
					feature_ref TEXT PRIMARY KEY,
					harness TEXT,
					model TEXT,
					updated_by TEXT NOT NULL DEFAULT '',
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS notification_channels (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					kind TEXT NOT NULL,
					url TEXT NOT NULL,
					secret_header TEXT,
					events_json TEXT NOT NULL DEFAULT '[]',
					enabled INTEGER NOT NULL DEFAULT 1,
					created_at TEXT NOT NULL,
					updated_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS notification_deliveries (
					id TEXT PRIMARY KEY,
					channel_id TEXT NOT NULL,
					channel_name TEXT NOT NULL,
					channel_kind TEXT NOT NULL,
					event_type TEXT NOT NULL,
					title TEXT NOT NULL,
					status TEXT NOT NULL,
					http_status INTEGER,
					error TEXT,
					delivered_at TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS project_runs (
					id TEXT PRIMARY KEY,
					feature_ref TEXT NOT NULL,
					runner_id TEXT,
					engine TEXT NOT NULL,
					title TEXT NOT NULL,
					status TEXT NOT NULL,
					satisfaction_score REAL,
					duration_sec REAL NOT NULL DEFAULT 0,
					summary_json TEXT NOT NULL DEFAULT '{}',
					started_at TEXT NOT NULL,
					finished_at TEXT
				);
				CREATE INDEX IF NOT EXISTS idx_evidence_bundles_release_tag
					ON evidence_bundles(release_tag, created_at DESC);
				CREATE INDEX IF NOT EXISTS idx_evidence_bundles_created_at
					ON evidence_bundles(created_at DESC);
				CREATE INDEX IF NOT EXISTS idx_cards_status_created_at
					ON cards(status, created_at DESC);
				CREATE INDEX IF NOT EXISTS idx_cards_feature_ref_status
					ON cards(feature_ref, status);
				CREATE INDEX IF NOT EXISTS idx_waivers_release_tag
					ON waivers(release_tag);
				CREATE INDEX IF NOT EXISTS idx_notification_deliveries_delivered_at
					ON notification_deliveries(delivered_at DESC);
				CREATE INDEX IF NOT EXISTS idx_project_runs_started_at
					ON project_runs(started_at DESC);
			`);
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE project_meta ADD COLUMN workflow_mode TEXT NOT NULL DEFAULT 'release-train'",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE project_meta ADD COLUMN parity_ref TEXT NOT NULL DEFAULT ''",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE project_meta ADD COLUMN rc_policy_json TEXT NOT NULL DEFAULT '{}'",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE project_meta ADD COLUMN acp_config_json TEXT NOT NULL DEFAULT '{}'",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE rc_campaigns ADD COLUMN policy_mode TEXT NOT NULL DEFAULT ''",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE rc_campaigns ADD COLUMN targets_json TEXT NOT NULL DEFAULT '[]'",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
			try {
				this.ctx.storage.sql.exec(
					"ALTER TABLE rc_campaigns ADD COLUMN global_invalidated_json TEXT NOT NULL DEFAULT '[]'",
				);
			} catch {
				// Column already exists on upgraded DO instances
			}
		});
	}

	initProject(input: {
		id: string;
		name: string;
		repo: string;
		defaultBranch?: string;
		workflowMode?: WorkflowMode;
		parityRef?: string;
	}): void {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO project_meta (id, name, repo, default_branch, workflow_mode, parity_ref, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   name = excluded.name,
			   repo = excluded.repo,
			   default_branch = excluded.default_branch,
			   workflow_mode = COALESCE(NULLIF(excluded.workflow_mode, ''), project_meta.workflow_mode),
			   parity_ref = CASE WHEN ? = 1 THEN excluded.parity_ref ELSE project_meta.parity_ref END,
			   updated_at = excluded.updated_at`,
			input.id,
			input.name,
			input.repo,
			input.defaultBranch ?? "main",
			input.workflowMode ?? "release-train",
			input.parityRef?.trim() ?? "",
			now,
			input.parityRef !== undefined ? 1 : 0,
		);
	}

	/**
	 * In-memory webhook sync coalescing gate (zero SQLite reads/writes).
	 * Prevents bursts of GitHub webhooks from triggering dozens of redundant full repo syncs.
	 */
	claimWebhookSyncSlot(minIntervalMs = 30_000): boolean {
		const now = Date.now();
		if (now - this.lastWebhookSyncMs < minIntervalMs) {
			return false;
		}
		this.lastWebhookSyncMs = now;
		return true;
	}

	setParityRef(parityRef: string): void {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			"UPDATE project_meta SET parity_ref = ?, updated_at = ?",
			parityRef.trim(),
			now,
		);
	}

	getRcPolicy(): ProjectRcPolicy {
		const row = this.ctx.storage.sql
			.exec<{ rc_policy_json?: string }>("SELECT rc_policy_json FROM project_meta LIMIT 1")
			.toArray()[0];
		let parsed: Partial<ProjectRcPolicy> = {};
		try {
			parsed = JSON.parse(row?.rc_policy_json || "{}") as Partial<ProjectRcPolicy>;
		} catch {
			parsed = {};
		}
		const mode: RcTransferMode =
			parsed.mode === "strict" || parsed.mode === "surgical" || parsed.mode === "balanced"
				? parsed.mode
				: "balanced";
		const maxCarryOverHops =
			typeof parsed.maxCarryOverHops === "number" &&
			Number.isInteger(parsed.maxCarryOverHops) &&
			parsed.maxCarryOverHops >= 0 &&
			parsed.maxCarryOverHops <= 20
				? parsed.maxCarryOverHops
				: 3;
		const globalInvalidatePaths = Array.isArray(parsed.globalInvalidatePaths)
			? parsed.globalInvalidatePaths.map((p) => String(p).trim()).filter(Boolean)
			: [];
		const targets = Array.isArray(parsed.targets)
			? parsed.targets.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
			: [];
		const targetRoots: Record<string, string[]> = {};
		if (parsed.targetRoots && typeof parsed.targetRoots === "object") {
			for (const [k, v] of Object.entries(parsed.targetRoots)) {
				const key = k.trim().toLowerCase();
				if (!key || !Array.isArray(v)) continue;
				const roots = v.map((r) => String(r).trim()).filter(Boolean);
				if (roots.length > 0) targetRoots[key] = roots;
			}
		}
		return {
			mode,
			maxCarryOverHops,
			globalInvalidatePaths,
			targets,
			targetRoots,
		};
	}

	async setRcPolicy(patch: Partial<ProjectRcPolicy>): Promise<ProjectRcPolicy> {
		const current = this.getRcPolicy();
		const next: ProjectRcPolicy = {
			mode:
				patch.mode === "strict" || patch.mode === "surgical" || patch.mode === "balanced"
					? patch.mode
					: current.mode,
			maxCarryOverHops:
				typeof patch.maxCarryOverHops === "number" &&
				Number.isInteger(patch.maxCarryOverHops) &&
				patch.maxCarryOverHops >= 0 &&
				patch.maxCarryOverHops <= 20
					? patch.maxCarryOverHops
					: current.maxCarryOverHops,
			globalInvalidatePaths:
				patch.globalInvalidatePaths !== undefined
					? patch.globalInvalidatePaths.map((p) => String(p).trim()).filter(Boolean)
					: current.globalInvalidatePaths,
			targets:
				patch.targets !== undefined
					? [...new Set(patch.targets.map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
					: current.targets,
			targetRoots: patch.targetRoots !== undefined ? patch.targetRoots : current.targetRoots,
		};
		if (JSON.stringify(next) === JSON.stringify(current)) {
			return current;
		}
		const now = new Date().toISOString();
		const existingMeta = this.getProjectMeta();
		if (existingMeta) {
			this.ctx.storage.sql.exec(
				"UPDATE project_meta SET rc_policy_json = ?, updated_at = ?",
				JSON.stringify(next),
				now,
			);
		}
		// Re-evaluate RC campaigns chronologically so Smart Carry-Over updates immediately
		const campaigns = this.ctx.storage.sql
			.exec<{ tag: string }>("SELECT tag FROM rc_campaigns ORDER BY created_at ASC")
			.toArray();
		for (const c of campaigns) {
			await this.evaluateRcCampaign(c.tag);
		}
		return next;
	}

	getAcpConfig(): ProjectAcpConfigRecord {
		const row = this.ctx.storage.sql
			.exec<{ acp_config_json?: string }>("SELECT acp_config_json FROM project_meta LIMIT 1")
			.toArray()[0];
		let parsed: {
			defaultHarness?: string;
			defaultModel?: string;
			roleHarnesses?: Record<string, string>;
			roleModels?: Record<string, string>;
			fallbackOrder?: string[];
		} = {};
		try {
			parsed = JSON.parse(row?.acp_config_json || "{}") as typeof parsed;
		} catch {
			parsed = {};
		}

		const defaultHarness = normalizeAcpHarness(parsed.defaultHarness) ?? "claude";
		const defaultModel = parsed.defaultModel?.trim() || undefined;
		const validRoles = new Set<string>(ACP_ROLE_KEYS);

		const roleHarnesses: Record<string, AcpHarness> = {};
		if (parsed.roleHarnesses && typeof parsed.roleHarnesses === "object") {
			for (const [roleKey, rawHarness] of Object.entries(parsed.roleHarnesses)) {
				if (!validRoles.has(roleKey)) continue;
				const norm = normalizeAcpHarness(rawHarness);
				if (norm) roleHarnesses[roleKey] = norm;
			}
		}

		const roleModels: Record<string, string> = {};
		if (parsed.roleModels && typeof parsed.roleModels === "object") {
			for (const [roleKey, rawModel] of Object.entries(parsed.roleModels)) {
				if (!validRoles.has(roleKey)) continue;
				const clean = String(rawModel ?? "").trim();
				if (clean) roleModels[roleKey] = clean;
			}
		}

		const fallbackOrder: AcpHarness[] = [];
		const rawOrder = Array.isArray(parsed.fallbackOrder)
			? parsed.fallbackOrder
			: ["claude", "codex", "antigravity", "opencode"];
		for (const entry of rawOrder) {
			const norm = normalizeAcpHarness(entry);
			if (norm && !fallbackOrder.includes(norm)) {
				fallbackOrder.push(norm);
			}
		}
		for (const h of ACP_HARNESSES) {
			if (!fallbackOrder.includes(h)) fallbackOrder.push(h);
		}

		const overrideRows = this.ctx.storage.sql
			.exec<{
				feature_ref: string;
				harness: string | null;
				model: string | null;
				updated_by: string;
				updated_at: string;
			}>(
				"SELECT feature_ref, harness, model, updated_by, updated_at FROM feature_acp_overrides ORDER BY updated_at DESC",
			)
			.toArray();
		const featureOverrides: Record<string, FeatureAcpOverrideRecord> = {};
		for (const ov of overrideRows) {
			const harness = normalizeAcpHarness(ov.harness ?? undefined) ?? undefined;
			const model = ov.model?.trim() || undefined;
			if (!harness && !model) continue;
			featureOverrides[ov.feature_ref] = {
				...(harness ? { harness } : {}),
				...(model ? { model } : {}),
				...(ov.updated_by ? { updatedBy: ov.updated_by } : {}),
				...(ov.updated_at ? { updatedAt: ov.updated_at } : {}),
			};
		}

		return {
			defaultHarness,
			...(defaultModel ? { defaultModel } : {}),
			roleHarnesses,
			roleModels,
			fallbackOrder,
			featureOverrides,
		};
	}

	setAcpConfig(patch: {
		defaultHarness?: string;
		defaultModel?: string | null;
		roleHarnesses?: Record<string, string | null>;
		roleModels?: Record<string, string | null>;
		fallbackOrder?: string[];
	}): ProjectAcpConfigRecord {
		const current = this.getAcpConfig();
		const validRoles = new Set<string>(ACP_ROLE_KEYS);

		const defaultHarness =
			patch.defaultHarness !== undefined
				? (normalizeAcpHarness(patch.defaultHarness) ?? current.defaultHarness)
				: current.defaultHarness;
		const defaultModel =
			patch.defaultModel === null
				? undefined
				: patch.defaultModel !== undefined
					? patch.defaultModel.trim() || undefined
					: current.defaultModel;

		const roleHarnesses: Record<string, AcpHarness> = { ...current.roleHarnesses };
		if (patch.roleHarnesses) {
			for (const [roleKey, rawHarness] of Object.entries(patch.roleHarnesses)) {
				if (!validRoles.has(roleKey)) continue;
				if (rawHarness === null || rawHarness === "") {
					delete roleHarnesses[roleKey];
				} else {
					const norm = normalizeAcpHarness(rawHarness);
					if (norm) roleHarnesses[roleKey] = norm;
				}
			}
		}

		const roleModels: Record<string, string> = { ...current.roleModels };
		if (patch.roleModels) {
			for (const [roleKey, rawModel] of Object.entries(patch.roleModels)) {
				if (!validRoles.has(roleKey)) continue;
				if (rawModel === null || rawModel.trim() === "") {
					delete roleModels[roleKey];
				} else {
					roleModels[roleKey] = rawModel.trim();
				}
			}
		}

		const fallbackOrder: AcpHarness[] = [];
		const sourceOrder =
			patch.fallbackOrder && patch.fallbackOrder.length > 0
				? patch.fallbackOrder
				: current.fallbackOrder;
		for (const item of sourceOrder) {
			const norm = normalizeAcpHarness(item);
			if (norm && !fallbackOrder.includes(norm)) {
				fallbackOrder.push(norm);
			}
		}
		for (const h of ACP_HARNESSES) {
			if (!fallbackOrder.includes(h)) fallbackOrder.push(h);
		}

		const persisted = {
			defaultHarness,
			...(defaultModel ? { defaultModel } : {}),
			roleHarnesses,
			roleModels,
			fallbackOrder,
		};
		const now = new Date().toISOString();
		const existingMeta = this.getProjectMeta();
		if (existingMeta) {
			this.ctx.storage.sql.exec(
				"UPDATE project_meta SET acp_config_json = ?, updated_at = ?",
				JSON.stringify(persisted),
				now,
			);
		} else {
			this.ctx.storage.sql.exec(
				`INSERT INTO project_meta (id, name, repo, default_branch, acp_config_json, updated_at)
				 VALUES (?, ?, '', 'main', ?, ?)`,
				"default",
				"default",
				JSON.stringify(persisted),
				now,
			);
		}
		return this.getAcpConfig();
	}

	setFeatureAcpOverride(
		featureRef: string,
		override: {
			harness?: string | null;
			model?: string | null;
			clear?: boolean;
			updatedBy?: string;
		},
	): ProjectAcpConfigRecord {
		const ref = featureRef.trim();
		if (!ref) {
			throw new Error("featureRef must not be empty");
		}
		if (override.clear) {
			this.ctx.storage.sql.exec("DELETE FROM feature_acp_overrides WHERE feature_ref = ?", ref);
			return this.getAcpConfig();
		}

		const existing = this.ctx.storage.sql
			.exec<{ harness: string | null; model: string | null }>(
				"SELECT harness, model FROM feature_acp_overrides WHERE feature_ref = ? LIMIT 1",
				ref,
			)
			.toArray()[0];

		let nextHarness: AcpHarness | null =
			normalizeAcpHarness(existing?.harness ?? undefined) ?? null;
		if (override.harness === null || override.harness === "") {
			nextHarness = null;
		} else if (override.harness !== undefined) {
			const norm = normalizeAcpHarness(override.harness);
			if (!norm) {
				throw new Error(
					`Unsupported ACP harness "${override.harness}". Expected one of: codex, claude, antigravity (agy), opencode.`,
				);
			}
			nextHarness = norm;
		}

		let nextModel: string | null = existing?.model?.trim() || null;
		if (override.model === null || override.model === "") {
			nextModel = null;
		} else if (override.model !== undefined) {
			nextModel = override.model.trim() || null;
		}

		if (!nextHarness && !nextModel) {
			this.ctx.storage.sql.exec("DELETE FROM feature_acp_overrides WHERE feature_ref = ?", ref);
			return this.getAcpConfig();
		}

		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO feature_acp_overrides (feature_ref, harness, model, updated_by, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(feature_ref) DO UPDATE SET
			   harness = excluded.harness,
			   model = excluded.model,
			   updated_by = excluded.updated_by,
			   updated_at = excluded.updated_at`,
			ref,
			nextHarness,
			nextModel,
			override.updatedBy ?? "",
			now,
		);
		return this.getAcpConfig();
	}

	getProjectMeta(): {
		id: string;
		name: string;
		repo: string;
		defaultBranch: string;
		workflowMode: WorkflowMode;
		parityRef: string;
	} | null {
		const row = this.ctx.storage.sql
			.exec<{
				id: string;
				name: string;
				repo: string;
				default_branch: string;
				workflow_mode?: string;
				parity_ref?: string;
			}>(
				"SELECT id, name, repo, default_branch, workflow_mode, parity_ref FROM project_meta LIMIT 1",
			)
			.toArray()[0];
		if (!row) return null;
		return {
			id: row.id,
			name: row.name,
			repo: row.repo,
			defaultBranch: row.default_branch,
			workflowMode: row.workflow_mode === "continuous" ? "continuous" : "release-train",
			parityRef: row.parity_ref?.trim() ?? "",
		};
	}

	upsertFeature(input: {
		id: string;
		ref: string;
		title: string;
		tier: Tier;
		phase?: SdlcPhase;
		ownerAgent: string;
		branch?: string;
		summary?: string;
		ciGreen?: boolean;
		qaCriticalPassed?: boolean;
		rcTag?: string;
	}): FeatureRecord {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO features (id, ref, title, tier, phase, owner_agent, branch, summary, ci_green, qa_critical_passed, rc_tag, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   title = excluded.title,
			   tier = excluded.tier,
			   owner_agent = excluded.owner_agent,
			   branch = COALESCE(NULLIF(excluded.branch, ''), features.branch),
			   summary = COALESCE(NULLIF(excluded.summary, ''), features.summary),
			   ci_green = excluded.ci_green,
			   qa_critical_passed = excluded.qa_critical_passed,
			   rc_tag = COALESCE(excluded.rc_tag, features.rc_tag),
			   updated_at = excluded.updated_at`,
			input.id,
			input.ref,
			input.title,
			input.tier,
			input.phase ?? "discovery",
			input.ownerAgent,
			input.branch ?? "",
			input.summary ?? "",
			input.ciGreen ? 1 : 0,
			input.qaCriticalPassed ? 1 : 0,
			input.rcTag ?? null,
			now,
			now,
		);
		const feat = this.getFeature(input.id);
		if (!feat) throw new Error(`Feature ${input.id} missing after upsert`);
		return feat;
	}

	getFeature(idOrRef: string): FeatureRecord | null {
		const row = this.ctx.storage.sql
			.exec<{
				id: string;
				ref: string;
				title: string;
				tier: Tier;
				phase: SdlcPhase;
				owner_agent: string;
				branch: string;
				summary: string;
				ci_green: number;
				qa_critical_passed: number;
				rc_tag: string | null;
				created_at: string;
				updated_at: string;
			}>("SELECT * FROM features WHERE id = ? OR ref = ? LIMIT 1", idOrRef, idOrRef)
			.toArray()[0];
		if (!row) return null;
		const gateEval = this.evaluateFeatureGateInternal(row);
		return {
			id: row.id,
			ref: row.ref,
			title: row.title,
			tier: row.tier,
			phase: row.phase,
			ownerAgent: row.owner_agent,
			branch: row.branch,
			summary: row.summary,
			ciGreen: row.ci_green === 1,
			qaCriticalPassed: row.qa_critical_passed === 1,
			rcTag: row.rc_tag ?? undefined,
			gates: gateEval.checks,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	listFeatures(): FeatureRecord[] {
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				ref: string;
				title: string;
				tier: Tier;
				phase: SdlcPhase;
				owner_agent: string;
				branch: string;
				summary: string;
				ci_green: number;
				qa_critical_passed: number;
				rc_tag: string | null;
				created_at: string;
				updated_at: string;
			}>("SELECT * FROM features ORDER BY updated_at DESC")
			.toArray();
		if (rows.length === 0) return [];

		const meta = this.getProjectMeta();
		const projectId = meta?.id ?? "default";
		const workflowMode = meta?.workflowMode ?? "continuous";

		const approvedByRef = new Map<string, Set<string>>();
		const pendingByRef = new Map<string, string[]>();
		for (const c of this.ctx.storage.sql
			.exec<{ id: string; feature_ref: string; kind: string; status: string }>(
				"SELECT id, feature_ref, kind, status FROM cards WHERE status IN ('approved', 'pending')",
			)
			.toArray()) {
			if (c.status === "approved") {
				let set = approvedByRef.get(c.feature_ref);
				if (!set) {
					set = new Set<string>();
					approvedByRef.set(c.feature_ref, set);
				}
				set.add(c.kind);
			} else if (c.status === "pending") {
				let list = pendingByRef.get(c.feature_ref);
				if (!list) {
					list = [];
					pendingByRef.set(c.feature_ref, list);
				}
				list.push(c.id);
			}
		}

		const rcVerdicts = new Map<string, RcVerdict>();
		if (rows.some((r) => Boolean(r.rc_tag))) {
			for (const rc of this.ctx.storage.sql
				.exec<{ tag: string; verdict: RcVerdict }>("SELECT tag, verdict FROM rc_campaigns")
				.toArray()) {
				rcVerdicts.set(rc.tag, rc.verdict);
			}
		}

		return rows.map((row) => {
			const approvedKinds = approvedByRef.get(row.ref);
			const gateEval = evaluateFeatureGateForDo({
				featureId: row.id,
				projectId,
				title: row.title,
				tier: row.tier,
				phase: row.phase,
				workflowMode,
				hasApprovedBriefCard: Boolean(approvedKinds?.has("brief")),
				hasApprovedMockupCard: Boolean(approvedKinds?.has("mockup")),
				hasApprovedSpecCard: Boolean(approvedKinds?.has("spec")),
				openCardIds: pendingByRef.get(row.ref) ?? [],
				ciGreen: row.ci_green === 1,
				qaCriticalPassed: row.qa_critical_passed === 1,
				rcVerdict: row.rc_tag ? rcVerdicts.get(row.rc_tag) : undefined,
			});
			return {
				id: row.id,
				ref: row.ref,
				title: row.title,
				tier: row.tier,
				phase: row.phase,
				ownerAgent: row.owner_agent,
				branch: row.branch,
				summary: row.summary,
				ciGreen: row.ci_green === 1,
				qaCriticalPassed: row.qa_critical_passed === 1,
				rcTag: row.rc_tag ?? undefined,
				gates: gateEval.checks,
				createdAt: row.created_at,
				updatedAt: row.updated_at,
			};
		});
	}

	private evaluateFeatureGateInternal(row: {
		id: string;
		ref: string;
		title: string;
		tier: Tier;
		phase: SdlcPhase;
		ci_green: number;
		qa_critical_passed: number;
		rc_tag: string | null;
	}) {
		const approvedKinds = new Set(
			this.ctx.storage.sql
				.exec<{ kind: string }>(
					"SELECT kind FROM cards WHERE feature_ref = ? AND status = 'approved'",
					row.ref,
				)
				.toArray()
				.map((c) => c.kind),
		);
		const pendingCardIds = this.ctx.storage.sql
			.exec<{ id: string }>(
				"SELECT id FROM cards WHERE feature_ref = ? AND status = 'pending'",
				row.ref,
			)
			.toArray()
			.map((c) => c.id);
		let rcVerdict: RcVerdict | undefined;
		if (row.rc_tag) {
			const rcRow = this.ctx.storage.sql
				.exec<{ verdict: RcVerdict }>("SELECT verdict FROM rc_campaigns WHERE tag = ?", row.rc_tag)
				.toArray()[0];
			rcVerdict = rcRow?.verdict;
		}
		const meta = this.getProjectMeta();
		const projectId = meta?.id ?? "default";
		return evaluateFeatureGateForDo({
			featureId: row.id,
			projectId,
			title: row.title,
			tier: row.tier,
			phase: row.phase,
			workflowMode: meta?.workflowMode ?? "continuous",
			hasApprovedBriefCard: approvedKinds.has("brief"),
			hasApprovedMockupCard: approvedKinds.has("mockup"),
			hasApprovedSpecCard: approvedKinds.has("spec"),
			openCardIds: pendingCardIds,
			ciGreen: row.ci_green === 1,
			qaCriticalPassed: row.qa_critical_passed === 1,
			rcVerdict,
		});
	}

	checkFeatureGate(idOrRef: string) {
		const feat = this.getFeature(idOrRef);
		if (!feat) {
			return { found: false as const, error: `Feature ${idOrRef} not found` };
		}
		const row = this.ctx.storage.sql
			.exec<{
				id: string;
				ref: string;
				title: string;
				tier: Tier;
				phase: SdlcPhase;
				ci_green: number;
				qa_critical_passed: number;
				rc_tag: string | null;
			}>(
				"SELECT id, ref, title, tier, phase, ci_green, qa_critical_passed, rc_tag FROM features WHERE id = ?",
				feat.id,
			)
			.one();
		const evaluation = this.evaluateFeatureGateInternal(row);
		return { found: true as const, feature: feat, ...evaluation };
	}

	advanceFeaturePhase(
		idOrRef: string,
		targetPhase?: SdlcPhase,
	): {
		ok: boolean;
		feature?: FeatureRecord;
		blockingReasons?: string[];
		error?: string;
	} {
		const check = this.checkFeatureGate(idOrRef);
		if (!check.found) {
			return { ok: false, error: check.error };
		}
		if (!check.canAdvance || !check.nextPhase) {
			return {
				ok: false,
				feature: check.feature,
				blockingReasons: check.blockingReasons,
				error:
					check.blockingReasons.length > 0
						? `Gate blocked: ${check.blockingReasons.join("; ")}`
						: "Feature is already at terminal phase",
			};
		}
		if (targetPhase && targetPhase !== check.nextPhase) {
			return {
				ok: false,
				feature: check.feature,
				blockingReasons: [
					`Next valid phase for tier ${check.feature.tier} is ${check.nextPhase}, not ${targetPhase}`,
				],
				error: `Invalid target phase ${targetPhase}; expected ${check.nextPhase}`,
			};
		}
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			"UPDATE features SET phase = ?, gates_json = ?, updated_at = ? WHERE id = ?",
			check.nextPhase,
			JSON.stringify(check.checks),
			now,
			check.feature.id,
		);
		const updatedFeat = this.getFeature(check.feature.id);
		if (!updatedFeat) return { ok: false, error: "Feature missing after update" };
		return { ok: true, feature: updatedFeat };
	}

	markFeatureChecks(
		idOrRef: string,
		updates: { ciGreen?: boolean; qaCriticalPassed?: boolean; rcTag?: string },
	): FeatureRecord | null {
		const feat = this.getFeature(idOrRef);
		if (!feat) return null;
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`UPDATE features SET
			   ci_green = COALESCE(?, ci_green),
			   qa_critical_passed = COALESCE(?, qa_critical_passed),
			   rc_tag = COALESCE(?, rc_tag),
			   updated_at = ?
			 WHERE id = ?`,
			updates.ciGreen === undefined ? null : updates.ciGreen ? 1 : 0,
			updates.qaCriticalPassed === undefined ? null : updates.qaCriticalPassed ? 1 : 0,
			updates.rcTag ?? null,
			now,
			feat.id,
		);
		return this.getFeature(feat.id);
	}

	async createDecisionCard(input: {
		id?: string;
		kind: DecisionCardRecord["kind"];
		featureRef: string;
		title: string;
		context: string;
		authorAgent: string;
		options: DecisionCardOption[];
		previewMeta?: string;
	}): Promise<DecisionCardRecord> {
		const id = input.id ?? `card_${crypto.randomUUID().slice(0, 10)}`;
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO cards (id, feature_ref, kind, title, context, author_agent, status, options_json, preview_meta, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
			id,
			input.featureRef,
			input.kind,
			input.title,
			input.context,
			input.authorAgent,
			JSON.stringify(input.options),
			input.previewMeta ?? null,
			now,
		);
		const created = this.getCard(id);
		if (!created) throw new Error(`Card ${id} missing after insert`);

		try {
			const projectId = this.resolveProjectId();
			const domain = this.env.RUSUBAN_DOMAIN || "localhost";
			await this.dispatchProjectNotification({
				eventType: "decision.required",
				title: `Decision required: ${created.title}`,
				summary: `[${created.kind}] ${created.featureRef} by ${created.authorAgent} — ${created.context.slice(0, 240)}`,
				url: `https://${domain}/?project=${encodeURIComponent(projectId)}&card=${encodeURIComponent(created.id)}`,
				payload: {
					cardId: created.id,
					kind: created.kind,
					featureRef: created.featureRef,
					authorAgent: created.authorAgent,
				},
			});
		} catch {
			// Best-effort outbound notification
		}

		return created;
	}

	private mapCardRow(r: {
		id: string;
		feature_ref: string;
		kind: DecisionCardRecord["kind"];
		title: string;
		context: string;
		author_agent: string;
		status: DecisionCardRecord["status"];
		options_json: string;
		preview_meta: string | null;
		answer_decision: "approve" | "reject" | "custom" | null;
		answer_option_id: string | null;
		answer_note: string | null;
		answered_by: string | null;
		answered_at: string | null;
		created_at: string;
	}): DecisionCardRecord {
		return {
			id: r.id,
			kind: r.kind,
			featureRef: r.feature_ref,
			title: r.title,
			context: r.context,
			authorAgent: r.author_agent,
			createdAt: r.created_at,
			status: r.status,
			options: JSON.parse(r.options_json) as DecisionCardOption[],
			previewMeta: r.preview_meta ?? undefined,
			answerDecision: r.answer_decision ?? undefined,
			answerOptionId: r.answer_option_id ?? undefined,
			answerNote: r.answer_note ?? undefined,
			answeredBy: r.answered_by ?? undefined,
			answeredAt: r.answered_at ?? undefined,
		};
	}

	getCard(cardId: string): DecisionCardRecord | null {
		const r = this.ctx.storage.sql
			.exec<{
				id: string;
				feature_ref: string;
				kind: DecisionCardRecord["kind"];
				title: string;
				context: string;
				author_agent: string;
				status: DecisionCardRecord["status"];
				options_json: string;
				preview_meta: string | null;
				answer_decision: "approve" | "reject" | "custom" | null;
				answer_option_id: string | null;
				answer_note: string | null;
				answered_by: string | null;
				answered_at: string | null;
				created_at: string;
			}>("SELECT * FROM cards WHERE id = ?", cardId)
			.toArray()[0];
		return r ? this.mapCardRow(r) : null;
	}

	listCards(status?: "pending" | "approved" | "rejected"): DecisionCardRecord[] {
		type CardSqlRow = {
			id: string;
			feature_ref: string;
			kind: DecisionCardRecord["kind"];
			title: string;
			context: string;
			author_agent: string;
			status: DecisionCardRecord["status"];
			options_json: string;
			preview_meta: string | null;
			answer_decision: "approve" | "reject" | "custom" | null;
			answer_option_id: string | null;
			answer_note: string | null;
			answered_by: string | null;
			answered_at: string | null;
			created_at: string;
		};
		const rows = status
			? this.ctx.storage.sql
					.exec<CardSqlRow>("SELECT * FROM cards WHERE status = ? ORDER BY created_at DESC", status)
					.toArray()
			: this.ctx.storage.sql
					.exec<CardSqlRow>("SELECT * FROM cards ORDER BY created_at DESC")
					.toArray();
		return rows.map((r) => this.mapCardRow(r));
	}

	/**
	 * Human-only method invoked exclusively by `POST /api/v1/cards/:id/answer`
	 * (behind Cloudflare Access auth). Never exposed to MCP (FR-091).
	 */
	answerDecisionCard(
		cardId: string,
		input: {
			decision: "approve" | "reject" | "custom";
			optionId?: string;
			note?: string;
			answeredBy: string;
		},
	): { ok: boolean; card?: DecisionCardRecord; error?: string } {
		const card = this.getCard(cardId);
		if (!card) {
			return { ok: false, error: `Card ${cardId} not found` };
		}
		if (card.status !== "pending") {
			return { ok: false, error: `Card ${cardId} is already ${card.status}` };
		}
		const newStatus = input.decision === "reject" ? "rejected" : "approved";
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`UPDATE cards
			 SET status = ?, answer_decision = ?, answer_option_id = ?, answer_note = ?, answered_by = ?, answered_at = ?
			 WHERE id = ?`,
			newStatus,
			input.decision,
			input.optionId ?? null,
			input.note ?? null,
			input.answeredBy,
			now,
			cardId,
		);
		const updatedCard = this.getCard(cardId);
		if (!updatedCard) return { ok: false, error: `Card ${cardId} missing after update` };
		return { ok: true, card: updatedCard };
	}

	upsertHoldoutScenario(input: {
		id: string;
		domain: string;
		title: string;
		priority: RcPriority;
		gate: RcGateKind;
		mode: "static" | "animated-sequence" | "measurement" | "human-only";
		watchPaths: string[];
		platforms: string[];
		holdout?: boolean;
		spec?: Record<string, unknown>;
	}): void {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO holdout_scenarios (id, domain, title, priority, gate, mode, watch_paths_json, platforms_json, holdout, spec_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   domain = excluded.domain,
			   title = excluded.title,
			   priority = excluded.priority,
			   gate = excluded.gate,
			   mode = excluded.mode,
			   watch_paths_json = excluded.watch_paths_json,
			   platforms_json = excluded.platforms_json,
			   holdout = excluded.holdout,
			   spec_json = excluded.spec_json,
			   updated_at = excluded.updated_at`,
			input.id,
			input.domain,
			input.title,
			input.priority,
			input.gate,
			input.mode,
			JSON.stringify(input.watchPaths),
			JSON.stringify(input.platforms),
			input.holdout === false ? 0 : 1,
			JSON.stringify(input.spec ?? {}),
			now,
		);
	}

	async upsertHoldoutScenariosBatch(
		scenarios: Array<{
			id: string;
			domain: string;
			title: string;
			priority: RcPriority;
			gate: RcGateKind;
			mode: "static" | "animated-sequence" | "measurement" | "human-only";
			watchPaths: string[];
			platforms: string[];
			holdout?: boolean;
			spec?: Record<string, unknown>;
		}>,
		options?: { replaceNonHoldout?: boolean },
	): Promise<{ count: number; pruned: number }> {
		const existingRows = this.ctx.storage.sql
			.exec<{
				id: string;
				domain: string;
				title: string;
				priority: string;
				gate: string;
				mode: string;
				watch_paths_json: string;
				platforms_json: string;
				holdout: number;
				spec_json: string;
			}>(
				"SELECT id, domain, title, priority, gate, mode, watch_paths_json, platforms_json, holdout, spec_json FROM holdout_scenarios",
			)
			.toArray();
		const existingById = new Map(existingRows.map((row) => [row.id, row]));

		let changed = 0;
		for (const s of scenarios) {
			const watchPathsJson = JSON.stringify(s.watchPaths);
			const platformsJson = JSON.stringify(s.platforms);
			const holdoutInt = s.holdout === false ? 0 : 1;
			const specJson = JSON.stringify(s.spec ?? {});
			const prev = existingById.get(s.id);
			if (
				prev &&
				prev.domain === s.domain &&
				prev.title === s.title &&
				prev.priority === s.priority &&
				prev.gate === s.gate &&
				prev.mode === s.mode &&
				prev.watch_paths_json === watchPathsJson &&
				prev.platforms_json === platformsJson &&
				prev.holdout === holdoutInt &&
				prev.spec_json === specJson
			) {
				continue;
			}
			this.upsertHoldoutScenario(s);
			changed += 1;
		}
		let pruned = 0;
		if (options?.replaceNonHoldout && scenarios.length > 0) {
			const incomingIds = new Set(scenarios.map((s) => s.id));
			for (const row of existingRows) {
				if (row.holdout === 0 && !incomingIds.has(row.id)) {
					this.ctx.storage.sql.exec("DELETE FROM holdout_scenarios WHERE id = ?", row.id);
					pruned += 1;
				}
			}
		}
		if (changed > 0 || pruned > 0) {
			const campaigns = this.ctx.storage.sql
				.exec<{ tag: string }>("SELECT tag FROM rc_campaigns ORDER BY created_at ASC")
				.toArray();
			for (const c of campaigns) {
				await this.evaluateRcCampaign(c.tag);
			}
		}
		return { count: scenarios.length, pruned };
	}

	listHoldoutScenarios(includeSpec = false, role?: McpRole): HoldoutScenarioRecord[] {
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				domain: string;
				title: string;
				priority: RcPriority;
				gate: RcGateKind;
				mode: HoldoutScenarioRecord["mode"];
				watch_paths_json: string;
				platforms_json: string;
				holdout: number;
				spec_json: string;
			}>("SELECT * FROM holdout_scenarios ORDER BY priority ASC, id ASC")
			.toArray();

		const all = rows.map((r) => ({
			id: r.id,
			domain: r.domain,
			title: r.title,
			priority: r.priority,
			gate: r.gate,
			mode: r.mode,
			watchPaths: JSON.parse(r.watch_paths_json) as string[],
			platforms: JSON.parse(r.platforms_json) as RunnerOs[],
			holdout: r.holdout === 1,
			...(includeSpec ? { spec: JSON.parse(r.spec_json) as Record<string, unknown> } : {}),
		}));

		if (!role) return all;
		const visibleIds = new Set(filterCatalogForRole(role, all).map((e) => e.id));
		return all.filter((s) => visibleIds.has(s.id));
	}

	async submitEvidenceBundle(
		input: Omit<EvidenceBundleRecord, "createdAt" | "sha256Verified">,
	): Promise<EvidenceBundleRecord> {
		const now = new Date().toISOString();
		const shaVerified =
			!input.expectedSha256 ||
			input.binarySha256.toLowerCase() === input.expectedSha256.toLowerCase();

		this.ctx.storage.sql.exec(
			`INSERT INTO evidence_bundles (
				id, project_id, scenario_id, title, feature_ref, release_tag, platform, runner_name,
				engine, binary_sha256, expected_sha256, sha256_verified, passed, duration_sec,
				artifacts_json, mechanical_checks_json, critical_review_json, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
			  passed = excluded.passed,
			  sha256_verified = excluded.sha256_verified,
			  artifacts_json = excluded.artifacts_json,
			  mechanical_checks_json = excluded.mechanical_checks_json,
			  critical_review_json = excluded.critical_review_json`,
			input.id,
			input.projectId,
			input.scenarioId,
			input.title,
			input.featureRef,
			input.releaseTag,
			input.platform,
			input.runnerName,
			input.engine,
			input.binarySha256,
			input.expectedSha256,
			shaVerified ? 1 : 0,
			input.passed ? 1 : 0,
			input.durationSec,
			JSON.stringify(input.artifacts),
			JSON.stringify(input.mechanicalChecks),
			input.criticalReview ? JSON.stringify(input.criticalReview) : null,
			now,
		);

		const bundle = this.getEvidenceBundle(input.id);
		if (!bundle) throw new Error(`Evidence bundle ${input.id} missing after submit`);

		if (input.releaseTag) {
			const existingRc = this.ctx.storage.sql
				.exec<{ tag: string }>("SELECT tag FROM rc_campaigns WHERE tag = ?", input.releaseTag)
				.toArray()[0];
			if (existingRc) {
				await this.evaluateRcCampaign(input.releaseTag);
			}
		}

		return bundle;
	}

	private mapEvidenceBundleRow(r: {
		id: string;
		project_id: string;
		scenario_id: string;
		title: string;
		feature_ref: string;
		release_tag: string;
		platform: RunnerOs;
		runner_name: string;
		engine: EvidenceBundleRecord["engine"];
		binary_sha256: string;
		expected_sha256: string;
		sha256_verified: number;
		passed: number;
		duration_sec: number;
		artifacts_json: string;
		mechanical_checks_json: string;
		critical_review_json: string | null;
		created_at: string;
	}): EvidenceBundleRecord {
		return {
			id: r.id,
			projectId: r.project_id,
			scenarioId: r.scenario_id,
			title: r.title,
			featureRef: r.feature_ref,
			releaseTag: r.release_tag,
			platform: r.platform,
			runnerName: r.runner_name,
			engine: r.engine,
			binarySha256: r.binary_sha256,
			expectedSha256: r.expected_sha256,
			sha256Verified: r.sha256_verified === 1,
			passed: r.passed === 1,
			durationSec: r.duration_sec,
			artifacts: JSON.parse(r.artifacts_json) as EvidenceBundleRecord["artifacts"],
			mechanicalChecks: JSON.parse(r.mechanical_checks_json) as Record<string, unknown>,
			criticalReview: r.critical_review_json
				? (JSON.parse(r.critical_review_json) as EvidenceBundleRecord["criticalReview"])
				: undefined,
			createdAt: r.created_at,
		};
	}

	getEvidenceBundle(bundleId: string, role?: McpRole): EvidenceBundleRecord | null {
		const r = this.ctx.storage.sql
			.exec<{
				id: string;
				project_id: string;
				scenario_id: string;
				title: string;
				feature_ref: string;
				release_tag: string;
				platform: RunnerOs;
				runner_name: string;
				engine: EvidenceBundleRecord["engine"];
				binary_sha256: string;
				expected_sha256: string;
				sha256_verified: number;
				passed: number;
				duration_sec: number;
				artifacts_json: string;
				mechanical_checks_json: string;
				critical_review_json: string | null;
				created_at: string;
			}>("SELECT * FROM evidence_bundles WHERE id = ?", bundleId)
			.toArray()[0];
		if (!r) return null;

		const bundle = this.mapEvidenceBundleRow(r);
		if (!role) return bundle;
		const holdoutIds = new Set(
			this.listHoldoutScenarios(false)
				.filter((s) => s.holdout)
				.map((s) => s.id),
		);
		return redactEvidenceForRole(role, bundle, holdoutIds);
	}

	listEvidenceBundles(releaseTag?: string): EvidenceBundleRecord[] {
		type EvidenceSqlRow = {
			id: string;
			project_id: string;
			scenario_id: string;
			title: string;
			feature_ref: string;
			release_tag: string;
			platform: RunnerOs;
			runner_name: string;
			engine: EvidenceBundleRecord["engine"];
			binary_sha256: string;
			expected_sha256: string;
			sha256_verified: number;
			passed: number;
			duration_sec: number;
			artifacts_json: string;
			mechanical_checks_json: string;
			critical_review_json: string | null;
			created_at: string;
		};
		const rows = releaseTag
			? this.ctx.storage.sql
					.exec<EvidenceSqlRow>(
						"SELECT * FROM evidence_bundles WHERE release_tag = ? ORDER BY created_at DESC",
						releaseTag,
					)
					.toArray()
			: this.ctx.storage.sql
					.exec<EvidenceSqlRow>("SELECT * FROM evidence_bundles ORDER BY created_at DESC")
					.toArray();
		return rows.map((r) => this.mapEvidenceBundleRow(r));
	}

	/**
	 * Human-only method invoked exclusively by `POST /api/v1/projects/:id/releases/:tag/waivers`
	 * (FR-091). Never exposed to MCP.
	 */
	async grantWaiver(input: {
		id?: string;
		releaseTag: string;
		scenarioId: string;
		platform: string;
		reason: string;
		grantedBy: string;
		expiresAt?: string;
	}): Promise<{
		ok: boolean;
		waiver?: {
			id: string;
			scenarioId: string;
			platform: string;
			reason: string;
			grantedBy: string;
			grantedAt: string;
			expiresAt?: string;
		};
		error?: string;
	}> {
		const scenario = this.ctx.storage.sql
			.exec<{ priority: RcPriority; gate: RcGateKind }>(
				"SELECT priority, gate FROM holdout_scenarios WHERE id = ? LIMIT 1",
				input.scenarioId,
			)
			.toArray()[0];
		if (
			scenario &&
			(scenario.priority === "P0" ||
				scenario.gate === "smoke-core" ||
				scenario.gate === "release-blocker")
		) {
			return {
				ok: false,
				error: `Scenario ${input.scenarioId} (${scenario.priority}/${scenario.gate}) cannot be waived`,
			};
		}

		const id = input.id ?? `wvr_${crypto.randomUUID().slice(0, 8)}`;
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO waivers (id, release_tag, scenario_id, platform, reason, granted_by, granted_at, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			input.releaseTag,
			input.scenarioId,
			input.platform,
			input.reason,
			input.grantedBy,
			now,
			input.expiresAt ?? null,
		);
		const existingRc = this.ctx.storage.sql
			.exec<{ tag: string }>("SELECT tag FROM rc_campaigns WHERE tag = ?", input.releaseTag)
			.toArray()[0];
		if (existingRc) {
			await this.evaluateRcCampaign(input.releaseTag);
		}
		return {
			ok: true,
			waiver: {
				id,
				scenarioId: input.scenarioId,
				platform: input.platform,
				reason: input.reason,
				grantedBy: input.grantedBy,
				grantedAt: now,
				expiresAt: input.expiresAt,
			},
		};
	}

	async startRcCampaign(input: {
		projectId: string;
		tag: string;
		commitSha: string;
		expectedSha256: Record<string, string | undefined>;
		changedFiles?: string[];
		prevTag?: string;
		githubIssueNumber?: number;
		githubIssueUrl?: string;
		policyMode?: RcTransferMode;
	}): Promise<RcCampaignRecord> {
		const cleanedSha: Record<string, string> = {};
		for (const [k, v] of Object.entries(input.expectedSha256 ?? {})) {
			if (typeof v === "string" && v.trim()) cleanedSha[k.trim().toLowerCase()] = v.trim();
		}
		const expectedShaJson = JSON.stringify(cleanedSha);
		const changedFilesJson = JSON.stringify(input.changedFiles ?? []);
		const incomingPrevTag = input.prevTag ?? null;
		const incomingPolicyMode = input.policyMode ?? "";
		const incomingIssueNum = input.githubIssueNumber ?? 0;
		const incomingIssueUrl = input.githubIssueUrl ?? "";

		const existing = this.ctx.storage.sql
			.exec<{
				commit_sha: string;
				expected_sha256_json: string;
				changed_files_json: string;
				prev_tag: string | null;
				policy_mode: string;
				github_issue_number: number;
				github_issue_url: string;
			}>(
				"SELECT commit_sha, expected_sha256_json, changed_files_json, prev_tag, policy_mode, github_issue_number, github_issue_url FROM rc_campaigns WHERE tag = ?",
				input.tag,
			)
			.toArray()[0];

		if (existing) {
			const effectivePrevTag = incomingPrevTag ?? existing.prev_tag;
			const effectivePolicyMode = incomingPolicyMode || existing.policy_mode;
			const effectiveIssueNum =
				incomingIssueNum > 0 ? incomingIssueNum : existing.github_issue_number;
			const effectiveIssueUrl = incomingIssueUrl || existing.github_issue_url;
			if (
				existing.commit_sha === input.commitSha &&
				existing.expected_sha256_json === expectedShaJson &&
				existing.changed_files_json === changedFilesJson &&
				existing.prev_tag === effectivePrevTag &&
				existing.policy_mode === effectivePolicyMode &&
				existing.github_issue_number === effectiveIssueNum &&
				existing.github_issue_url === effectiveIssueUrl
			) {
				const cached = this.getRcCampaign(input.tag);
				if (cached) return cached;
			}
		}

		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO rc_campaigns (tag, project_id, commit_sha, verdict, github_issue_number, github_issue_url, expected_sha256_json, changed_files_json, prev_tag, policy_mode, created_at, updated_at)
			 VALUES (?, ?, ?, 'NEEDS_OWNER_DECISION', ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(tag) DO UPDATE SET
			   commit_sha = excluded.commit_sha,
			   expected_sha256_json = excluded.expected_sha256_json,
			   changed_files_json = excluded.changed_files_json,
			   prev_tag = COALESCE(excluded.prev_tag, rc_campaigns.prev_tag),
			   policy_mode = CASE WHEN excluded.policy_mode != '' THEN excluded.policy_mode ELSE rc_campaigns.policy_mode END,
			   github_issue_number = CASE WHEN excluded.github_issue_number > 0 THEN excluded.github_issue_number ELSE rc_campaigns.github_issue_number END,
			   github_issue_url = CASE WHEN excluded.github_issue_url != '' THEN excluded.github_issue_url ELSE rc_campaigns.github_issue_url END,
			   updated_at = excluded.updated_at`,
			input.tag,
			input.projectId,
			input.commitSha,
			incomingIssueNum,
			incomingIssueUrl,
			expectedShaJson,
			changedFilesJson,
			incomingPrevTag,
			incomingPolicyMode,
			now,
			now,
		);
		const evaluated = await this.evaluateRcCampaign(input.tag, {
			isInitialEvaluation: !existing,
		});
		if (!evaluated) throw new Error(`RC campaign ${input.tag} missing after start`);
		return evaluated;
	}

	deleteRcCampaign(tag: string): { deleted: boolean } {
		const existing = this.ctx.storage.sql
			.exec<{ tag: string }>("SELECT tag FROM rc_campaigns WHERE tag = ?", tag)
			.toArray();
		if (existing.length === 0) return { deleted: false };
		this.ctx.storage.sql.exec("DELETE FROM rc_campaigns WHERE tag = ?", tag);
		return { deleted: true };
	}

	async evaluateRcCampaign(
		tag: string,
		options?: { isInitialEvaluation?: boolean },
	): Promise<RcCampaignRecord | null> {
		const campaign = this.ctx.storage.sql
			.exec<{
				tag: string;
				project_id: string;
				commit_sha: string;
				verdict: RcVerdict;
				github_issue_number: number;
				github_issue_url: string;
				expected_sha256_json: string;
				changed_files_json: string;
				prev_tag: string | null;
				policy_mode?: string;
				created_at: string;
			}>("SELECT * FROM rc_campaigns WHERE tag = ?", tag)
			.toArray()[0];
		if (!campaign) return null;
		const previousVerdict = campaign.verdict;

		const scenarios = this.listHoldoutScenarios(true);
		const bundles = this.listEvidenceBundles(tag);
		const expectedSha256 = JSON.parse(campaign.expected_sha256_json) as Record<string, string>;
		const changedFiles = JSON.parse(campaign.changed_files_json) as string[];
		const projectPolicy = this.getRcPolicy();
		const effectiveMode: RcTransferMode =
			campaign.policy_mode === "strict" ||
			campaign.policy_mode === "balanced" ||
			campaign.policy_mode === "surgical"
				? campaign.policy_mode
				: projectPolicy.mode;

		// Resolve dynamic target list (platform-agnostic: desktop, mobile, web, api, cli...)
		const discoveredTargets = new Set<string>(projectPolicy.targets);
		for (const s of scenarios) {
			for (const p of s.platforms) discoveredTargets.add(p);
		}
		for (const k of Object.keys(expectedSha256)) {
			if (expectedSha256[k]) discoveredTargets.add(k);
		}
		const targets =
			discoveredTargets.size > 0 ? Array.from(discoveredTargets) : ["macos", "windows", "linux"];

		const previousResults: Array<{
			scenarioId: string;
			platform: string;
			status: RcCellStatus;
			binarySha256?: string;
			bundleId?: string;
			carriedFromRelease?: string;
			carryOverHops?: number;
		}> = [];
		if (campaign.prev_tag) {
			const prevRow = this.ctx.storage.sql
				.exec<{ matrix_json: string }>(
					"SELECT matrix_json FROM rc_campaigns WHERE tag = ?",
					campaign.prev_tag,
				)
				.toArray()[0];
			if (prevRow) {
				const prevMatrix = JSON.parse(prevRow.matrix_json) as RcScenarioRow[];
				for (const row of prevMatrix) {
					for (const [targetId, cell] of Object.entries(row.cells ?? {})) {
						if (cell) {
							previousResults.push({
								scenarioId: row.id,
								platform: targetId,
								status: cell.status,
								...(cell.binarySha256 && /^[a-f0-9]{64}$/i.test(cell.binarySha256)
									? { binarySha256: cell.binarySha256.toLowerCase() }
									: {}),
								...(cell.evidenceBundleId ? { bundleId: cell.evidenceBundleId } : {}),
								...(cell.carriedOverFrom ? { carriedFromRelease: cell.carriedOverFrom } : {}),
								...(typeof cell.carryOverHops === "number"
									? { carryOverHops: cell.carryOverHops }
									: {}),
							});
						}
					}
				}
			}
		}

		const waivers = this.ctx.storage.sql
			.exec<{
				id: string;
				scenario_id: string;
				platform: string;
				reason: string;
				granted_by: string;
				granted_at: string;
				expires_at: string | null;
			}>("SELECT * FROM waivers WHERE release_tag = ?", tag)
			.toArray();

		const normalizedExpected: Record<string, string> = {};
		for (const [k, v] of Object.entries(expectedSha256)) {
			if (v && /^[a-f0-9]{64}$/i.test(v)) normalizedExpected[k] = v.toLowerCase();
		}

		const evaluated = evaluateRcGate({
			projectId: campaign.project_id,
			releaseTag: campaign.tag,
			previousReleaseTag: campaign.prev_tag ?? undefined,
			catalog: scenarios.map((s) => ({
				id: s.id,
				title: s.title,
				domain: s.domain,
				priority: s.priority,
				gate: s.gate,
				mode: s.mode,
				watchPaths: s.watchPaths,
				platforms: s.platforms,
				holdout: s.holdout,
			})),
			expectedSha256ByPlatform: normalizedExpected,
			currentResults: [...bundles].reverse().map((b) => ({
				scenarioId: b.scenarioId,
				platform: b.platform,
				status: b.passed ? ("PASS" as const) : ("FAIL" as const),
				binarySha256: b.binarySha256.toLowerCase(),
				bundleId: b.id,
				reason: b.criticalReview
					? `Score ${b.criticalReview.satisfactionScore}/100`
					: b.passed
						? "Passed"
						: "Failed",
				executedAt: b.createdAt,
			})),
			previousResults,
			changedFiles,
			policy: {
				mode: effectiveMode,
				maxCarryOverHops: projectPolicy.maxCarryOverHops,
				globalInvalidatePaths: projectPolicy.globalInvalidatePaths,
				targetRoots: projectPolicy.targetRoots,
			},
			waivers: waivers.map((w) => ({
				id: w.id,
				projectId: campaign.project_id,
				releaseTag: tag,
				scenarioId: w.scenario_id,
				platform: w.platform,
				reason: w.reason,
				approvedBy: { kind: "human" as const, id: w.granted_by, via: "web" as const },
				signature: `sig_${w.id}`,
				approvedAt: w.granted_at,
				...(w.expires_at ? { expiresAt: w.expires_at } : {}),
			})),
		});

		const rows: RcScenarioRow[] = ProtocolMatrixCellAdapter(
			scenarios,
			evaluated.matrix,
			waivers,
			bundles,
			targets,
		);

		const counts = {
			p0Passed: evaluated.byPriority.P0.passed,
			p0Total: evaluated.byPriority.P0.total,
			carriedOver: evaluated.summary.carriedOver,
			stale: evaluated.summary.stale,
			waived: evaluated.summary.waived,
			failed: evaluated.summary.failed,
		};

		const globalInvalidatedBy = evaluated.globalInvalidatedBy ?? [];
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`UPDATE rc_campaigns
			 SET verdict = ?, blocking_reasons_json = ?, counts_json = ?, matrix_json = ?, targets_json = ?, global_invalidated_json = ?, updated_at = ?
			 WHERE tag = ?`,
			evaluated.verdict,
			JSON.stringify(evaluated.blockingReasons),
			JSON.stringify(counts),
			JSON.stringify(rows),
			JSON.stringify(targets),
			JSON.stringify(globalInvalidatedBy),
			now,
			tag,
		);

		if (!options?.isInitialEvaluation && previousVerdict !== evaluated.verdict) {
			try {
				const domain = this.env.RUSUBAN_DOMAIN || "localhost";
				await this.dispatchProjectNotification({
					eventType: "rc.gate_changed",
					title: `RC gate changed (${campaign.tag}): ${previousVerdict} -> ${evaluated.verdict}`,
					summary:
						evaluated.blockingReasons.length > 0
							? `Release ${campaign.tag} verdict transitioned from ${previousVerdict} to ${evaluated.verdict}. Blocking: ${evaluated.blockingReasons.slice(0, 3).join("; ")}`
							: `Release ${campaign.tag} verdict transitioned from ${previousVerdict} to ${evaluated.verdict} (P0 ${counts.p0Passed}/${counts.p0Total}).`,
					url: `https://${domain}/?project=${encodeURIComponent(campaign.project_id)}&release=${encodeURIComponent(campaign.tag)}`,
					payload: {
						tag: campaign.tag,
						previousVerdict,
						verdict: evaluated.verdict,
						p0Passed: counts.p0Passed,
						p0Total: counts.p0Total,
						failed: counts.failed,
						stale: counts.stale,
					},
				});
			} catch {
				// Best-effort outbound notification
			}
		}

		return {
			tag: campaign.tag,
			project: campaign.project_id,
			commitSha: campaign.commit_sha,
			verdict: evaluated.verdict,
			blockingReasons: evaluated.blockingReasons,
			githubIssueNumber: campaign.github_issue_number,
			githubIssueUrl: campaign.github_issue_url,
			createdAt: campaign.created_at,
			expectedSha256,
			targets,
			policyMode: effectiveMode,
			changedFilesCount: changedFiles.length,
			...(globalInvalidatedBy.length > 0 ? { globalInvalidatedBy } : {}),
			counts,
			scenarios: rows,
		};
	}

	private mapRcCampaignRow(
		r: {
			tag: string;
			project_id: string;
			commit_sha: string;
			verdict: RcVerdict;
			blocking_reasons_json: string;
			github_issue_number: number;
			github_issue_url: string;
			expected_sha256_json: string;
			changed_files_json?: string;
			policy_mode?: string;
			targets_json?: string;
			global_invalidated_json?: string;
			counts_json: string;
			matrix_json: string;
			created_at: string;
		},
		projectPolicy: ProjectRcPolicy,
	): RcCampaignRecord {
		const policyMode: RcTransferMode =
			r.policy_mode === "strict" || r.policy_mode === "balanced" || r.policy_mode === "surgical"
				? r.policy_mode
				: projectPolicy.mode;
		const storedTargets = JSON.parse(r.targets_json || "[]") as string[];
		const targets =
			storedTargets.length > 0
				? storedTargets
				: projectPolicy.targets.length > 0
					? projectPolicy.targets
					: ["macos", "windows", "linux"];
		const changedFiles = JSON.parse(r.changed_files_json || "[]") as string[];
		const globalInvalidatedBy = JSON.parse(r.global_invalidated_json || "[]") as string[];
		return {
			tag: r.tag,
			project: r.project_id,
			commitSha: r.commit_sha,
			verdict: r.verdict,
			blockingReasons: JSON.parse(r.blocking_reasons_json) as string[],
			githubIssueNumber: r.github_issue_number,
			githubIssueUrl: r.github_issue_url,
			createdAt: r.created_at,
			expectedSha256: JSON.parse(r.expected_sha256_json) as Record<string, string>,
			targets,
			policyMode,
			changedFilesCount: changedFiles.length,
			...(globalInvalidatedBy.length > 0 ? { globalInvalidatedBy } : {}),
			counts: JSON.parse(r.counts_json) as RcCampaignRecord["counts"],
			scenarios: JSON.parse(r.matrix_json) as RcScenarioRow[],
		};
	}

	getRcCampaign(tag: string): RcCampaignRecord | null {
		const r = this.ctx.storage.sql
			.exec<{
				tag: string;
				project_id: string;
				commit_sha: string;
				verdict: RcVerdict;
				blocking_reasons_json: string;
				github_issue_number: number;
				github_issue_url: string;
				expected_sha256_json: string;
				changed_files_json?: string;
				policy_mode?: string;
				targets_json?: string;
				global_invalidated_json?: string;
				counts_json: string;
				matrix_json: string;
				created_at: string;
			}>("SELECT * FROM rc_campaigns WHERE tag = ?", tag)
			.toArray()[0];
		if (!r) return null;
		return this.mapRcCampaignRow(r, this.getRcPolicy());
	}

	listRcCampaigns(): RcCampaignRecord[] {
		const rows = this.ctx.storage.sql
			.exec<{
				tag: string;
				project_id: string;
				commit_sha: string;
				verdict: RcVerdict;
				blocking_reasons_json: string;
				github_issue_number: number;
				github_issue_url: string;
				expected_sha256_json: string;
				changed_files_json?: string;
				policy_mode?: string;
				targets_json?: string;
				global_invalidated_json?: string;
				counts_json: string;
				matrix_json: string;
				created_at: string;
			}>("SELECT * FROM rc_campaigns ORDER BY created_at DESC")
			.toArray();
		if (rows.length === 0) return [];
		const projectPolicy = this.getRcPolicy();
		return rows.map((r) => this.mapRcCampaignRow(r, projectPolicy));
	}

	// ── Open-Source Maintainer Engine (Merge Switch, .rusuban/ Rules, Judgments, PR/Issue Sync) ──

	getMergeSwitch(): { armed: boolean; updatedBy: string; updatedAt: string } {
		const row = this.ctx.storage.sql
			.exec<{ merge_switch_armed: number; updated_by: string; updated_at: string }>(
				"SELECT merge_switch_armed, updated_by, updated_at FROM maintainer_settings WHERE id = 1",
			)
			.toArray()[0];
		return {
			armed: row?.merge_switch_armed === 1,
			updatedBy: row?.updated_by ?? "",
			updatedAt: row?.updated_at ?? "",
		};
	}

	/**
	 * Human-only Merge Switch (FR-091). Never exposed to MCP.
	 */
	setMergeSwitch(
		armed: boolean,
		actor: string,
	): { armed: boolean; updatedBy: string; updatedAt: string } {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO maintainer_settings (id, merge_switch_armed, updated_by, updated_at)
			 VALUES (1, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   merge_switch_armed = excluded.merge_switch_armed,
			   updated_by = excluded.updated_by,
			   updated_at = excluded.updated_at`,
			armed ? 1 : 0,
			actor,
			now,
		);
		return { armed, updatedBy: actor, updatedAt: now };
	}

	private loadAllJudgments(): Record<string, ItemJudgment> {
		const rows = this.ctx.storage.sql
			.exec<{ external_key: string; judgment_json: string }>(
				"SELECT external_key, judgment_json FROM item_judgments",
			)
			.toArray();
		const out: Record<string, ItemJudgment> = {};
		for (const r of rows) {
			try {
				out[r.external_key] = JSON.parse(r.judgment_json) as ItemJudgment;
			} catch {
				// ignore malformed row
			}
		}
		return out;
	}

	getRepoRules(repo?: string): RepoRulesBundle | null {
		return this.loadRepoRules(repo);
	}

	private loadRepoRules(repo?: string): RepoRulesBundle | null {
		const row = repo
			? this.ctx.storage.sql
					.exec<{
						repo: string;
						ref: string;
						tree_sha: string | null;
						observe_only: number;
						files_json: string;
						locks_json: string | null;
						errors_json: string;
						loaded_at: string;
						checked_at: string;
					}>("SELECT * FROM repo_rules WHERE LOWER(repo) = LOWER(?) LIMIT 1", repo)
					.toArray()[0]
			: this.ctx.storage.sql
					.exec<{
						repo: string;
						ref: string;
						tree_sha: string | null;
						observe_only: number;
						files_json: string;
						locks_json: string | null;
						errors_json: string;
						loaded_at: string;
						checked_at: string;
					}>("SELECT * FROM repo_rules ORDER BY checked_at DESC LIMIT 1")
					.toArray()[0];
		if (!row) return null;
		return {
			repo: row.repo,
			ref: row.ref,
			treeSha: row.tree_sha,
			observeOnly: row.observe_only === 1,
			files: JSON.parse(row.files_json) as Array<{ name: string; text: string }>,
			locks: row.locks_json ? (JSON.parse(row.locks_json) as RepoRulesBundle["locks"]) : null,
			errors: JSON.parse(row.errors_json) as string[],
			loadedAt: row.loaded_at,
			checkedAt: row.checked_at,
		};
	}

	private loadRepoSnapshot(
		repo?: string,
	): { snapshot: NormalizedRepoSnapshot; syncedAt: string } | null {
		const row = repo
			? this.ctx.storage.sql
					.exec<{ snapshot_json: string; synced_at: string }>(
						"SELECT snapshot_json, synced_at FROM repo_snapshots WHERE LOWER(repo) = LOWER(?) LIMIT 1",
						repo,
					)
					.toArray()[0]
			: this.ctx.storage.sql
					.exec<{ snapshot_json: string; synced_at: string }>(
						"SELECT snapshot_json, synced_at FROM repo_snapshots ORDER BY synced_at DESC LIMIT 1",
					)
					.toArray()[0];
		if (!row) return null;
		return {
			snapshot: JSON.parse(row.snapshot_json) as NormalizedRepoSnapshot,
			syncedAt: row.synced_at,
		};
	}

	private materializeDecisionCardForJudgment(externalKey: string, judgment: ItemJudgment): void {
		const d = judgment.decision;
		if (!d || d.resolvedAt) return;
		const shortRef = `#${externalKey.split("#")[1] ?? externalKey}`;
		const cardId = d.id?.trim() || `card_ext_${externalKey.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
		const existing = this.getCard(cardId);
		if (existing && existing.status !== "pending") {
			return;
		}
		const kind: DecisionCardRecord["kind"] =
			d.about === "rule" || d.about === "lock"
				? "rule"
				: judgment.kind === "feature"
					? "brief"
					: "spec";
		const doneSummary =
			typeof d.done === "string" ? d.done : d.done.map((step) => step.text).join(" · ");
		const context = [
			d.ctx,
			doneSummary ? `Fait : ${doneSummary}` : "",
			d.why ? `Recommandation : ${d.why}` : "",
		]
			.filter(Boolean)
			.join("\n\n");
		const options: DecisionCardOption[] = d.options.map((o) => ({
			id: o.id,
			label: o.label,
			effect: o.effect,
			recommended: d.rec ? o.id === d.rec : o.recommended,
			...(o.merge ? { merge: true } : {}),
			...(o.message ? { message: o.message } : {}),
		}));
		const previewMeta = [
			`item=${externalKey}`,
			d.head ? `head=${d.head.slice(0, 12)}` : "",
			d.urgency ? `urgency=${d.urgency}` : "",
		]
			.filter(Boolean)
			.join(";");
		const now = d.createdAt || new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO cards (id, feature_ref, kind, title, context, author_agent, status, options_json, preview_meta, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   title = excluded.title,
			   context = excluded.context,
			   options_json = excluded.options_json,
			   preview_meta = excluded.preview_meta`,
			cardId,
			shortRef,
			kind,
			d.q,
			context,
			judgment.judgedBy || "agent:judge",
			JSON.stringify(options),
			previewMeta,
			now,
		);
	}

	private loadPrEvidenceIndex(): Map<string, "ok" | "fail"> {
		const index = new Map<string, "ok" | "fail">();
		const rows = this.ctx.storage.sql
			.exec<{ feature_ref: string; binary_sha256: string; passed: number }>(
				"SELECT feature_ref, binary_sha256, passed FROM evidence_bundles WHERE artifacts_json != '[]'",
			)
			.toArray();
		const record = (key: string, passed: boolean) => {
			if (!key) return;
			const prev = index.get(key);
			if (!passed) {
				index.set(key, "fail");
			} else if (prev !== "fail") {
				index.set(key, "ok");
			}
		};
		for (const row of rows) {
			const passed = row.passed === 1;
			record(row.feature_ref, passed);
			record(row.binary_sha256, passed);
		}
		return index;
	}

	private resolveCloudEvidenceStateForPr(
		pr: NormalizedPr,
		preloadedIndex?: Map<string, "ok" | "fail">,
	): "ok" | "fail" | null {
		const prKey = externalItemKey(pr.repo, pr.n);
		const prRef = `#${pr.n}`;
		if (preloadedIndex) {
			const states = [
				preloadedIndex.get(prRef),
				preloadedIndex.get(prKey),
				pr.head ? preloadedIndex.get(pr.head) : undefined,
			].filter((s): s is "ok" | "fail" => s !== undefined);
			if (states.length === 0) return null;
			return states.includes("fail") ? "fail" : "ok";
		}
		const matching = this.ctx.storage.sql
			.exec<{ passed: number }>(
				"SELECT passed FROM evidence_bundles WHERE artifacts_json != '[]' AND (feature_ref = ? OR feature_ref = ? OR binary_sha256 = ?)",
				prRef,
				prKey,
				pr.head ?? "",
			)
			.toArray();
		if (matching.length === 0) return null;
		if (matching.some((b) => b.passed !== 1)) return "fail";
		return "ok";
	}

	syncRepoState(input: {
		repo: string;
		snapshot: NormalizedRepoSnapshot;
		rules: RepoRulesBundle;
	}): {
		mergeSwitch: { armed: boolean; updatedBy: string; updatedAt: string };
		todoCount: number;
		autoMergeCandidate: {
			number: number;
			headSha: string;
			method: "merge" | "squash" | "rebase";
		} | null;
	} {
		const now = new Date().toISOString();
		const existingRules = this.loadRepoRules(input.rules.repo);
		const nextFilesJson = JSON.stringify(input.rules.files);
		const nextLocksJson = input.rules.locks ? JSON.stringify(input.rules.locks) : null;
		const nextErrorsJson = JSON.stringify(input.rules.errors);
		const rulesUnchanged =
			existingRules !== null &&
			existingRules.ref === input.rules.ref &&
			existingRules.treeSha === input.rules.treeSha &&
			existingRules.observeOnly === input.rules.observeOnly &&
			JSON.stringify(existingRules.files) === nextFilesJson &&
			(existingRules.locks ? JSON.stringify(existingRules.locks) : null) === nextLocksJson &&
			JSON.stringify(existingRules.errors) === nextErrorsJson;

		if (!rulesUnchanged) {
			this.ctx.storage.sql.exec(
				`INSERT INTO repo_rules (repo, ref, tree_sha, observe_only, files_json, locks_json, errors_json, loaded_at, checked_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(repo) DO UPDATE SET
				   ref = excluded.ref,
				   tree_sha = excluded.tree_sha,
				   observe_only = excluded.observe_only,
				   files_json = excluded.files_json,
				   locks_json = excluded.locks_json,
				   errors_json = excluded.errors_json,
				   loaded_at = excluded.loaded_at,
				   checked_at = excluded.checked_at`,
				input.rules.repo,
				input.rules.ref,
				input.rules.treeSha,
				input.rules.observeOnly ? 1 : 0,
				nextFilesJson,
				nextLocksJson,
				nextErrorsJson,
				input.rules.loadedAt,
				input.rules.checkedAt,
			);
		}
		this.ctx.storage.sql.exec(
			`INSERT INTO repo_snapshots (repo, snapshot_json, synced_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT(repo) DO UPDATE SET
			   snapshot_json = excluded.snapshot_json,
			   synced_at = excluded.synced_at`,
			input.repo,
			JSON.stringify(input.snapshot),
			now,
		);

		// Keep Human Decision Inbox clean: prune pending external cards (including imported
		// local Rusuban cards whose IDs start with `${repo}#`) for PRs/issues that are no longer open.
		const openRefs = new Set<string>();
		for (const pr of input.snapshot.prs) {
			openRefs.add(`#${pr.n}`);
		}
		for (const issue of input.snapshot.issues) {
			openRefs.add(`#${issue.n}`);
		}
		const existingPendingExtCards = this.ctx.storage.sql
			.exec<{ id: string; feature_ref: string }>(
				"SELECT id, feature_ref FROM cards WHERE status = 'pending' AND (id LIKE 'card_ext_%' OR id LIKE ?)",
				`${input.repo}#%`,
			)
			.toArray();
		for (const row of existingPendingExtCards) {
			if (!openRefs.has(row.feature_ref)) {
				this.ctx.storage.sql.exec("DELETE FROM cards WHERE id = ?", row.id);
			}
		}

		const state = this.getMaintainerState();
		const mergeMethod = input.rules.locks?.mergeMethod ?? "rebase";
		const candidate = state.reconciledIntents.find(
			(item) =>
				item.origin.kind === "pr" &&
				item.mergeEligible &&
				item.origin.number &&
				item.origin.headSha,
		);
		return {
			mergeSwitch: state.mergeSwitch,
			todoCount: state.todo.length,
			autoMergeCandidate:
				candidate?.origin.number && candidate.origin.headSha
					? {
							number: candidate.origin.number,
							headSha: candidate.origin.headSha,
							method: mergeMethod,
						}
					: null,
		};
	}

	recordItemJudgment(input: { externalKey: string; judgment: ItemJudgment; judgedBy: string }): {
		externalKey: string;
		judgment: ItemJudgment;
	} {
		const now = new Date().toISOString();
		const stored: ItemJudgment = {
			...input.judgment,
			judgedAt: input.judgment.judgedAt ?? now,
			judgedBy: input.judgment.judgedBy ?? input.judgedBy,
		};
		this.ctx.storage.sql.exec(
			`INSERT INTO item_judgments (external_key, judgment_json, judged_at, judged_by)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(external_key) DO UPDATE SET
			   judgment_json = excluded.judgment_json,
			   judged_at = excluded.judged_at,
			   judged_by = excluded.judged_by`,
			input.externalKey,
			JSON.stringify(stored),
			stored.judgedAt ?? now,
			stored.judgedBy ?? input.judgedBy,
		);
		this.materializeDecisionCardForJudgment(input.externalKey, stored);
		return { externalKey: input.externalKey, judgment: stored };
	}

	importLocalJudgments(input: { items: Record<string, ItemJudgment>; importedBy: string }): {
		importedItems: number;
		openedCards: number;
	} {
		let importedItems = 0;
		let openedCards = 0;
		const now = new Date().toISOString();
		for (const [externalKey, judgment] of Object.entries(input.items ?? {})) {
			if (!judgment || typeof judgment !== "object" || !judgment.label || !judgment.kind) {
				continue;
			}
			this.ctx.storage.sql.exec(
				`INSERT INTO item_judgments (external_key, judgment_json, judged_at, judged_by)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(external_key) DO UPDATE SET
				   judgment_json = excluded.judgment_json,
				   judged_at = excluded.judged_at,
				   judged_by = excluded.judged_by`,
				externalKey,
				JSON.stringify(judgment),
				judgment.judgedAt ?? now,
				judgment.judgedBy ?? input.importedBy,
			);
			importedItems += 1;
			if (judgment.decision && !judgment.decision.resolvedAt) {
				this.materializeDecisionCardForJudgment(externalKey, judgment);
				openedCards += 1;
			}
		}
		return { importedItems, openedCards };
	}

	getPrForMerge(prNumber: number): {
		pr: NormalizedPr;
		judgment: ItemJudgment | null;
		rules: RepoRulesBundle | null;
		gates: MaintainerGateResult[];
		mergeEligible: boolean;
		humanMergeEligible: boolean;
		blockingHumanGates: MaintainerGateResult[];
		mergeMethod: "merge" | "squash" | "rebase";
	} | null {
		const snap = this.loadRepoSnapshot();
		if (!snap) return null;
		const pr = snap.snapshot.prs.find((p) => p.n === prNumber);
		if (!pr) return null;
		const rules = this.loadRepoRules(pr.repo);
		const judgments = this.loadAllJudgments();
		const key = externalItemKey(pr.repo, pr.n);
		const judgment = judgments[key] ?? null;
		const mergeSwitch = this.getMergeSwitch();
		const cloudEvidenceState = this.resolveCloudEvidenceStateForPr(pr);
		const gates = evaluatePrGates(pr, judgment, {
			rules,
			armed: mergeSwitch.armed,
			cloudEvidenceState,
		});
		const humanCheck = isHumanMergeOrderEligible(gates);
		return {
			pr,
			judgment,
			rules,
			gates,
			mergeEligible: isPrMergeEligible(gates),
			humanMergeEligible: humanCheck.eligible,
			blockingHumanGates: humanCheck.blocking,
			mergeMethod: rules?.locks?.mergeMethod ?? "rebase",
		};
	}

	getMaintainerState(): {
		workflowMode: WorkflowMode;
		mergeSwitch: { armed: boolean; updatedBy: string; updatedAt: string };
		rules: RepoRulesBundle | null;
		syncedAt: string | null;
		stats: {
			openPrs: number;
			openIssues: number;
			merged7d: number;
			judgmentsStored: number;
			todoCount: number;
		};
		todo: TriageQueueEntry[];
		reconciledIntents: TriagedIntent[];
		mergedRecently: Array<{
			ref: string;
			title: string;
			url: string;
			author: string | null;
			mergedAt: string;
			repo: string;
			number: number;
		}>;
	} {
		const meta = this.getProjectMeta();
		const workflowMode: WorkflowMode = meta?.workflowMode ?? "release-train";
		const mergeSwitch = this.getMergeSwitch();
		const rules = this.loadRepoRules(meta?.repo);
		const snapEntry = this.loadRepoSnapshot(meta?.repo);
		const judgments = this.loadAllJudgments();

		if (!snapEntry) {
			return {
				workflowMode,
				mergeSwitch,
				rules,
				syncedAt: null,
				stats: {
					openPrs: 0,
					openIssues: 0,
					merged7d: 0,
					judgmentsStored: Object.keys(judgments).length,
					todoCount: 0,
				},
				todo: [],
				reconciledIntents: [],
				mergedRecently: [],
			};
		}

		const { snapshot, syncedAt } = snapEntry;
		const prEvidenceIndex = this.loadPrEvidenceIndex();
		const triaged = triageExternalSnapshot({
			snapshot,
			judgments,
			rules,
			armed: mergeSwitch.armed,
			policy: { workflowMode },
			resolveCloudEvidence: (pr) => this.resolveCloudEvidenceStateForPr(pr, prEvidenceIndex),
		});

		const mergedRecently = snapshot.merged.slice(0, 20).map((m) => ({
			ref: `#${m.n}`,
			title: m.title,
			url: m.url,
			author: m.author,
			mergedAt: m.mergedAt,
			repo: m.repo,
			number: m.n,
		}));

		return {
			workflowMode,
			mergeSwitch,
			rules,
			syncedAt,
			stats: {
				openPrs: snapshot.prs.length,
				openIssues: snapshot.issues.length,
				merged7d: snapshot.merged.length,
				judgmentsStored: Object.keys(judgments).length,
				todoCount: triaged.todo.length,
			},
			todo: triaged.todo,
			reconciledIntents: triaged.intents,
			mergedRecently,
		};
	}

	// ── Outbound Notifications (Discord / ntfy / Slack / Signed Webhook) ─────────────────────

	private resolveProjectId(): string {
		const meta = this.getProjectMeta();
		if (meta?.id) return meta.id;
		const idName = (this.ctx.id as { name?: string }).name;
		return idName || "default";
	}

	private mapNotificationChannelRow(row: {
		id: string;
		name: string;
		kind: NotificationChannelKind;
		url: string;
		secret_header: string | null;
		events_json: string;
		enabled: number;
		created_at: string;
		updated_at: string;
	}): NotificationChannelRecord {
		let events: NotificationEventType[] = [];
		try {
			const parsed = JSON.parse(row.events_json) as NotificationEventType[];
			if (Array.isArray(parsed)) events = parsed;
		} catch {
			events = [];
		}
		return {
			id: row.id,
			projectId: this.resolveProjectId(),
			name: row.name,
			kind: row.kind,
			url: row.url,
			secretHeader: row.secret_header ?? undefined,
			events,
			enabled: row.enabled === 1,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	private getNotificationChannelRaw(channelId: string): NotificationChannelRecord | null {
		const row = this.ctx.storage.sql
			.exec<{
				id: string;
				name: string;
				kind: NotificationChannelKind;
				url: string;
				secret_header: string | null;
				events_json: string;
				enabled: number;
				created_at: string;
				updated_at: string;
			}>("SELECT * FROM notification_channels WHERE id = ? LIMIT 1", channelId)
			.toArray()[0];
		return row ? this.mapNotificationChannelRow(row) : null;
	}

	listNotificationChannels(): PublicNotificationChannel[] {
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				name: string;
				kind: NotificationChannelKind;
				url: string;
				secret_header: string | null;
				events_json: string;
				enabled: number;
				created_at: string;
				updated_at: string;
			}>("SELECT * FROM notification_channels ORDER BY created_at DESC")
			.toArray();
		return rows.map((row) => toPublicNotificationChannel(this.mapNotificationChannelRow(row)));
	}

	createNotificationChannel(input: CreateNotificationChannelInput): PublicNotificationChannel {
		const parsed = CreateNotificationChannelSchema.safeParse(input);
		if (!parsed.success) {
			throw new Error(`Invalid notification channel: ${parsed.error.message}`);
		}
		const urlCheck = validateNotificationWebhookUrl(parsed.data.url);
		if (!urlCheck.ok) {
			throw new Error(urlCheck.error);
		}
		const uniqueEvents = Array.from(new Set(parsed.data.events));
		const id = `ntf_${crypto.randomUUID().slice(0, 10)}`;
		const now = new Date().toISOString();

		this.ctx.storage.sql.exec(
			`INSERT INTO notification_channels (id, name, kind, url, secret_header, events_json, enabled, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			parsed.data.name,
			parsed.data.kind,
			urlCheck.normalizedUrl,
			parsed.data.secretHeader ?? null,
			JSON.stringify(uniqueEvents),
			parsed.data.enabled ? 1 : 0,
			now,
			now,
		);
		const created = this.getNotificationChannelRaw(id);
		if (!created) {
			throw new Error(`Notification channel ${id} missing after insert`);
		}
		return toPublicNotificationChannel(created);
	}

	updateNotificationChannel(
		channelId: string,
		patch: UpdateNotificationChannelInput,
	): PublicNotificationChannel | null {
		const existing = this.getNotificationChannelRaw(channelId);
		if (!existing) return null;

		const parsed = UpdateNotificationChannelSchema.safeParse(patch);
		if (!parsed.success) {
			throw new Error(`Invalid notification channel update: ${parsed.error.message}`);
		}

		let nextUrl = existing.url;
		if (parsed.data.url !== undefined) {
			const urlCheck = validateNotificationWebhookUrl(parsed.data.url);
			if (!urlCheck.ok) {
				throw new Error(urlCheck.error);
			}
			nextUrl = urlCheck.normalizedUrl;
		}

		let nextSecret: string | null = existing.secretHeader ?? null;
		if (parsed.data.secretHeader === null || parsed.data.secretHeader === "") {
			nextSecret = null;
		} else if (parsed.data.secretHeader !== undefined) {
			nextSecret = parsed.data.secretHeader;
		}

		const nextName = parsed.data.name ?? existing.name;
		const nextKind = parsed.data.kind ?? existing.kind;
		const nextEvents = parsed.data.events
			? Array.from(new Set(parsed.data.events))
			: existing.events;
		const nextEnabled = parsed.data.enabled ?? existing.enabled;
		const now = new Date().toISOString();

		this.ctx.storage.sql.exec(
			`UPDATE notification_channels
			 SET name = ?, kind = ?, url = ?, secret_header = ?, events_json = ?, enabled = ?, updated_at = ?
			 WHERE id = ?`,
			nextName,
			nextKind,
			nextUrl,
			nextSecret,
			JSON.stringify(nextEvents),
			nextEnabled ? 1 : 0,
			now,
			channelId,
		);

		const updated = this.getNotificationChannelRaw(channelId);
		return updated ? toPublicNotificationChannel(updated) : null;
	}

	deleteNotificationChannel(channelId: string): { deleted: boolean } {
		const existing = this.ctx.storage.sql
			.exec<{ id: string }>("SELECT id FROM notification_channels WHERE id = ? LIMIT 1", channelId)
			.toArray();
		if (existing.length === 0) return { deleted: false };
		this.ctx.storage.sql.exec("DELETE FROM notification_channels WHERE id = ?", channelId);
		return { deleted: true };
	}

	listNotificationDeliveries(
		limit = MAX_NOTIFICATION_DELIVERIES_PER_PROJECT,
	): NotificationDeliveryRecord[] {
		const clampedLimit = Math.max(
			1,
			Math.min(MAX_NOTIFICATION_DELIVERIES_PER_PROJECT, Math.floor(limit || 50)),
		);
		const projectId = this.resolveProjectId();
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				channel_id: string;
				channel_name: string;
				channel_kind: NotificationChannelKind;
				event_type: NotificationEventType;
				title: string;
				status: "sent" | "failed";
				http_status: number | null;
				error: string | null;
				delivered_at: string;
			}>(
				"SELECT * FROM notification_deliveries ORDER BY delivered_at DESC, rowid DESC LIMIT ?",
				clampedLimit,
			)
			.toArray();
		return rows.map((r) => ({
			id: r.id,
			projectId,
			channelId: r.channel_id,
			channelName: r.channel_name,
			kind: r.channel_kind,
			eventType: r.event_type,
			title: r.title,
			status: r.status,
			...(r.http_status !== null ? { httpStatus: r.http_status } : {}),
			...(r.error ? { error: r.error } : {}),
			createdAt: r.delivered_at,
		}));
	}

	private recordNotificationDeliveries(deliveries: NotificationDeliveryRecord[]): void {
		if (deliveries.length === 0) return;
		for (const d of deliveries) {
			this.ctx.storage.sql.exec(
				`INSERT INTO notification_deliveries (id, channel_id, channel_name, channel_kind, event_type, title, status, http_status, error, delivered_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				d.id,
				d.channelId,
				d.channelName,
				d.kind,
				d.eventType,
				d.title,
				d.status,
				d.httpStatus ?? null,
				d.error ?? null,
				d.createdAt,
			);
		}
		this.ctx.storage.sql.exec(
			`DELETE FROM notification_deliveries
			 WHERE id NOT IN (
			   SELECT id FROM notification_deliveries
			   ORDER BY delivered_at DESC, rowid DESC
			   LIMIT ?
			 )`,
			MAX_NOTIFICATION_DELIVERIES_PER_PROJECT,
		);
	}

	async testNotificationChannel(channelId: string): Promise<{
		ok: boolean;
		delivery?: NotificationDeliveryRecord;
		error?: string;
	}> {
		const channel = this.getNotificationChannelRaw(channelId);
		if (!channel) {
			return { ok: false, error: `Notification channel ${channelId} not found` };
		}
		const projectId = this.resolveProjectId();
		const domain = this.env.RUSUBAN_DOMAIN || "localhost";
		const now = new Date().toISOString();
		const eventType: NotificationEventType = channel.events[0] ?? "run.completed";
		const event: NotificationEvent = {
			id: `evnt_${crypto.randomUUID().slice(0, 12)}`,
			eventType,
			projectId,
			title: `Rusuban Cloud test notification (${channel.name})`,
			summary: `Test ping from Rusuban Cloud for project "${projectId}" on channel "${channel.name}" (${channel.kind}).`,
			url: `https://${domain}/?project=${encodeURIComponent(projectId)}`,
			payload: { test: true, channelId: channel.id, channelKind: channel.kind },
			timestamp: now,
		};

		const result = await dispatchNotificationToChannel(channel, event);
		const delivery: NotificationDeliveryRecord = {
			id: `dlv_${crypto.randomUUID().slice(0, 12)}`,
			projectId,
			channelId: channel.id,
			channelName: channel.name,
			kind: channel.kind,
			eventType,
			title: event.title,
			status: result.ok ? "sent" : "failed",
			...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
			...(result.error ? { error: result.error } : {}),
			createdAt: new Date().toISOString(),
		};
		this.recordNotificationDeliveries([delivery]);
		return {
			ok: result.ok,
			delivery,
			...(result.error ? { error: result.error } : {}),
		};
	}

	async dispatchProjectNotification(input: {
		eventType: NotificationEventType;
		title: string;
		summary: string;
		url?: string;
		payload?: Record<string, unknown>;
	}): Promise<{
		attempted: number;
		sent: number;
		failed: number;
		deliveries: NotificationDeliveryRecord[];
	}> {
		const enabledRows = this.ctx.storage.sql
			.exec<{
				id: string;
				name: string;
				kind: NotificationChannelKind;
				url: string;
				secret_header: string | null;
				events_json: string;
				enabled: number;
				created_at: string;
				updated_at: string;
			}>("SELECT * FROM notification_channels WHERE enabled = 1")
			.toArray();

		const matching = enabledRows
			.map((row) => this.mapNotificationChannelRow(row))
			.filter((ch) => ch.events.includes(input.eventType));

		if (matching.length === 0) {
			return { attempted: 0, sent: 0, failed: 0, deliveries: [] };
		}

		const projectId = this.resolveProjectId();
		const domain = this.env.RUSUBAN_DOMAIN || "localhost";
		const event: NotificationEvent = {
			id: `evnt_${crypto.randomUUID().slice(0, 12)}`,
			eventType: input.eventType,
			projectId,
			title: input.title,
			summary: input.summary,
			url: input.url ?? `https://${domain}/?project=${encodeURIComponent(projectId)}`,
			payload: input.payload ?? {},
			timestamp: new Date().toISOString(),
		};

		const settled = await Promise.allSettled(
			matching.map((channel) => dispatchNotificationToChannel(channel, event)),
		);

		const deliveries: NotificationDeliveryRecord[] = [];
		let sent = 0;
		let failed = 0;

		for (let i = 0; i < matching.length; i++) {
			const channel = matching[i];
			const outcome = settled[i];
			if (!channel || !outcome) continue;

			const res =
				outcome.status === "fulfilled"
					? outcome.value
					: {
							ok: false,
							error:
								outcome.reason instanceof Error
									? outcome.reason.message
									: "Notification dispatch rejected",
						};
			if (res.ok) {
				sent += 1;
			} else {
				failed += 1;
			}
			deliveries.push({
				id: `dlv_${crypto.randomUUID().slice(0, 12)}`,
				projectId,
				channelId: channel.id,
				channelName: channel.name,
				kind: channel.kind,
				eventType: input.eventType,
				title: input.title,
				status: res.ok ? "sent" : "failed",
				...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
				...(res.error ? { error: res.error } : {}),
				createdAt: new Date().toISOString(),
			});
		}

		this.recordNotificationDeliveries(deliveries);
		return {
			attempted: matching.length,
			sent,
			failed,
			deliveries,
		};
	}

	// ── Project Runs Index (live RunDO lifecycle mirror for DashboardOverview.runs) ──────────

	upsertRunSummary(run: {
		id: string;
		featureRef: string;
		runnerId?: string;
		engine: "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";
		title: string;
		status: "queued" | "running" | "PASS" | "WARN" | "FAIL" | "STALLED" | "cancelled";
		satisfactionScore?: number;
		durationSec: number;
		summary?: RpcJsonObject;
		startedAt: string;
		finishedAt?: string;
	}): void {
		this.ctx.storage.sql.exec(
			`INSERT INTO project_runs (
				id, feature_ref, runner_id, engine, title, status, satisfaction_score,
				duration_sec, summary_json, started_at, finished_at
			)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   runner_id = COALESCE(excluded.runner_id, project_runs.runner_id),
			   title = excluded.title,
			   status = excluded.status,
			   satisfaction_score = COALESCE(excluded.satisfaction_score, project_runs.satisfaction_score),
			   duration_sec = excluded.duration_sec,
			   summary_json = excluded.summary_json,
			   finished_at = excluded.finished_at`,
			run.id,
			run.featureRef,
			run.runnerId ?? null,
			run.engine,
			run.title,
			run.status,
			run.satisfactionScore ?? null,
			run.durationSec,
			JSON.stringify(run.summary ?? {}),
			run.startedAt,
			run.finishedAt ?? null,
		);
		this.ctx.storage.sql.exec(
			`DELETE FROM project_runs
			 WHERE id NOT IN (
			   SELECT id FROM project_runs
			   ORDER BY started_at DESC, rowid DESC
			   LIMIT 50
			 )`,
		);
	}

	listRuns(limit = 50): Array<{
		id: string;
		projectId: string;
		featureRef: string;
		runnerId?: string;
		engine: "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";
		title: string;
		status: "queued" | "running" | "PASS" | "WARN" | "FAIL" | "STALLED" | "cancelled";
		satisfactionScore?: number;
		durationSec: number;
		summary: RpcJsonObject;
		startedAt: string;
		finishedAt?: string;
	}> {
		const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit || 50)));
		const projectId = this.resolveProjectId();
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				feature_ref: string;
				runner_id: string | null;
				engine: "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";
				title: string;
				status: "queued" | "running" | "PASS" | "WARN" | "FAIL" | "STALLED" | "cancelled";
				satisfaction_score: number | null;
				duration_sec: number;
				summary_json: string;
				started_at: string;
				finished_at: string | null;
			}>("SELECT * FROM project_runs ORDER BY started_at DESC, rowid DESC LIMIT ?", clampedLimit)
			.toArray();
		return rows.map((r) => {
			let summary: RpcJsonObject = {};
			try {
				const parsed = JSON.parse(r.summary_json) as RpcJsonObject;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					summary = parsed;
				}
			} catch {
				summary = {};
			}
			return {
				id: r.id,
				projectId,
				featureRef: r.feature_ref,
				...(r.runner_id ? { runnerId: r.runner_id } : {}),
				engine: r.engine,
				title: r.title,
				status: r.status,
				...(r.satisfaction_score !== null ? { satisfactionScore: r.satisfaction_score } : {}),
				durationSec: r.duration_sec,
				summary,
				startedAt: r.started_at,
				...(r.finished_at ? { finishedAt: r.finished_at } : {}),
			};
		});
	}
}
