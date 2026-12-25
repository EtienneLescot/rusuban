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

export interface NormalizedGitHubReleaseAsset {
	name: string;
	size: number;
	sha256: string | null;
	downloadUrl: string;
}

export interface NormalizedGitHubRelease {
	id: number;
	tag: string;
	name: string;
	draft: boolean;
	prerelease: boolean;
	targetCommitish: string;
	htmlUrl: string;
	createdAt: string;
	publishedAt: string | null;
	assets: NormalizedGitHubReleaseAsset[];
	expectedSha256: Record<string, string>;
}

export interface ParsedParityCheck {
	id: string;
	label: string;
	kind: "control" | "action" | "assertion";
	detail?: string;
}

export interface ParsedParityScenario {
	id: string;
	domain: string;
	title: string;
	priority: "P0" | "P1" | "P2" | "P3";
	gate: "smoke-core" | "release-blocker" | "core" | "advisory";
	mode: "static" | "animated-sequence" | "measurement" | "human-only";
	watchPaths: string[];
	platforms: string[];
	holdout: boolean;
	checks?: ParsedParityCheck[];
	rubric?: string[];
	platformExceptions?: Array<{ platform: string; reason: string; ruleId?: string }>;
	assertions?: Record<string, string | number | boolean>;
}

export interface ParsedParityProjectConfig {
	targets: string[];
	targetRoots: Record<string, string[]>;
	coreRoot?: string;
}

function parseAssetDigestSha256(digest: unknown): string | null {
	if (typeof digest !== "string") return null;
	const match = digest.trim().match(/^(?:sha256:)?([a-f0-9]{64})$/i);
	return match?.[1] ? match[1].toLowerCase() : null;
}

export function extractPlatformSha256FromAssets(
	assets: NormalizedGitHubReleaseAsset[],
): Record<string, string> {
	const installers = assets.filter((a) => {
		const lower = a.name.toLowerCase();
		return (
			Boolean(a.sha256) &&
			!lower.endsWith(".sha256") &&
			!lower.endsWith(".blockmap") &&
			!lower.endsWith(".yml") &&
			!lower.endsWith(".yaml") &&
			!lower.endsWith(".json") &&
			!lower.endsWith(".zsync")
		);
	});

	const pick = (patterns: RegExp[]): string | undefined => {
		for (const re of patterns) {
			const hit = installers.find((a) => re.test(a.name));
			if (hit?.sha256) return hit.sha256;
		}
		return undefined;
	};

	const macos = pick([/\.dmg$/i, /mac.*\.zip$/i, /darwin.*\.zip$/i]);
	const windows = pick([/setup.*\.exe$/i, /\.exe$/i, /\.msi$/i, /win.*\.zip$/i]);
	const linux = pick([/\.appimage$/i, /\.deb$/i, /linux.*\.tar\.gz$/i]);
	const ios = pick([/\.ipa$/i, /ios.*\.zip$/i]);
	const android = pick([/\.apk$/i, /\.aab$/i]);
	const web = pick([/web.*\.tar\.gz$/i, /web.*\.zip$/i, /dist.*\.tar\.gz$/i]);

	return {
		...(macos ? { macos } : {}),
		...(windows ? { windows } : {}),
		...(linux ? { linux } : {}),
		...(ios ? { ios } : {}),
		...(android ? { android } : {}),
		...(web ? { web } : {}),
	};
}

function normalizePriority(raw: unknown): "P0" | "P1" | "P2" | "P3" {
	const v = String(raw ?? "").toUpperCase();
	if (v === "P0" || v === "P1" || v === "P2" || v === "P3") return v;
	return "P1";
}

function normalizeGate(
	raw: unknown,
	priority: "P0" | "P1" | "P2" | "P3",
): "smoke-core" | "release-blocker" | "core" | "advisory" {
	const v = String(raw ?? "").toLowerCase();
	if (v === "smoke-core" || v === "release-blocker" || v === "core" || v === "advisory") {
		return v;
	}
	return priority === "P0" ? "smoke-core" : "core";
}

function normalizePlatforms(raw: unknown, fallbackTargets: string[]): string[] {
	const validId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
	if (!Array.isArray(raw)) {
		return fallbackTargets.length > 0 ? [...fallbackTargets] : ["macos", "windows", "linux"];
	}
	const out = raw.map((p) => String(p).trim().toLowerCase()).filter((p) => validId.test(p));
	if (out.length > 0) return [...new Set(out)];
	return fallbackTargets.length > 0 ? [...fallbackTargets] : ["macos", "windows", "linux"];
}

function extractRcVersionPairs(prevTag: string, nextTag: string): Array<[string, string]> {
	const prev = prevTag.trim();
	const next = nextTag.trim();
	if (!prev || !next || prev === next) return [];
	const rcRegex = /(\d+\.\d+\.\d+)(?:[.\-_]rc[.\-_]?(\d+))/i;
	const pm = rcRegex.exec(prev);
	const nm = rcRegex.exec(next);
	if (!pm || !nm) return [];
	const prevXyz = pm[1];
	const nextXyz = nm[1];
	const prevRc = pm[2];
	const nextRc = nm[2];
	if (!prevXyz || !nextXyz || !prevRc || !nextRc || prevXyz !== nextXyz || prevRc === nextRc) {
		return [];
	}
	const rawPairs: Array<[string, string]> = [
		[prev, next],
		[`${prevXyz}-rc.${prevRc}`, `${nextXyz}-rc.${nextRc}`],
		[`${prevXyz}.rc.${prevRc}`, `${nextXyz}.rc.${nextRc}`],
		[`${prevXyz}-rc${prevRc}`, `${nextXyz}-rc${nextRc}`],
		[`${prevXyz}.rc${prevRc}`, `${nextXyz}.rc${nextRc}`],
	];
	const dedup = new Map<string, string>();
	for (const [a, b] of rawPairs) {
		if (a !== b && !dedup.has(a)) dedup.set(a, b);
	}
	return [...dedup.entries()].sort((a, b) => b[0].length - a[0].length);
}

/**
 * Returns true iff a GitHub unified diff patch consists SOLELY of 1-for-1 release-version
 * bumps from `prevTag` to `nextTag` within the same `X.Y.Z` RC series (e.g. `3.0.0-rc.7` -> `3.0.0-rc.8`).
 * Any dependency bump, code edit, added/removed line, or truncated/missing patch returns false.
 */
export function isPureVersionBumpPatch(
	patch: string | undefined,
	prevTag: string | undefined,
	nextTag: string | undefined,
): boolean {
	if (!patch?.trim() || !prevTag || !nextTag) return false;
	const pairs = extractRcVersionPairs(prevTag, nextTag);
	if (pairs.length === 0) return false;

	const applyPairs = (line: string): string => {
		let out = line;
		for (const [from, to] of pairs) {
			if (out.includes(from)) {
				out = out.split(from).join(to);
			}
		}
		return out;
	};

	const lines = patch.split(/\r?\n/);
	let removed: string[] = [];
	let added: string[] = [];
	let totalPairs = 0;

	const flushBlock = (): boolean => {
		if (removed.length === 0 && added.length === 0) return true;
		if (removed.length !== added.length) return false;
		for (let i = 0; i < removed.length; i += 1) {
			const oldLine = removed[i] ?? "";
			const newLine = added[i] ?? "";
			const transformed = applyPairs(oldLine);
			if (transformed === oldLine || transformed !== newLine) {
				return false;
			}
			totalPairs += 1;
		}
		removed = [];
		added = [];
		return true;
	};

	for (const line of lines) {
		if (line.startsWith("@@") || line.startsWith(" ") || line.startsWith("\\")) {
			if (!flushBlock()) return false;
			continue;
		}
		if (line.startsWith("-") && !line.startsWith("---")) {
			if (added.length > 0 && !flushBlock()) return false;
			removed.push(line.slice(1));
			continue;
		}
		if (line.startsWith("+") && !line.startsWith("+++")) {
			added.push(line.slice(1));
		}
	}
	if (!flushBlock()) return false;
	return totalPairs > 0;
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

	async listRecentReleases(repo: string, limit = 8): Promise<NormalizedGitHubRelease[]> {
		const res = await this.rest<
			Array<{
				id: number;
				tag_name?: string;
				name?: string | null;
				draft?: boolean;
				prerelease?: boolean;
				target_commitish?: string;
				html_url?: string;
				created_at?: string;
				published_at?: string | null;
				assets?: Array<{
					name?: string;
					size?: number;
					digest?: string | null;
					browser_download_url?: string;
				}>;
			}>
		>(repo, `/repos/${repo}/releases?per_page=${Math.min(Math.max(limit, 1), 30)}`);
		return (res.data ?? [])
			.filter((r) => Boolean(r.tag_name?.trim()))
			.map((r) => {
				const assets: NormalizedGitHubReleaseAsset[] = (r.assets ?? []).map((a) => ({
					name: String(a.name ?? ""),
					size: Number(a.size ?? 0),
					sha256: parseAssetDigestSha256(a.digest),
					downloadUrl: String(a.browser_download_url ?? ""),
				}));
				return {
					id: Number(r.id),
					tag: String(r.tag_name ?? "").trim(),
					name: String(r.name ?? r.tag_name ?? "").trim(),
					draft: Boolean(r.draft),
					prerelease: Boolean(r.prerelease),
					targetCommitish: String(r.target_commitish ?? ""),
					htmlUrl: String(r.html_url ?? ""),
					createdAt: String(r.created_at ?? ""),
					publishedAt: r.published_at ? String(r.published_at) : null,
					assets,
					expectedSha256: extractPlatformSha256FromAssets(assets),
				};
			});
	}

	async compareCommitsChangedFiles(
		repo: string,
		base: string,
		head: string,
		options?: { prevTag?: string; nextTag?: string },
	): Promise<string[]> {
		if (!base.trim() || !head.trim() || base.trim() === head.trim()) return [];
		try {
			const res = await this.rest<{
				files?: Array<{ filename?: string; status?: string; patch?: string }>;
			}>(
				repo,
				`/repos/${repo}/compare/${encodeURIComponent(base.trim())}...${encodeURIComponent(head.trim())}`,
			);
			return (res.data.files ?? [])
				.filter((f) => {
					if (
						options?.prevTag &&
						options?.nextTag &&
						f.status === "modified" &&
						isPureVersionBumpPatch(f.patch, options.prevTag, options.nextTag)
					) {
						return false;
					}
					return true;
				})
				.map((f) => String(f.filename ?? "").trim())
				.filter(Boolean);
		} catch {
			return [];
		}
	}

	async readParityProjectConfig(repo: string, ref: string): Promise<ParsedParityProjectConfig> {
		try {
			const res = await this.rest<{ content?: string }>(
				repo,
				`/repos/${repo}/contents/parity.config.json?ref=${encodeURIComponent(ref)}`,
			);
			if (!res.data.content) return { targets: [], targetRoots: {} };
			const doc = JSON.parse(decodeBase64Utf8(res.data.content)) as Record<string, unknown>;
			const rawPlatforms = (doc.platforms as Record<string, unknown> | undefined) ?? {};
			const targets: string[] = [];
			const targetRoots: Record<string, string[]> = {};
			for (const [key, val] of Object.entries(rawPlatforms)) {
				const tid = key.trim().toLowerCase();
				if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(tid)) continue;
				targets.push(tid);
				if (val && typeof val === "object") {
					const root = String((val as { root?: unknown }).root ?? "").trim();
					if (root) {
						targetRoots[tid] = [root.replace(/\/+$/, "")];
					}
				}
			}
			const coreObj = doc.core as { root?: unknown } | undefined;
			const coreRoot =
				typeof coreObj?.root === "string" && coreObj.root.trim()
					? coreObj.root.trim().replace(/\/+$/, "")
					: undefined;
			return { targets, targetRoots, ...(coreRoot ? { coreRoot } : {}) };
		} catch {
			return { targets: [], targetRoots: {} };
		}
	}

	async readParityCatalog(repo: string, ref: string): Promise<ParsedParityScenario[]> {
		const readJsonFile = async (filePath: string): Promise<Record<string, unknown> | null> => {
			try {
				const encoded = filePath.split("/").map(encodeURIComponent).join("/");
				const res = await this.rest<{ content?: string }>(
					repo,
					`/repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
				);
				if (!res.data.content) return null;
				return JSON.parse(decodeBase64Utf8(res.data.content)) as Record<string, unknown>;
			} catch {
				return null;
			}
		};

		const configDoc = await readJsonFile("parity.config.json");
		const configuredTargets = Object.keys(
			(configDoc?.platforms as Record<string, unknown> | undefined) ?? {},
		)
			.map((k) => k.trim().toLowerCase())
			.filter((k) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(k));
		const ssot = (configDoc?.ssot as Record<string, unknown> | undefined) ?? {};
		const statesPath =
			typeof ssot.states === "string" && ssot.states.trim()
				? ssot.states.trim()
				: "parity/states.json";
		const sequencesPath =
			typeof ssot.sequences === "string" && ssot.sequences.trim()
				? ssot.sequences.trim()
				: "parity/sequences.json";

		const [statesDoc, sequencesDoc] = await Promise.all([
			readJsonFile(statesPath),
			readJsonFile(sequencesPath),
		]);

		const parsePlatformExceptions = (
			raw: unknown,
		): Array<{ platform: string; reason: string; ruleId?: string }> => {
			if (!Array.isArray(raw)) return [];
			const list: Array<{ platform: string; reason: string; ruleId?: string }> = [];
			for (const entry of raw) {
				if (!entry || typeof entry !== "object") continue;
				const obj = entry as Record<string, unknown>;
				const platform = String(obj.platform ?? "").trim();
				const reason = String(obj.reason ?? "").trim();
				if (!platform || !reason) continue;
				const ruleId =
					typeof obj.ruleId === "string" && obj.ruleId.trim() ? obj.ruleId.trim() : undefined;
				list.push({ platform, reason, ...(ruleId ? { ruleId } : {}) });
			}
			return list;
		};

		const parseRubric = (raw: unknown): string[] => {
			if (!Array.isArray(raw)) return [];
			return raw.map((r) => String(r).trim()).filter(Boolean);
		};

		const parseStateChecks = (rawControls: unknown): ParsedParityCheck[] => {
			if (!Array.isArray(rawControls)) return [];
			const checks: ParsedParityCheck[] = [];
			for (const ctrl of rawControls) {
				if (!ctrl || typeof ctrl !== "object") continue;
				const c = ctrl as Record<string, unknown>;
				const cid = String(c.id ?? "").trim();
				if (!cid) continue;
				const labels = (c.labels as Record<string, unknown> | undefined) ?? {};
				const label =
					(typeof labels.fr === "string" && labels.fr.trim()) ||
					(typeof labels.en === "string" && labels.en.trim()) ||
					Object.values(labels).find(
						(v): v is string => typeof v === "string" && Boolean(v.trim()),
					) ||
					cid;
				const detailParts: string[] = [];
				if (typeof c.cardinality === "number") detailParts.push(`×${c.cardinality}`);
				if (Array.isArray(c.range) && c.range.length === 2) {
					detailParts.push(
						`[${c.range[0]}..${c.range[1]}${typeof c.unit === "string" ? ` ${c.unit}` : ""}]`,
					);
				}
				checks.push({
					id: cid,
					label: label.trim(),
					kind: "control",
					...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
				});
			}
			return checks;
		};

		const parseSequenceChecks = (
			rawActions: unknown,
			rawAssertions: unknown,
		): ParsedParityCheck[] => {
			const checks: ParsedParityCheck[] = [];
			if (Array.isArray(rawActions)) {
				rawActions.forEach((act, idx) => {
					if (!act || typeof act !== "object") return;
					const a = act as Record<string, unknown>;
					const aid =
						(typeof a.id === "string" && a.id.trim()) ||
						(typeof a.name === "string" && a.name.trim()) ||
						`step-${idx + 1}`;
					const typeStr = typeof a.type === "string" ? a.type.trim() : "";
					const targetStr = typeof a.target === "string" ? a.target.trim() : "";
					const descStr =
						(typeof a.description === "string" && a.description.trim()) ||
						(typeof a.label === "string" && a.label.trim()) ||
						[typeStr, targetStr].filter(Boolean).join(" → ") ||
						aid;
					const expectStr =
						typeof a.expect === "string" && a.expect.trim() ? a.expect.trim() : undefined;
					checks.push({
						id: aid,
						label: descStr,
						kind: "action",
						...(expectStr ? { detail: expectStr } : {}),
					});
				});
			}
			if (rawAssertions && typeof rawAssertions === "object") {
				const asrt = rawAssertions as Record<string, unknown>;
				if (typeof asrt.minDurationSec === "number" || typeof asrt.maxDurationSec === "number") {
					checks.push({
						id: "assert.duration",
						label: `Durée ${asrt.minDurationSec ?? 0}s–${asrt.maxDurationSec ?? "∞"}s`,
						kind: "assertion",
					});
				}
				if (typeof asrt.maxFrozenFrameRun === "number") {
					checks.push({
						id: "assert.frozen",
						label: `Frozen frames ≤ ${asrt.maxFrozenFrameRun}`,
						kind: "assertion",
					});
				}
				if (asrt.requireMonotonicTimecode === true) {
					checks.push({
						id: "assert.monotonic",
						label: "Timecode strictement monotone",
						kind: "assertion",
					});
				}
				if (asrt.requireAudioTrack === true) {
					checks.push({
						id: "assert.audio",
						label: "Piste audio présente (ffprobe)",
						kind: "assertion",
					});
				}
				if (typeof asrt.maxPreviewExportDelta === "number") {
					checks.push({
						id: "assert.delta",
						label: `Écart preview/export ≤ ${asrt.maxPreviewExportDelta}`,
						kind: "assertion",
					});
				}
			}
			return checks;
		};

		const out: ParsedParityScenario[] = [];
		const seen = new Set<string>();

		const rawStates = Array.isArray(statesDoc?.states) ? statesDoc.states : [];
		const surfaceCounts = new Map<string, number>();
		for (const item of rawStates) {
			if (!item || typeof item !== "object") continue;
			const s = item as Record<string, unknown>;
			const surf = String(s.title ?? s.surface ?? "").trim();
			if (surf) surfaceCounts.set(surf, (surfaceCounts.get(surf) ?? 0) + 1);
		}

		for (const item of rawStates) {
			if (!item || typeof item !== "object") continue;
			const s = item as Record<string, unknown>;
			const id = String(s.id ?? "").trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const priority = normalizePriority(s.priority);
			const pre = (s.preconditions as Record<string, unknown> | undefined) ?? {};
			const checks = parseStateChecks(s.requiredControls);
			const rubric = parseRubric(s.rubric);
			const platformExceptions = parsePlatformExceptions(s.platformExceptions);
			const baseTitle = String(s.title ?? s.surface ?? id).trim() || id;
			const title =
				(surfaceCounts.get(baseTitle) ?? 0) > 1
					? `${baseTitle} — ${checks[0]?.label ?? id}`
					: baseTitle;
			out.push({
				id,
				domain: String(s.group ?? s.domain ?? "general").trim() || "general",
				title,
				priority,
				gate: normalizeGate(s.gate, priority),
				mode: "static",
				watchPaths: Array.isArray(s.watchPaths)
					? s.watchPaths.map((p) => String(p).trim()).filter(Boolean)
					: [],
				platforms: normalizePlatforms(s.platforms ?? pre.platforms, configuredTargets),
				holdout: false,
				...(checks.length > 0 ? { checks } : {}),
				...(rubric.length > 0 ? { rubric } : {}),
				...(platformExceptions.length > 0 ? { platformExceptions } : {}),
			});
		}

		const rawSeqs = Array.isArray(sequencesDoc?.sequences) ? sequencesDoc.sequences : [];
		for (const item of rawSeqs) {
			if (!item || typeof item !== "object") continue;
			const s = item as Record<string, unknown>;
			const id = String(s.id ?? "").trim();
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const priority = normalizePriority(s.priority);
			const pre = (s.preconditions as Record<string, unknown> | undefined) ?? {};
			const rawAssertions =
				s.assertions && typeof s.assertions === "object"
					? (s.assertions as Record<string, unknown>)
					: undefined;
			const assertions: Record<string, string | number | boolean> | undefined = rawAssertions
				? Object.fromEntries(
						Object.entries(rawAssertions).filter(
							(kv): kv is [string, string | number | boolean] =>
								typeof kv[1] === "string" ||
								typeof kv[1] === "number" ||
								typeof kv[1] === "boolean",
						),
					)
				: undefined;
			const checks = parseSequenceChecks(s.actions, rawAssertions);
			const rubric = parseRubric(s.rubric);
			const platformExceptions = parsePlatformExceptions(s.platformExceptions);
			out.push({
				id,
				domain: String(s.group ?? s.domain ?? "sequence").trim() || "sequence",
				title: String(s.title ?? s.surface ?? id).trim() || id,
				priority,
				gate: normalizeGate(s.gate, priority),
				mode: "animated-sequence",
				watchPaths: Array.isArray(s.watchPaths)
					? s.watchPaths.map((p) => String(p).trim()).filter(Boolean)
					: [],
				platforms: normalizePlatforms(s.platforms ?? pre.platforms, configuredTargets),
				holdout: false,
				...(checks.length > 0 ? { checks } : {}),
				...(rubric.length > 0 ? { rubric } : {}),
				...(platformExceptions.length > 0 ? { platformExceptions } : {}),
				...(assertions ? { assertions } : {}),
			});
		}

		return out;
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
			const ciConclusion =
				wr?.conclusion ??
				cs?.conclusion ??
				cr?.conclusion ??
				(typeof payload.state === "string" ? payload.state : null);
			const isTerminalCiEvent =
				eventType === "status"
					? payload.state !== "pending"
					: action
						? action === "completed"
						: Boolean(ciConclusion);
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
				ciConclusion,
				shouldSyncRepo: Boolean(repo && isTerminalCiEvent),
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

		if (eventType === "release") {
			const rel = payload.release as { tag_name?: string; target_commitish?: string } | undefined;
			const shouldSyncRelease =
				!action ||
				action === "published" ||
				action === "released" ||
				action === "prereleased" ||
				action === "edited" ||
				action === "deleted";
			return {
				provider: "github",
				eventType,
				repo,
				action,
				itemNumber: null,
				itemKind: "other",
				headBranch: rel?.tag_name ?? null,
				headSha: rel?.target_commitish ?? null,
				ciConclusion: null,
				shouldSyncRepo: Boolean(repo && shouldSyncRelease),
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
