import { z } from "zod";

export const IntentProviderSchema = z.enum(["github", "gitlab", "jira", "linear", "manual"]);
export type IntentProvider = z.infer<typeof IntentProviderSchema>;

export const ScmProviderSchema = z.enum(["github", "gitlab", "forgejo"]);
export type ScmProvider = z.infer<typeof ScmProviderSchema>;

export const PluginCapabilitySchema = z.enum(["intent-source", "scm-ci"]);
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

export const IntentOriginKindSchema = z.enum(["issue", "pr", "ticket", "manual"]);
export type IntentOriginKind = z.infer<typeof IntentOriginKindSchema>;

export const IntentOriginSchema = z.object({
	provider: IntentProviderSchema,
	kind: IntentOriginKindSchema,
	externalKey: z.string().min(1),
	repo: z.string().optional(),
	number: z.number().int().positive().optional(),
	url: z.string().optional(),
	author: z.string().nullable().optional(),
	isExternalContributor: z.boolean().optional(),
	headSha: z.string().optional(),
	headRef: z.string().optional(),
	headRepo: z.string().nullable().optional(),
	baseRef: z.string().optional(),
	linkedExternalKeys: z.array(z.string()).default([]),
});
export type IntentOrigin = z.infer<typeof IntentOriginSchema>;

export const CheckStateSchema = z.enum(["success", "skipped", "pending", "waiting", "failure"]);
export type CheckState = z.infer<typeof CheckStateSchema>;

export const NormalizedCheckSchema = z.object({
	name: z.string(),
	workflow: z.string().nullable(),
	state: CheckStateSchema,
});
export type NormalizedCheck = z.infer<typeof NormalizedCheckSchema>;

export const NormalizedCiSummarySchema = z.object({
	state: z.enum(["none", "success", "pending", "failure", "action_required"]),
	runId: z.number().int().nullable(),
	runIds: z.array(z.number().int()),
	waiting: z.array(z.string()),
});
export type NormalizedCiSummary = z.infer<typeof NormalizedCiSummarySchema>;

export const NormalizedPrFileSchema = z.object({
	path: z.string(),
	additions: z.number().int().nonnegative(),
	deletions: z.number().int().nonnegative(),
	change: z.string(),
});
export type NormalizedPrFile = z.infer<typeof NormalizedPrFileSchema>;

export const NormalizedPrSchema = z.object({
	provider: IntentProviderSchema.default("github"),
	repo: z.string().min(1),
	n: z.number().int().positive(),
	title: z.string(),
	body: z.string().default(""),
	url: z.string(),
	author: z.string().nullable(),
	draft: z.boolean(),
	head: z.string(),
	headRef: z.string(),
	headRepo: z.string().nullable(),
	base: z.string(),
	additions: z.number().int().nonnegative(),
	deletions: z.number().int().nonnegative(),
	files: z.array(NormalizedPrFileSchema),
	filesTruncated: z.boolean().default(false),
	refs: z.array(z.number().int()).default([]),
	closes: z.array(z.number().int()).default([]),
	mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).default("UNKNOWN"),
	canBeRebased: z.boolean().nullable().optional(),
	ci: NormalizedCiSummarySchema,
	checks: z.array(NormalizedCheckSchema),
	reviews: z.record(z.string(), z.string()),
	threadsOpen: z.number().int().nonnegative(),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export type NormalizedPr = z.infer<typeof NormalizedPrSchema>;

export const NormalizedIssueSchema = z.object({
	provider: IntentProviderSchema.default("github"),
	repo: z.string().min(1),
	n: z.number().int().positive(),
	title: z.string(),
	body: z.string().default(""),
	url: z.string(),
	author: z.string().nullable(),
	labels: z.array(z.string()).default([]),
	comments: z.number().int().nonnegative().default(0),
	createdAt: z.string(),
	updatedAt: z.string(),
});
export type NormalizedIssue = z.infer<typeof NormalizedIssueSchema>;

export const NormalizedMergedPrSchema = z.object({
	repo: z.string(),
	n: z.number().int().positive(),
	title: z.string(),
	url: z.string(),
	author: z.string().nullable(),
	mergedBy: z.string().nullable(),
	mergedAt: z.string(),
});
export type NormalizedMergedPr = z.infer<typeof NormalizedMergedPrSchema>;

export const NormalizedDirectPushSchema = z.object({
	oid: z.string(),
	url: z.string(),
	at: z.string(),
	headline: z.string(),
	author: z.string().nullable(),
});
export type NormalizedDirectPush = z.infer<typeof NormalizedDirectPushSchema>;

export const NormalizedRepoSnapshotSchema = z.object({
	provider: IntentProviderSchema.default("github"),
	repo: z.string().min(1),
	defaultBranch: z.string().nullable(),
	prs: z.array(NormalizedPrSchema),
	issues: z.array(NormalizedIssueSchema),
	merged: z.array(NormalizedMergedPrSchema),
	pushes: z.array(NormalizedDirectPushSchema),
	checkedAt: z.string(),
});
export type NormalizedRepoSnapshot = z.infer<typeof NormalizedRepoSnapshotSchema>;

export const RepoEvidenceZoneSchema = z.object({
	paths: z.array(z.string().min(1)).min(1),
	what: z.string().min(1),
});
export type RepoEvidenceZone = z.infer<typeof RepoEvidenceZoneSchema>;

export const RepoLocksConfigSchema = z.object({
	mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
	lockedPaths: z.array(z.string().min(1)).optional(),
	sizeExempt: z.array(z.string().min(1)).optional(),
	requiredChecks: z.array(z.string().min(1)).optional(),
	ignoredChecks: z.array(z.string().min(1)).optional(),
	requiredReviewers: z.array(z.string().min(1)).optional(),
	maxLines: z.number().int().positive().optional(),
	maxFiles: z.number().int().positive().optional(),
	evidence: z.array(RepoEvidenceZoneSchema).optional(),
});
export type RepoLocksConfig = z.infer<typeof RepoLocksConfigSchema>;

export const RepoRulesBundleSchema = z.object({
	repo: z.string(),
	ref: z.string(),
	treeSha: z.string().nullable(),
	observeOnly: z.boolean(),
	files: z.array(z.object({ name: z.string(), text: z.string() })),
	locks: RepoLocksConfigSchema.nullable(),
	errors: z.array(z.string()),
	loadedAt: z.string(),
	checkedAt: z.string(),
});
export type RepoRulesBundle = z.infer<typeof RepoRulesBundleSchema>;

export const ItemKindSchema = z.enum([
	"bug",
	"feature",
	"maintenance",
	"docs",
	"translation",
	"question",
	"other",
]);
export type ItemKind = z.infer<typeof ItemKindSchema>;

export const ItemEvidenceStateSchema = z.enum(["todo", "running", "ok", "fail"]);
export type ItemEvidenceState = z.infer<typeof ItemEvidenceStateSchema>;

export const ItemDecisionOptionSchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	effect: z.string().min(1),
	merge: z.boolean().optional(),
	message: z.string().optional(),
	recommended: z.boolean().optional(),
});
export type ItemDecisionOption = z.infer<typeof ItemDecisionOptionSchema>;

export const ItemDecisionSchema = z.object({
	id: z.string().optional(),
	urgency: z.enum(["now", "digest"]).default("digest"),
	done: z.union([
		z.string(),
		z.array(
			z.object({
				text: z.string(),
				href: z.string().nullable().optional(),
				label: z.string().optional(),
			}),
		),
	]),
	q: z.string().min(1),
	ctx: z.string().min(1),
	rec: z.string().optional(),
	why: z.string().optional(),
	about: z.enum(["rule", "lock"]).nullable().optional(),
	product: z.boolean().optional(),
	options: z.array(ItemDecisionOptionSchema).min(1),
	head: z.string().nullable().optional(),
	createdAt: z.string().optional(),
	resolvedAt: z.string().nullable().optional(),
	writtenUnder: z.string().nullable().optional(),
});
export type ItemDecision = z.infer<typeof ItemDecisionSchema>;

export const ItemJudgmentSchema = z.object({
	item: z.string().optional(),
	type: z.enum(["pr", "issue"]).optional(),
	label: z.string().min(1),
	kind: ItemKindSchema,
	owner: z.string().min(1),
	waits: z.string().nullable().optional(),
	next: z.string().min(1),
	block: z.string().nullable().optional(),
	priority: z.enum(["P0", "P1", "P2", "P3"]).nullable().optional(),
	area: z.string().nullable().optional(),
	revisitAt: z.string().nullable().optional(),
	links: z
		.object({
			issues: z.array(z.union([z.string(), z.number()])).default([]),
			before: z.array(z.union([z.string(), z.number()])).default([]),
			duplicateOf: z.union([z.string(), z.number()]).nullable().default(null),
		})
		.optional(),
	pr: z
		.object({
			head: z.string(),
			auto: z.boolean(),
			why: z.string().default(""),
			evidence: z
				.object({
					needed: z.boolean().optional(),
					state: ItemEvidenceStateSchema.default("todo"),
					head: z.string().optional(),
					bundleId: z.string().nullable().optional(),
					href: z.string().nullable().optional(),
					run: z.string().nullable().optional(),
					at: z.string().optional(),
				})
				.nullable()
				.optional(),
		})
		.optional(),
	decision: ItemDecisionSchema.nullable().optional(),
	judgedAt: z.string().optional(),
	judgedBy: z.string().optional(),
});
export type ItemJudgment = z.infer<typeof ItemJudgmentSchema>;

export interface ParsedHostWebhookEvent {
	provider: IntentProvider;
	eventType: string;
	repo: string | null;
	action: string | null;
	itemNumber: number | null;
	itemKind: "pr" | "issue" | "push" | "ci" | "installation" | "other";
	headBranch: string | null;
	headSha: string | null;
	ciConclusion: string | null;
	shouldSyncRepo: boolean;
}

/**
 * Capability 1: Origine des intentions (GitHub Issues/PRs, GitLab Issues/MRs, Jira, Linear...).
 */
export interface IntentSourcePlugin {
	readonly provider: IntentProvider;
	readonly capabilities: readonly PluginCapability[];
	fetchRepoSnapshot(repo: string): Promise<NormalizedRepoSnapshot>;
	parseWebhookEvent(eventType: string, payload: Record<string, unknown>): ParsedHostWebhookEvent;
}

/**
 * Capability 2: Code, CI, verrous, règles par branche par défaut & release workflows.
 */
export interface ScmCiPlugin extends IntentSourcePlugin {
	readRulesFromDefaultBranch(
		repo: string,
		defaultBranch: string,
		cached?: RepoRulesBundle | null,
	): Promise<RepoRulesBundle>;
	approveForkWorkflowRuns(
		repo: string,
		runIds: number[],
	): Promise<{ approved: number[]; errors: string[] }>;
	postComment(repo: string, number: number, body: string): Promise<{ url: string }>;
	mergeChangeRequest(input: {
		repo: string;
		number: number;
		method: "merge" | "squash" | "rebase";
		headSha: string;
		commitTitle?: string;
	}): Promise<{ merged: boolean; sha?: string; message?: string }>;
	dispatchReleaseWorkflow(input: {
		repo: string;
		workflowFile: string;
		ref: string;
		inputs?: Record<string, string>;
	}): Promise<{ dispatched: boolean; status: number; error?: string }>;
}
