import type {
	CheckState,
	NormalizedCheck,
	NormalizedCiSummary,
	NormalizedDirectPush,
	NormalizedIssue,
	NormalizedMergedPr,
	NormalizedPr,
	NormalizedRepoSnapshot,
	ParsedHostWebhookEvent,
	RepoRulesBundle,
	ScmCiPlugin,
} from "@rusuban/protocol";
import { validateLocksConfig } from "@rusuban/triage";
import { type GitHubAuthConfig, GitHubAuthManager } from "./jwt.js";

const PRS_QUERY = `query($owner:String!,$name:String!,$cursor:String){
 repository(owner:$owner,name:$name){
  defaultBranchRef{name}
  pullRequests(states:OPEN,first:30,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){
   pageInfo{hasNextPage endCursor}
   nodes{
    number title url body isDraft createdAt updatedAt additions deletions changedFiles
    author{login} headRefOid headRefName headRepository{nameWithOwner} baseRefName mergeable canBeRebased
    files(first:100){nodes{path additions deletions changeType}}
    reviewThreads(first:100){totalCount nodes{isResolved}}
    reviews(last:50){nodes{author{login} state commit{oid}}}
    closingIssuesReferences(first:10){nodes{number repository{nameWithOwner}}}
    commits(last:1){nodes{commit{
     statusCheckRollup{contexts(first:100){nodes{__typename
      ...on StatusContext{context state}
      ...on CheckRun{name status conclusion checkSuite{workflowRun{workflow{name}}}}}}}
     checkSuites(first:50){nodes{status conclusion workflowRun{databaseId workflow{name}}}}
    }}}
   }}}}`;

const ISSUES_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){
 issues(states:OPEN,first:100,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){
  pageInfo{hasNextPage endCursor}
  nodes{number title body url createdAt updatedAt author{login} labels(first:10){nodes{name}} comments{totalCount}}
 }}}`;

const MERGED_QUERY = `query($q:String!){search(query:$q,type:ISSUE,first:60){nodes{...on PullRequest{
 number title url mergedAt author{login} mergedBy{login}}}}}`;

const PUSHES_QUERY = `query($owner:String!,$name:String!,$since:GitTimestamp){repository(owner:$owner,name:$name){
 defaultBranchRef{target{...on Commit{history(first:30,since:$since){nodes{
  oid url committedDate messageHeadline author{name user{login}}
  associatedPullRequests(first:5){nodes{number merged}}}}}}}}}`;

const STATUS_MAP: Record<string, CheckState> = {
	SUCCESS: "success",
	PENDING: "pending",
	EXPECTED: "pending",
	FAILURE: "failure",
	ERROR: "failure",
};

const CONCLUSION_MAP: Record<string, CheckState> = {
	SUCCESS: "success",
	NEUTRAL: "skipped",
	SKIPPED: "skipped",
	ACTION_REQUIRED: "waiting",
};

function decodeBase64Utf8(b64: string): string {
	const cleaned = b64.replace(/\s+/g, "");
	const binary = atob(cleaned);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return new TextDecoder().decode(bytes);
}

export function extractBodyIssueRefs(body: string): number[] {
	const text = (body ?? "").replace(/<!--[\s\S]*?-->/g, "");
	const re =
		/\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?|refs?|part of|related(?: to)?|addresses)\b[\s:]*#(\d+)/gi;
	return [...new Set([...text.matchAll(re)].map((m) => Number(m[1])))];
}

function normalizeCheckState(node: {
	__typename?: string;
	context?: string;
	state?: string;
	name?: string;
	status?: string;
	conclusion?: string;
	checkSuite?: { workflowRun?: { workflow?: { name?: string } } };
}): NormalizedCheck {
	if (node.__typename === "StatusContext") {
		return {
			name: node.context ?? "status",
			workflow: null,
			state: STATUS_MAP[node.state ?? ""] ?? "pending",
		};
	}
	const state: CheckState =
		node.status === "COMPLETED"
			? (CONCLUSION_MAP[node.conclusion ?? ""] ?? "failure")
			: node.status === "WAITING"
				? "waiting"
				: "pending";
	return {
		name: node.name ?? "check",
		workflow: node.checkSuite?.workflowRun?.workflow?.name ?? null,
		state,
	};
}

function summarizeCi(
	checks: NormalizedCheck[],
	suites: Array<{
		status?: string;
		conclusion?: string;
		workflowRun?: { databaseId?: number; workflow?: { name?: string } };
	}>,
): NormalizedCiSummary {
	const waitingSuites = suites.filter(
		(s) =>
			s.workflowRun?.databaseId &&
			(s.status === "ACTION_REQUIRED" || s.conclusion === "ACTION_REQUIRED"),
	);
	const runIds = waitingSuites
		.map((s) => s.workflowRun?.databaseId)
		.filter((id): id is number => typeof id === "number");
	const waiting = [
		...new Set(
			waitingSuites
				.map((s) => s.workflowRun?.workflow?.name)
				.filter((n): n is string => Boolean(n)),
		),
	];
	if (runIds.length > 0) {
		return { state: "action_required", runId: runIds[0] ?? null, runIds, waiting };
	}
	if (checks.length === 0) {
		return { state: "none", runId: null, runIds: [], waiting: [] };
	}
	if (checks.some((c) => c.state === "failure")) {
		return { state: "failure", runId: null, runIds: [], waiting: [] };
	}
	if (checks.some((c) => c.state === "pending" || c.state === "waiting")) {
		return { state: "pending", runId: null, runIds: [], waiting: [] };
	}
	return { state: "success", runId: null, runIds: [], waiting: [] };
}

function normalizeReviews(
	nodes: Array<{ author?: { login?: string }; state?: string; commit?: { oid?: string } }>,
	head: string,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const r of nodes) {
		if (r.author?.login && r.commit?.oid === head && r.state && r.state !== "PENDING") {
			out[r.author.login] = r.state;
		}
	}
	return out;
}

export function normalizeGraphQlPr(repo: string, p: Record<string, unknown>): NormalizedPr {
	const commits = p.commits as {
		nodes?: Array<{
			commit?: {
				statusCheckRollup?: { contexts?: { nodes?: Array<Record<string, unknown>> } };
				checkSuites?: { nodes?: Array<Record<string, unknown>> };
			};
		}>;
	};
	const commit = commits?.nodes?.[0]?.commit;
	const checks = (commit?.statusCheckRollup?.contexts?.nodes ?? []).map((n) =>
		normalizeCheckState(n as Parameters<typeof normalizeCheckState>[0]),
	);
	const ci = summarizeCi(
		checks,
		(commit?.checkSuites?.nodes ?? []) as Parameters<typeof summarizeCi>[1],
	);

	const rawFiles = ((p.files as { nodes?: Array<Record<string, unknown>> })?.nodes ?? []).map(
		(f) => ({
			path: String(f.path ?? ""),
			additions: Number(f.additions ?? 0),
			deletions: Number(f.deletions ?? 0),
			change: String(f.changeType ?? "MODIFIED"),
		}),
	);
	const threads = p.reviewThreads as {
		totalCount?: number;
		nodes?: Array<{ isResolved?: boolean }>;
	};
	const threadNodes = threads?.nodes ?? [];
	const threadsOpen =
		threadNodes.filter((t) => !t.isResolved).length +
		Math.max(0, Number(threads?.totalCount ?? threadNodes.length) - threadNodes.length);

	const closingNodes =
		(
			p.closingIssuesReferences as {
				nodes?: Array<{ number?: number; repository?: { nameWithOwner?: string } }>;
			}
		)?.nodes ?? [];
	const closes = closingNodes
		.filter((i) => i.repository?.nameWithOwner === repo && typeof i.number === "number")
		.map((i) => i.number as number);

	const head = String(p.headRefOid ?? "");
	const body = String(p.body ?? "");
	const mergeableRaw = String(p.mergeable ?? "UNKNOWN");
	const mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" =
		mergeableRaw === "MERGEABLE" || mergeableRaw === "CONFLICTING" ? mergeableRaw : "UNKNOWN";

	return {
		provider: "github",
		repo,
		n: Number(p.number),
		title: String(p.title ?? ""),
		body,
		url: String(p.url ?? ""),
		author: (p.author as { login?: string } | null)?.login ?? null,
		draft: Boolean(p.isDraft),
		head,
		headRef: String(p.headRefName ?? ""),
		headRepo: (p.headRepository as { nameWithOwner?: string } | null)?.nameWithOwner ?? null,
		base: String(p.baseRefName ?? "main"),
		additions: Number(p.additions ?? 0),
		deletions: Number(p.deletions ?? 0),
		files: rawFiles,
		filesTruncated: Number(p.changedFiles ?? rawFiles.length) > rawFiles.length,
		refs: extractBodyIssueRefs(body),
		closes,
		mergeable,
		canBeRebased: typeof p.canBeRebased === "boolean" ? p.canBeRebased : null,
		ci,
		checks,
		reviews: normalizeReviews(
			((p.reviews as { nodes?: Array<Record<string, unknown>> })?.nodes ?? []) as Parameters<
				typeof normalizeReviews
			>[0],
			head,
		),
		threadsOpen,
		createdAt: String(p.createdAt ?? ""),
		updatedAt: String(p.updatedAt ?? ""),
	};
}

export function normalizeGraphQlIssue(repo: string, i: Record<string, unknown>): NormalizedIssue {
	return {
		provider: "github",
		repo,
		n: Number(i.number),
		title: String(i.title ?? ""),
		body: String(i.body ?? ""),
		url: String(i.url ?? ""),
		author: (i.author as { login?: string } | null)?.login ?? null,
		labels: ((i.labels as { nodes?: Array<{ name?: string }> })?.nodes ?? [])
			.map((l) => l.name ?? "")
			.filter(Boolean),
		comments: Number((i.comments as { totalCount?: number })?.totalCount ?? 0),
		createdAt: String(i.createdAt ?? ""),
		updatedAt: String(i.updatedAt ?? ""),
	};
}

export class GitHubHostPlugin implements ScmCiPlugin {
	readonly provider = "github" as const;
	readonly capabilities = ["intent-source", "scm-ci"] as const;
	readonly auth: GitHubAuthManager;
	private readonly apiBase: string;
	private readonly fetchFn: typeof fetch;

	constructor(config: GitHubAuthConfig) {
		this.auth = new GitHubAuthManager(config);
		this.apiBase = (config.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
		this.fetchFn = config.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	private async rest<T>(
		repo: string,
		path: string,
		init: { method?: string; body?: unknown } = {},
	): Promise<{ status: number; data: T }> {
		const { token } = await this.auth.getTokenForRepo(repo);
		const res = await this.fetchFn(`${this.apiBase}${path}`, {
			method: init.method ?? "GET",
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"User-Agent": "rusuban-cloud",
				"X-GitHub-Api-Version": "2022-11-28",
				...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
		});
		const text = await res.text();
		const data = text ? (JSON.parse(text) as T) : ({} as T);
		if (!res.ok) {
			const msg =
				typeof (data as { message?: string })?.message === "string"
					? (data as { message: string }).message
					: text.slice(0, 200);
			throw new Error(`GitHub REST ${init.method ?? "GET"} ${path} failed (${res.status}): ${msg}`);
		}
		return { status: res.status, data };
	}

	private async graphql<T>(
		repo: string,
		query: string,
		variables: Record<string, unknown>,
	): Promise<T> {
		const { token } = await this.auth.getTokenForRepo(repo);
		const res = await this.fetchFn(`${this.apiBase}/graphql`, {
			method: "POST",
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"User-Agent": "rusuban-cloud",
			},
			body: JSON.stringify({ query, variables }),
		});
		if (!res.ok) {
			const txt = await res.text().catch(() => "");
			throw new Error(`GitHub GraphQL failed (${res.status}): ${txt.slice(0, 200)}`);
		}
		const payload = (await res.json()) as {
			data?: T;
			errors?: Array<{ message: string }>;
		};
		if (payload.errors?.length) {
			throw new Error(payload.errors.map((e) => e.message).join("; "));
		}
		if (!payload.data) {
			throw new Error("GitHub GraphQL returned empty data");
		}
		return payload.data;
	}

	async fetchRepoSnapshot(repo: string): Promise<NormalizedRepoSnapshot> {
		const [owner, name] = repo.split("/");
		if (!owner || !name) {
			throw new Error(`Invalid GitHub repo slug "${repo}" (expected owner/name)`);
		}

		const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

		const paginate = async <TNode>(
			query: string,
			pick: (d: Record<string, unknown>) => {
				pageInfo: { hasNextPage: boolean; endCursor: string | null };
				nodes: TNode[];
			},
		) => {
			const all: TNode[] = [];
			let first: Record<string, unknown> | null = null;
			let cursor: string | null = null;
			let pages = 0;
			do {
				const data = await this.graphql<Record<string, unknown>>(repo, query, {
					owner,
					name,
					...(cursor ? { cursor } : {}),
				});
				first ??= data;
				const page = pick(data);
				all.push(...(page.nodes ?? []));
				cursor = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
				pages += 1;
			} while (cursor && pages < 5);
			return { all, first };
		};

		const [prsRes, issuesRes, mergedRes, pushesRes] = await Promise.all([
			paginate<Record<string, unknown>>(
				PRS_QUERY,
				(d) =>
					(
						d.repository as {
							pullRequests: {
								pageInfo: { hasNextPage: boolean; endCursor: string | null };
								nodes: Array<Record<string, unknown>>;
							};
						}
					).pullRequests,
			),
			paginate<Record<string, unknown>>(
				ISSUES_QUERY,
				(d) =>
					(
						d.repository as {
							issues: {
								pageInfo: { hasNextPage: boolean; endCursor: string | null };
								nodes: Array<Record<string, unknown>>;
							};
						}
					).issues,
			),
			this.graphql<{
				search?: {
					nodes?: Array<{
						number?: number;
						title?: string;
						url?: string;
						mergedAt?: string;
						author?: { login?: string };
						mergedBy?: { login?: string };
					}>;
				};
			}>(repo, MERGED_QUERY, {
				q: `repo:${repo} is:pr is:merged merged:>=${weekAgo.slice(0, 10)}`,
			}),
			this.graphql<{
				repository?: {
					defaultBranchRef?: {
						target?: {
							history?: {
								nodes?: Array<{
									oid: string;
									url: string;
									committedDate: string;
									messageHeadline: string;
									author?: { name?: string; user?: { login?: string } };
									associatedPullRequests?: { nodes?: Array<{ number: number; merged: boolean }> };
								}>;
							};
						};
					};
				};
			}>(repo, PUSHES_QUERY, { owner, name, since: weekAgo }),
		]);

		const defaultBranch =
			(prsRes.first?.repository as { defaultBranchRef?: { name?: string } } | undefined)
				?.defaultBranchRef?.name ?? "main";

		const prs = prsRes.all.map((p) => normalizeGraphQlPr(repo, p)).sort((a, b) => b.n - a.n);
		const issues = issuesRes.all
			.map((i) => normalizeGraphQlIssue(repo, i))
			.sort((a, b) => b.n - a.n);

		const merged: NormalizedMergedPr[] = (mergedRes.search?.nodes ?? [])
			.filter((p) => typeof p.number === "number")
			.map((p) => ({
				repo,
				n: p.number as number,
				title: p.title ?? "",
				url: p.url ?? "",
				author: p.author?.login ?? null,
				mergedBy: p.mergedBy?.login ?? null,
				mergedAt: p.mergedAt ?? "",
			}))
			.sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : -1));

		const rawCommits = pushesRes.repository?.defaultBranchRef?.target?.history?.nodes ?? [];
		const pushes: NormalizedDirectPush[] = rawCommits
			.filter((c) => !(c.associatedPullRequests?.nodes ?? []).some((p) => p.merged))
			.map((c) => ({
				oid: c.oid,
				url: c.url,
				at: c.committedDate,
				headline: c.messageHeadline,
				author: c.author?.user?.login ?? c.author?.name ?? null,
			}));

		return {
			provider: "github",
			repo,
			defaultBranch,
			prs,
			issues,
			merged,
			pushes,
			checkedAt: new Date().toISOString(),
		};
	}

	/**
	 * Reads `.rusuban/rules/*.md` and `.rusuban/locks.json` exclusively from the repo's default branch
	 * via Contents API (never from a PR head), cached by the `.rusuban/` directory tree SHA.
	 */
	async readRulesFromDefaultBranch(
		repo: string,
		defaultBranch: string,
		cached?: RepoRulesBundle | null,
	): Promise<RepoRulesBundle> {
		const checkedAt = new Date().toISOString();
		const at = (p: string) => {
			const encoded = p ? `/${p.split("/").map(encodeURIComponent).join("/")}` : "";
			return `/repos/${repo}/contents${encoded}?ref=${encodeURIComponent(defaultBranch)}`;
		};

		const rootRes = await this.rest<
			Array<{ name: string; type: string; sha: string; path: string }>
		>(repo, at(""));
		const dir = rootRes.data.find((e) => e.name === ".rusuban" && e.type === "dir");
		if (!dir) {
			return {
				repo,
				ref: defaultBranch,
				treeSha: null,
				observeOnly: true,
				files: [],
				locks: null,
				errors: [],
				loadedAt: checkedAt,
				checkedAt,
			};
		}

		if (cached?.treeSha === dir.sha && cached.ref === defaultBranch) {
			return { ...cached, checkedAt };
		}

		const entriesRes = await this.rest<
			Array<{ name: string; type: string; sha: string; path: string }>
		>(repo, at(".rusuban"));
		const rulesDir = entriesRes.data.find((e) => e.name === "rules" && e.type === "dir");
		const listed = rulesDir
			? (
					await this.rest<Array<{ name: string; type: string; path: string }>>(
						repo,
						at(".rusuban/rules"),
					)
				).data
			: [];
		const mdFiles = listed
			.filter((f) => f.type === "file" && f.name.endsWith(".md"))
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

		const files = await Promise.all(
			mdFiles.map(async (f) => {
				const fileRes = await this.rest<{ content?: string }>(repo, at(f.path));
				return {
					name: f.name,
					text: decodeBase64Utf8(fileRes.data.content ?? ""),
				};
			}),
		);

		const lockEntry = entriesRes.data.find((e) => e.name === "locks.json" && e.type === "file");
		let locks: RepoRulesBundle["locks"] = null;
		let errors: string[] = [];
		if (lockEntry) {
			const lockRes = await this.rest<{ content?: string }>(repo, at(lockEntry.path));
			const validated = validateLocksConfig(decodeBase64Utf8(lockRes.data.content ?? ""));
			locks = validated.locks;
			errors = validated.errors;
		}

		return {
			repo,
			ref: defaultBranch,
			treeSha: dir.sha,
			observeOnly: files.length === 0,
			files,
			locks,
			errors,
			loadedAt: checkedAt,
			checkedAt,
		};
	}

	async approveForkWorkflowRuns(
		repo: string,
		runIds: number[],
	): Promise<{ approved: number[]; errors: string[] }> {
		const approved: number[] = [];
		const errors: string[] = [];
		for (const runId of runIds) {
			try {
				await this.rest(repo, `/repos/${repo}/actions/runs/${runId}/approve`, { method: "POST" });
				approved.push(runId);
			} catch (err) {
				errors.push(`run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return { approved, errors };
	}

	async postComment(repo: string, number: number, body: string): Promise<{ url: string }> {
		const res = await this.rest<{ html_url?: string }>(
			repo,
			`/repos/${repo}/issues/${number}/comments`,
			{
				method: "POST",
				body: { body },
			},
		);
		return { url: res.data.html_url ?? `https://github.com/${repo}/issues/${number}` };
	}

	async mergeChangeRequest(input: {
		repo: string;
		number: number;
		method: "merge" | "squash" | "rebase";
		headSha: string;
		commitTitle?: string;
	}): Promise<{ merged: boolean; sha?: string; message?: string }> {
		const res = await this.rest<{ merged?: boolean; sha?: string; message?: string }>(
			input.repo,
			`/repos/${input.repo}/pulls/${input.number}/merge`,
			{
				method: "PUT",
				body: {
					merge_method: input.method,
					sha: input.headSha,
					...(input.commitTitle ? { commit_title: input.commitTitle } : {}),
				},
			},
		);
		return {
			merged: Boolean(res.data.merged),
			sha: res.data.sha,
			message: res.data.message,
		};
	}

	async dispatchReleaseWorkflow(input: {
		repo: string;
		workflowFile: string;
		ref: string;
		inputs?: Record<string, string>;
	}): Promise<{ dispatched: boolean; status: number; error?: string }> {
		try {
			const { token } = await this.auth.getTokenForRepo(input.repo);
			const res = await this.fetchFn(
				`${this.apiBase}/repos/${input.repo}/actions/workflows/${encodeURIComponent(input.workflowFile)}/dispatches`,
				{
					method: "POST",
					headers: {
						Accept: "application/vnd.github+json",
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
						"User-Agent": "rusuban-cloud",
						"X-GitHub-Api-Version": "2022-11-28",
					},
					body: JSON.stringify({
						ref: input.ref,
						inputs: input.inputs ?? {},
					}),
				},
			);
			return res.status === 204 || res.ok
				? { dispatched: true, status: res.status }
				: { dispatched: false, status: res.status, error: `GitHub dispatch HTTP ${res.status}` };
		} catch (err) {
			return {
				dispatched: false,
				status: 500,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	parseWebhookEvent(eventType: string, payload: Record<string, unknown>): ParsedHostWebhookEvent {
		const repo = (payload.repository as { full_name?: string } | undefined)?.full_name ?? null;
		const action = typeof payload.action === "string" ? payload.action : null;

		if (
			eventType === "pull_request" ||
			eventType === "pull_request_review" ||
			eventType === "pull_request_review_comment"
		) {
			const pr = payload.pull_request as
				| { number?: number; head?: { ref?: string; sha?: string } }
				| undefined;
			return {
				provider: "github",
				eventType,
				repo,
				action,
				itemNumber: typeof pr?.number === "number" ? pr.number : null,
				itemKind: "pr",
				headBranch: pr?.head?.ref ?? null,
				headSha: pr?.head?.sha ?? null,
				ciConclusion: null,
				shouldSyncRepo: Boolean(repo),
			};
		}

		if (eventType === "issues" || eventType === "issue_comment") {
			const issue = payload.issue as { number?: number; pull_request?: unknown } | undefined;
			return {
				provider: "github",
				eventType,
				repo,
				action,
				itemNumber: typeof issue?.number === "number" ? issue.number : null,
				itemKind: issue?.pull_request ? "pr" : "issue",
				headBranch: null,
				headSha: null,
				ciConclusion: null,
				shouldSyncRepo: Boolean(repo),
			};
		}

		if (
			eventType === "check_suite" ||
			eventType === "check_run" ||
			eventType === "workflow_run" ||
			eventType === "status"
		) {
			const wr = payload.workflow_run as
				| { head_branch?: string; head_sha?: string; conclusion?: string }
				| undefined;
			const cs = payload.check_suite as
				| { head_branch?: string; head_sha?: string; conclusion?: string }
				| undefined;
			const cr = payload.check_run as { head_sha?: string; conclusion?: string } | undefined;
			return {
				provider: "github",
				eventType,
				repo,
				action,
				itemNumber: null,
				itemKind: "ci",
				headBranch: wr?.head_branch ?? cs?.head_branch ?? null,
				headSha:
					wr?.head_sha ??
					cs?.head_sha ??
					cr?.head_sha ??
					(typeof payload.sha === "string" ? payload.sha : null),
				ciConclusion:
					wr?.conclusion ??
					cs?.conclusion ??
					cr?.conclusion ??
					(typeof payload.state === "string" ? payload.state : null),
				shouldSyncRepo: Boolean(repo),
			};
		}

		if (eventType === "push") {
			const ref =
				typeof payload.ref === "string" ? payload.ref.replace(/^refs\/heads\//, "") : null;
			return {
				provider: "github",
				eventType,
				repo,
				action: null,
				itemNumber: null,
				itemKind: "push",
				headBranch: ref,
				headSha: typeof payload.after === "string" ? payload.after : null,
				ciConclusion: null,
				shouldSyncRepo: Boolean(repo),
			};
		}

		return {
			provider: "github",
			eventType,
			repo,
			action,
			itemNumber: null,
			itemKind: eventType.startsWith("installation") ? "installation" : "other",
			headBranch: null,
			headSha: null,
			ciConclusion: null,
			shouldSyncRepo: false,
		};
	}
}
