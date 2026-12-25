import {
	buildGitHubAppManifest,
	type GitHubAppConversionResult,
	GitHubHostPlugin,
} from "@rusuban/plugin-github";
import type { CloudEnv } from "../types/env.js";

export function parseAllowedGitHubOwners(raw?: string): string[] {
	if (!raw?.trim()) return [];
	return [
		...new Set(
			raw
				.split(/[,\s]+/)
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean),
		),
	];
}

export function isGitHubOwnerAllowed(ownerOrRepo: string, rawAllowlist?: string): boolean {
	const allowed = parseAllowedGitHubOwners(rawAllowlist);
	if (allowed.length === 0) return true;
	const owner = ownerOrRepo.split("/")[0]?.trim().toLowerCase() ?? "";
	return Boolean(owner && allowed.includes(owner));
}

export function createGitHubPluginFromEnv(env: CloudEnv): GitHubHostPlugin {
	return new GitHubHostPlugin({
		appId: env.GITHUB_APP_ID,
		privateKeyPem: env.GITHUB_APP_PRIVATE_KEY,
		token: env.GITHUB_TOKEN,
	});
}

export async function findProjectIdByRepo(env: CloudEnv, repo: string): Promise<string | null> {
	try {
		const row = await env.DB.prepare("SELECT id FROM projects WHERE LOWER(repo) = LOWER(?) LIMIT 1")
			.bind(repo.trim())
			.first<{ id: string }>();
		return row?.id ?? null;
	} catch {
		return null;
	}
}

export interface SyncProjectResult {
	ok: boolean;
	projectId: string;
	repo: string;
	defaultBranch: string;
	prs: number;
	issues: number;
	merged7d: number;
	rulesLoaded: boolean;
	rulesTreeSha: string | null;
	rulesErrors: string[];
	todoCount: number;
	autoMergedPrs: number[];
	parityScenariosSynced?: number;
	parityScenariosPruned?: number;
	parityRefUsed?: string;
	trackedRcTags?: string[];
	error?: string;
}

/**
 * Pulls live GitHub PRs, Issues, and `.rusuban/` default-branch rules via `@rusuban/plugin-github`,
 * updates `ProjectDO`, reconciles all 8 gates, and executes at most 1 eligible autonomous server merge
 * when the project's Merge Switch is armed.
 */
export async function syncProjectWithGitHub(
	env: CloudEnv,
	projectId: string,
	pluginOverride?: GitHubHostPlugin,
	options?: { parityRef?: string },
): Promise<SyncProjectResult> {
	const stub = env.PROJECT_DO.getByName(projectId);
	if (options?.parityRef !== undefined) {
		await stub.setParityRef(options.parityRef);
	}
	const meta = await stub.getProjectMeta();
	const repo = meta?.repo?.trim() ?? "";
	const defaultBranch = meta?.defaultBranch?.trim() || "main";
	if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
		return {
			ok: false,
			projectId,
			repo,
			defaultBranch,
			prs: 0,
			issues: 0,
			merged7d: 0,
			rulesLoaded: false,
			rulesTreeSha: null,
			rulesErrors: [],
			todoCount: 0,
			autoMergedPrs: [],
			error: `Project "${projectId}" has no valid GitHub owner/repo configured`,
		};
	}

	const plugin = pluginOverride ?? createGitHubPluginFromEnv(env);
	if (plugin.auth.mode === "unconfigured") {
		return {
			ok: false,
			projectId,
			repo,
			defaultBranch,
			prs: 0,
			issues: 0,
			merged7d: 0,
			rulesLoaded: false,
			rulesTreeSha: null,
			rulesErrors: [],
			todoCount: 0,
			autoMergedPrs: [],
			error: "GitHub plugin not configured: create/install the GitHub App or set GITHUB_TOKEN",
		};
	}

	const prevRules = await stub.getRepoRules(repo);
	const snapshot = await plugin.fetchRepoSnapshot(repo);
	const branch = snapshot.defaultBranch || defaultBranch;
	const rules = await plugin.readRulesFromDefaultBranch(repo, branch, prevRules);

	const synced = await stub.syncRepoState({
		repo,
		snapshot,
		rules,
	});

	// Best-effort sync of GitHub RC/pre-releases AND optional `parity/` QA catalog.
	// Resolution order for `parity/`:
	//   1. Explicit project `parityRef` (when next major release lives on an integration branch)
	//   2. Latest RC release commit SHA / tag (`rel.targetCommitish`)
	//   3. Repository default branch (`branch`)
	let parityScenariosSynced = 0;
	let parityScenariosPruned = 0;
	let parityRefUsed: string | undefined;
	const trackedRcTags: string[] = [];
	let rcReleases: Awaited<ReturnType<GitHubHostPlugin["listRecentReleases"]>> = [];

	try {
		const releases = await plugin.listRecentReleases(repo, 8);
		rcReleases = releases.filter((r) => r.prerelease || /(?:^|[.\-_])rc[.\-_]?\d+/i.test(r.tag));
	} catch {
		// Releases API is optional in tests or repos without releases
	}

	try {
		const latestRcRef = rcReleases[0]?.targetCommitish || rcReleases[0]?.tag || "";
		const candidateRefs = [
			...new Set(
				[options?.parityRef?.trim() || meta?.parityRef?.trim() || "", latestRcRef, branch].filter(
					Boolean,
				),
			),
		];
		for (const ref of candidateRefs) {
			const [scenarios, parityCfg] = await Promise.all([
				plugin.readParityCatalog(repo, ref),
				plugin.readParityProjectConfig(repo, ref),
			]);
			if (parityCfg.targets.length > 0 || Object.keys(parityCfg.targetRoots).length > 0) {
				await stub.setRcPolicy({
					...(parityCfg.targets.length > 0 ? { targets: parityCfg.targets } : {}),
					...(Object.keys(parityCfg.targetRoots).length > 0
						? { targetRoots: parityCfg.targetRoots }
						: {}),
				});
			}
			if (scenarios.length > 0) {
				const mapped = scenarios.map((s) => ({
					id: s.id,
					domain: s.domain,
					title: s.title,
					priority: s.priority,
					gate: s.gate,
					mode: s.mode,
					watchPaths: s.watchPaths,
					platforms: s.platforms,
					holdout: s.holdout,
					spec: {
						...(s.checks?.length ? { checks: s.checks } : {}),
						...(s.rubric?.length ? { rubric: s.rubric } : {}),
						...(s.platformExceptions?.length ? { platformExceptions: s.platformExceptions } : {}),
						...(s.assertions ? { assertions: s.assertions } : {}),
					},
				}));
				const res = await stub.upsertHoldoutScenariosBatch(mapped, { replaceNonHoldout: true });
				parityScenariosSynced = res.count;
				parityScenariosPruned = res.pruned;
				parityRefUsed = ref;
				break;
			}
		}
	} catch {
		// Optional parity catalog may be absent or inaccessible in some repos
	}

	try {
		// Sync the latest 2 RC releases (oldest first) so prevTag carry-over resolves cleanly
		const windowRcs = rcReleases.slice(0, 2).reverse();
		for (let idx = 0; idx < windowRcs.length; idx += 1) {
			const rel = windowRcs[idx];
			if (!rel) continue;
			const prevRel = idx > 0 ? windowRcs[idx - 1] : rcReleases[2];
			const changedFiles = prevRel
				? await plugin.compareCommitsChangedFiles(
						repo,
						prevRel.targetCommitish || prevRel.tag,
						rel.targetCommitish || rel.tag,
						{ prevTag: prevRel.tag, nextTag: rel.tag },
					)
				: [];
			await stub.startRcCampaign({
				projectId,
				tag: rel.tag,
				commitSha: rel.targetCommitish || rel.tag,
				expectedSha256: rel.expectedSha256,
				prevTag: prevRel?.tag,
				changedFiles,
				githubIssueUrl: rel.htmlUrl,
			});
			trackedRcTags.push(rel.tag);
		}
	} catch {
		// Releases sync is optional in isolated tests
	}

	// Server-side autonomous merge (at most 1 eligible PR per sync, strictly when Merge Switch is armed)
	const autoMergedPrs: number[] = [];
	if (synced.mergeSwitch.armed && synced.autoMergeCandidate) {
		const cand = synced.autoMergeCandidate;
		try {
			const res = await plugin.mergeChangeRequest({
				repo,
				number: cand.number,
				method: cand.method,
				headSha: cand.headSha,
			});
			if (res.merged) {
				autoMergedPrs.push(cand.number);
				try {
					await env.DB.prepare(
						`INSERT INTO audit_log (id, project_id, actor, actor_role, action, target_type, target_id, payload_json, created_at)
						 VALUES (?, ?, 'rusuban-server', 'server', 'pr.auto_merge', 'pr', ?, ?, ?)`,
					)
						.bind(
							`aud_${crypto.randomUUID().slice(0, 12)}`,
							projectId,
							`${repo}#${cand.number}`,
							JSON.stringify({ headSha: cand.headSha, method: cand.method, sha: res.sha }),
							new Date().toISOString(),
						)
						.run();
				} catch {
					// ignore audit failure in isolated tests
				}
			}
		} catch (err) {
			console.error(
				JSON.stringify({
					message: "auto-merge refused by GitHub",
					repo,
					pr: cand.number,
					error: err instanceof Error ? err.message : String(err),
				}),
			);
		}
	}

	return {
		ok: true,
		projectId,
		repo,
		defaultBranch: branch,
		prs: snapshot.prs.length,
		issues: snapshot.issues.length,
		merged7d: snapshot.merged.length,
		rulesLoaded: !rules.observeOnly,
		rulesTreeSha: rules.treeSha,
		rulesErrors: rules.errors,
		todoCount: synced.todoCount,
		autoMergedPrs,
		parityScenariosSynced,
		parityScenariosPruned,
		...(parityRefUsed ? { parityRefUsed } : {}),
		trackedRcTags,
	};
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

export function renderGitHubSetupHtml(origin: string, appName?: string): string {
	const manifest = buildGitHubAppManifest({ origin, appName });
	const manifestJson = escapeHtml(JSON.stringify(manifest));
	return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Configurer la GitHub App — Rusuban Cloud</title>
<style>
  body { background:#0a0b0d; color:#e4e4e7; font-family:Inter,system-ui,sans-serif; margin:0; padding:32px; display:grid; place-items:center; min-height:100vh; }
  .card { max-width:640px; width:100%; background:#101216; border:1px solid rgba(255,255,255,.14); border-radius:16px; padding:24px; }
  h1 { margin:0 0 8px; font-size:20px; color:#fff; }
  p { color:#a1a1aa; font-size:13.5px; line-height:1.5; }
  pre { background:#07080a; border:1px solid rgba(255,255,255,.1); border-radius:10px; padding:12px; overflow:auto; font-size:11.5px; color:#4ade80; }
  button { background:#b83a24; border:1px solid #d97757; color:#fff; padding:10px 18px; border-radius:10px; font-weight:600; cursor:pointer; font-size:14px; }
  button:hover { background:#c9442c; }
  input[type=text] { width:100%; box-sizing:border-box; padding:9px 12px; border-radius:9px; border:1px solid rgba(255,255,255,.18); background:#07080a; color:#fff; margin:8px 0 14px; font-size:13.5px; }
</style>
</head>
<body>
  <div class="card">
    <h1>Créer la GitHub App Rusuban Cloud (1 clic)</h1>
    <p>Ce manifeste pré-remplit automatiquement le webhook <code>${escapeHtml(manifest.hook_attributes.url)}</code>, les permissions granulaires (PRs, Issues, Actions, Checks, Contents read-only) et active le mode multi-organisations (<code>public: true</code>) afin de pouvoir l&apos;installer sur ton compte personnel ET tes organisations GitHub en choisissant les dépôts exacts. Rusuban Cloud ignore tous les webhooks des dépôts non activés dans ton espace.</p>
    <form action="https://github.com/settings/apps/new" method="post">
      <input type="hidden" name="manifest" value="${manifestJson}" />
      <button type="submit">Créer la GitHub App sur GitHub ↗</button>
    </form>
    <details style="margin-top:16px">
      <summary style="cursor:pointer;color:#a1a1aa;font-size:12.5px">Voir le manifeste JSON</summary>
      <pre>${escapeHtml(JSON.stringify(manifest, null, 2))}</pre>
    </details>
  </div>
</body>
</html>`;
}

export function renderGitHubCallbackHtml(origin: string, app: GitHubAppConversionResult): string {
	const installUrl = `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`;
	const secretsTemplate = JSON.stringify(
		{
			GITHUB_APP_ID: String(app.id),
			GITHUB_APP_SLUG: app.slug,
			GITHUB_WEBHOOK_SECRET: app.webhook_secret,
			GITHUB_APP_PRIVATE_KEY: app.pem,
		},
		null,
		2,
	);
	return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>GitHub App créée — Rusuban Cloud</title>
<style>
  body { background:#0a0b0d; color:#e4e4e7; font-family:Inter,system-ui,sans-serif; margin:0; padding:32px; display:grid; place-items:center; min-height:100vh; }
  .card { max-width:740px; width:100%; background:#101216; border:1px solid rgba(52,178,123,.45); border-radius:16px; padding:24px; }
  h1 { margin:0 0 8px; font-size:20px; color:#4ade80; }
  p { color:#d9e2ee; font-size:13.5px; line-height:1.5; }
  pre { background:#07080a; border:1px solid rgba(255,255,255,.12); border-radius:10px; padding:12px; overflow:auto; max-height:240px; font-size:11.5px; color:#4ade80; }
  .row { display:flex; flex-wrap:wrap; gap:10px; margin:16px 0; }
  a.btn, button.btn { display:inline-flex; align-items:center; gap:6px; padding:10px 16px; border-radius:10px; font-weight:600; text-decoration:none; font-size:13.5px; cursor:pointer; }
  .primary { background:#b83a24; border:1px solid #d97757; color:#fff; }
  .secondary { background:rgba(255,255,255,.06); border:1px solid rgba(255,255,255,.18); color:#fff; }
</style>
</head>
<body>
  <div class="card">
    <h1>GitHub App « ${escapeHtml(app.name)} » créée (#${app.id})</h1>
    <p><strong>Étape 1 :</strong> Installe cette GitHub App sur tes dépôts (ex. <code>owner/repo</code>) :</p>
    <div class="row">
      <a class="btn primary" href="${escapeHtml(installUrl)}" target="_blank" rel="noopener noreferrer">Installer sur mes dépôts GitHub ↗</a>
      <a class="btn secondary" href="${escapeHtml(origin)}">Retour au dashboard Rusuban Cloud</a>
    </div>
    <p><strong>Étape 2 :</strong> Scelle ces 4 secrets dans Cloudflare Worker — soit automatiquement via le workflow CI <code>Deploy Rusuban Cloud</code> (en les déposant dans <code>Settings → Environments → production</code> sur GitHub), soit localement via <code>wrangler secret bulk</code> :</p>
    <pre id="secrets-json">${escapeHtml(secretsTemplate)}</pre>
    <div class="row">
      <button type="button" class="btn secondary" onclick="navigator.clipboard.writeText(document.getElementById('secrets-json').textContent)">Copier le JSON pour wrangler secret bulk</button>
    </div>
  </div>
</body>
</html>`;
}
