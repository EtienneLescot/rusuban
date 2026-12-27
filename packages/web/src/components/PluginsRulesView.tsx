import { useCallback, useEffect, useState } from "react";
import {
	fetchGitHubCatalog,
	fetchGitHubPluginStatus,
	type UpdateAcpConfigPayload,
} from "../api/client";
import type {
	AcpHarness,
	AcpRoleKey,
	GitHubCatalogRepo,
	GitHubCatalogResponse,
	GitHubPluginStatus,
	MaintainerOverview,
	ProjectAcpConfig,
	ProjectRcPolicy,
	ProjectSummary,
	RcTransferMode,
	RunnerNode,
	WorkflowMode,
} from "../types/factory";
import { NotificationsPanel } from "./NotificationsPanel";

interface PluginsRulesViewProps {
	project: ProjectSummary;
	projects: ProjectSummary[];
	maintainer?: MaintainerOverview;
	rcPolicy?: ProjectRcPolicy;
	acpConfig?: ProjectAcpConfig;
	runners?: RunnerNode[];
	demoMode: boolean;
	onNotify?: (message: string, kind?: "ok" | "error") => void;
	onSyncNow: () => Promise<void>;
	onToggleMergeSwitch: (armed: boolean) => Promise<void>;
	onChangeWorkflowMode: (mode: WorkflowMode) => Promise<void>;
	onUpdateRcPolicy?: (patch: Partial<ProjectRcPolicy>) => Promise<void>;
	onUpdateAcpConfig?: (patch: UpdateAcpConfigPayload) => Promise<void>;
	onImportJudgments: (items: Record<string, unknown>) => Promise<void>;
	onActivateRepo: (repo: {
		id: string;
		name: string;
		fullName: string;
		defaultBranch: string;
		workflowMode: WorkflowMode;
	}) => Promise<void>;
	onUnregisterProject: (projectId: string) => Promise<void>;
	onSelectProject: (projectId: string) => void;
}

function suggestProjectSlug(repo: GitHubCatalogRepo, existingProjects: ProjectSummary[]): string {
	const base = repo.name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const taken = new Set(existingProjects.map((p) => p.id.toLowerCase()));
	if (base && !taken.has(base)) return base;
	return `${repo.owner}-${repo.name}`
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

const TRANSFER_MODE_OPTIONS: Array<{
	id: RcTransferMode;
	label: string;
	badge: string;
	summary: string;
}> = [
	{
		id: "strict",
		label: "Strict (100 %)",
		badge: "0 report",
		summary:
			"Tout est revérifié sur chaque RC et sur toutes les cibles. Idéal pour la RC finale avant une majeure.",
	},
	{
		id: "balanced",
		label: "Équilibré",
		badge: "Recommandé",
		summary:
			"RC1 = 100 %. Dès RC2 : rejoue smoke-core, anciens échecs, scénarios touchés + tout leur domaine (isolé par cible).",
	},
	{
		id: "surgical",
		label: "Chirurgical",
		badge: "Rapide",
		summary:
			"RC1 = 100 %. Dès RC2 : rejoue smoke-core, anciens échecs et uniquement les watchPaths exacts touchés (isolé par cible).",
	},
];

const ACP_PROVIDER_OPTIONS: Array<{
	id: AcpHarness;
	label: string;
	cmd: string;
	cap: string;
	summary: string;
}> = [
	{
		id: "codex",
		label: "Codex",
		cmd: "codex-acp",
		cap: "acp-codex",
		summary:
			"Adaptateur officiel @agentclientprotocol/codex-acp pour bouclage rapide & refactoring.",
	},
	{
		id: "antigravity",
		label: "Antigravity (agy)",
		cmd: "agy acp",
		cap: "acp-antigravity",
		summary: "Serveur ACP natif Antigravity CLI (Gemini 4 Neon / Carbon / Hydrogen, skills & MCP).",
	},
	{
		id: "claude",
		label: "Claude",
		cmd: "claude-agent-acp",
		cap: "acp-claude",
		summary: "Adaptateur officiel @agentclientprotocol/claude-agent-acp (Claude Agent SDK).",
	},
	{
		id: "opencode",
		label: "OpenCode",
		cmd: "opencode acp",
		cap: "acp-opencode",
		summary: "Serveur ACP open source multi-fournisseurs intégré à OpenCode.",
	},
];

const ACP_ROLES: Array<{ key: AcpRoleKey; label: string }> = [
	{ key: "dev", label: "Dev" },
	{ key: "qa-critic", label: "QA Critic" },
	{ key: "discovery", label: "Discovery" },
	{ key: "release", label: "Release" },
];

export function PluginsRulesView({
	project,
	projects,
	maintainer,
	rcPolicy,
	acpConfig,
	runners = [],
	demoMode,
	onNotify,
	onSyncNow,
	onToggleMergeSwitch,
	onChangeWorkflowMode,
	onUpdateRcPolicy,
	onUpdateAcpConfig,
	onImportJudgments,
	onActivateRepo,
	onUnregisterProject,
	onSelectProject,
}: PluginsRulesViewProps) {
	const [ghStatus, setGhStatus] = useState<GitHubPluginStatus | null>(null);
	const [catalog, setCatalog] = useState<GitHubCatalogResponse | null>(null);
	const [loadingCatalog, setLoadingCatalog] = useState(false);
	const [selectedOrg, setSelectedOrg] = useState<string>("all");
	const [repoQuery, setRepoQuery] = useState<string>("");
	const [modeByRepo, setModeByRepo] = useState<Record<string, WorkflowMode>>({});
	const [busyRepo, setBusyRepo] = useState<string | null>(null);
	const [syncing, setSyncing] = useState(false);
	const [importing, setImporting] = useState(false);
	const [selectedRuleName, setSelectedRuleName] = useState<string>("");
	const [togglingSwitch, setTogglingSwitch] = useState(false);
	const [savingMode, setSavingMode] = useState(false);
	const [savingPolicy, setSavingPolicy] = useState(false);
	const [policyModeDraft, setPolicyModeDraft] = useState<RcTransferMode>(
		rcPolicy?.mode ?? "balanced",
	);
	const [policyHopsDraft, setPolicyHopsDraft] = useState<number>(rcPolicy?.maxCarryOverHops ?? 3);
	const [policyGlobalsDraft, setPolicyGlobalsDraft] = useState<string>(
		(rcPolicy?.globalInvalidatePaths ?? []).join("\n"),
	);
	const [savingAcp, setSavingAcp] = useState(false);
	const [acpHarnessDraft, setAcpHarnessDraft] = useState<AcpHarness>(
		acpConfig?.defaultHarness ?? "claude",
	);
	const [acpModelDraft, setAcpModelDraft] = useState<string>(acpConfig?.defaultModel ?? "");
	const [acpRoleHarnessesDraft, setAcpRoleHarnessesDraft] = useState<Record<string, string>>(
		acpConfig?.roleHarnesses ?? {},
	);

	useEffect(() => {
		setPolicyModeDraft(rcPolicy?.mode ?? "balanced");
		setPolicyHopsDraft(rcPolicy?.maxCarryOverHops ?? 3);
		setPolicyGlobalsDraft((rcPolicy?.globalInvalidatePaths ?? []).join("\n"));
	}, [rcPolicy]);

	useEffect(() => {
		setAcpHarnessDraft(acpConfig?.defaultHarness ?? "claude");
		setAcpModelDraft(acpConfig?.defaultModel ?? "");
		setAcpRoleHarnessesDraft(acpConfig?.roleHarnesses ?? {});
	}, [acpConfig]);

	async function handleSaveAcpConfig(nextHarness?: AcpHarness) {
		if (!onUpdateAcpConfig) return;
		const harnessToSave = nextHarness ?? acpHarnessDraft;
		if (nextHarness) setAcpHarnessDraft(nextHarness);
		setSavingAcp(true);
		try {
			const roleHarnesses: Record<string, AcpHarness | null> = {};
			for (const roleDef of ACP_ROLES) {
				const v = acpRoleHarnessesDraft[roleDef.key];
				roleHarnesses[roleDef.key] = v ? (v as AcpHarness) : null;
			}
			await onUpdateAcpConfig({
				defaultHarness: harnessToSave,
				defaultModel: acpModelDraft.trim() || null,
				roleHarnesses,
			});
		} finally {
			setSavingAcp(false);
		}
	}

	async function handleSaveRcPolicy(nextMode?: RcTransferMode) {
		if (!onUpdateRcPolicy) return;
		const modeToSave = nextMode ?? policyModeDraft;
		if (nextMode) setPolicyModeDraft(nextMode);
		setSavingPolicy(true);
		try {
			const globals = policyGlobalsDraft
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter(Boolean);
			await onUpdateRcPolicy({
				mode: modeToSave,
				maxCarryOverHops: Math.min(20, Math.max(0, Number(policyHopsDraft) || 0)),
				globalInvalidatePaths: globals,
			});
		} finally {
			setSavingPolicy(false);
		}
	}

	const loadGitHubInfo = useCallback(async () => {
		setLoadingCatalog(true);
		try {
			const [st, cat] = await Promise.all([
				fetchGitHubPluginStatus(demoMode).catch(() => null),
				fetchGitHubCatalog(demoMode).catch(() => null),
			]);
			if (st) setGhStatus(st);
			if (cat) setCatalog(cat);
		} finally {
			setLoadingCatalog(false);
		}
	}, [demoMode]);

	useEffect(() => {
		void loadGitHubInfo();
	}, [loadGitHubInfo]);

	const rules = maintainer?.rules ?? null;
	const ruleFiles = rules?.files ?? [];
	const activeRuleFile = ruleFiles.find((f) => f.name === selectedRuleName) ?? ruleFiles[0] ?? null;
	const workflowMode: WorkflowMode =
		maintainer?.workflowMode ?? project.workflowMode ?? "release-train";
	const armed = maintainer?.mergeSwitch?.armed === true;

	const installations = catalog?.installations ?? [];
	const filteredInstallations =
		selectedOrg === "all"
			? installations
			: installations.filter((i) => i.accountLogin === selectedOrg);
	const normalizedQuery = repoQuery.trim().toLowerCase();

	async function handleSync() {
		setSyncing(true);
		try {
			await onSyncNow();
		} finally {
			setSyncing(false);
		}
	}

	async function handleSwitch() {
		setTogglingSwitch(true);
		try {
			await onToggleMergeSwitch(!armed);
		} finally {
			setTogglingSwitch(false);
		}
	}

	async function handleMode(next: WorkflowMode) {
		if (next === workflowMode) return;
		setSavingMode(true);
		try {
			await onChangeWorkflowMode(next);
		} finally {
			setSavingMode(false);
		}
	}

	async function handleFileImport(e: React.ChangeEvent<HTMLInputElement>) {
		const file = e.target.files?.[0];
		if (!file) return;
		setImporting(true);
		try {
			const text = await file.text();
			const parsed = JSON.parse(text) as { items?: Record<string, unknown> };
			const items = parsed.items ?? (parsed as Record<string, unknown>);
			await onImportJudgments(items);
		} finally {
			setImporting(false);
			e.target.value = "";
		}
	}

	async function handleActivate(repo: GitHubCatalogRepo) {
		setBusyRepo(repo.fullName);
		try {
			const slug = suggestProjectSlug(repo, projects);
			const chosenMode = modeByRepo[repo.fullName] ?? "release-train";
			await onActivateRepo({
				id: slug,
				name: repo.name,
				fullName: repo.fullName,
				defaultBranch: repo.defaultBranch || "main",
				workflowMode: chosenMode,
			});
			await loadGitHubInfo();
		} finally {
			setBusyRepo(null);
		}
	}

	async function handleRemove(projectId: string, fullName: string) {
		setBusyRepo(fullName);
		try {
			await onUnregisterProject(projectId);
			await loadGitHubInfo();
		} finally {
			setBusyRepo(null);
		}
	}

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
			{/* 1. Plugins (Origine des intentions + CI / SCM) */}
			<section className="qc-grid-2" aria-label="Plugins connectés">
				<article
					className="card-panel"
					style={{ display: "flex", flexDirection: "column", gap: 12 }}
				>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
						}}
					>
						<div>
							<span className="tag vermilion">SCM · CI · Origine des intentions</span>
							<h3 style={{ margin: "6px 0 0", fontSize: 15.5, color: "var(--text-hi)" }}>
								Plugin GitHub (GitHub App)
							</h3>
						</div>
						<span
							className={`tag ${
								ghStatus?.authMode === "github-app"
									? "green"
									: ghStatus?.authMode === "token"
										? "amber"
										: "red"
							}`}
						>
							{ghStatus?.authMode === "github-app"
								? "GitHub App active"
								: ghStatus?.authMode === "token"
									? "Token (fallback)"
									: "Non configuré"}
						</span>
					</div>

					<p style={{ margin: 0, fontSize: 12.5, color: "var(--text-2)" }}>
						Synchronise les Issues &amp; PRs de{" "}
						<code className="mono">{project.repo || "aucun dépôt lié"}</code>, lit{" "}
						<code className="mono">.rusuban/rules/*.md</code> et{" "}
						<code className="mono">.rusuban/locks.json</code> uniquement depuis{" "}
						<code className="mono">{project.defaultBranch}</code>, vérifie les 8 verrous et exécute
						les merges serveur sur SHA exact.
					</p>

					{ghStatus?.webhookUrl && (
						<div style={{ fontSize: 11.5, color: "var(--text-3)" }}>
							Webhook HMAC-SHA256 : <code className="mono">{ghStatus.webhookUrl}</code>
						</div>
					)}

					<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
						<button
							type="button"
							className="btn btn-primary btn-sm"
							disabled={syncing || !project.repo}
							onClick={handleSync}
						>
							{syncing ? "Synchronisation..." : "↻ Synchroniser GitHub"}
						</button>
						<a
							className="btn btn-sm"
							href={ghStatus?.setupUrl || "/api/v1/plugins/github/setup"}
							target="_blank"
							rel="noopener noreferrer"
						>
							Créer la GitHub App (1 clic) ↗
						</a>
						{ghStatus?.installUrl && (
							<a
								className="btn btn-sm"
								href={ghStatus.installUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								+ Installer sur une organisation ↗
							</a>
						)}
						{ghStatus?.appSettingsUrl && (
							<a
								className="btn btn-sm"
								href={ghStatus.appSettingsUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								Réglages App GitHub ↗
							</a>
						)}
					</div>
				</article>

				<article
					className="card-panel"
					style={{ display: "flex", flexDirection: "column", gap: 12 }}
				>
					<div>
						<span className="tag blue">Architecture ouverte (HostPlugin)</span>
						<h3 style={{ margin: "6px 0 0", fontSize: 15.5, color: "var(--text-hi)" }}>
							Autres origines d&apos;intentions &amp; CI
						</h3>
					</div>

					<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						<div className="plugin-row">
							<div>
								<strong style={{ color: "var(--text-hi)" }}>GitHub Issues &amp; PRs</strong>
								<div style={{ fontSize: 11.5, color: "var(--text-3)" }}>
									Origine d&apos;intentions + CI/SCM + Webhooks + Merge serveur
								</div>
							</div>
							<span className="tag green">Actif</span>
						</div>
						<div className="plugin-row">
							<div>
								<strong style={{ color: "var(--text-hi)" }}>GitLab Issues &amp; MRs</strong>
								<div style={{ fontSize: 11.5, color: "var(--text-3)" }}>
									Contrat IntentSourcePlugin + ScmCiPlugin prêt dans @rusuban/protocol
								</div>
							</div>
							<span className="tag">Compatible</span>
						</div>
						<div className="plugin-row">
							<div>
								<strong style={{ color: "var(--text-hi)" }}>Jira / Linear</strong>
								<div style={{ fontSize: 11.5, color: "var(--text-3)" }}>
									Contrat IntentSourcePlugin (tickets → Discovery / Spec)
								</div>
							</div>
							<span className="tag">Compatible</span>
						</div>
					</div>
				</article>
			</section>

			{/* 2. Organisations & Dépôts GitHub (sélection par organisation et par projet) */}
			<section className="card-panel" aria-label="Organisations et dépôts GitHub">
				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 10,
						marginBottom: 12,
					}}
				>
					<div>
						<h3 style={{ margin: 0, fontSize: 15.5, color: "var(--text-hi)" }}>
							Organisations &amp; dépôts GitHub autorisés
						</h3>
						<span style={{ fontSize: 12, color: "var(--text-3)" }}>
							Choisis les organisations sur lesquelles installer la GitHub App, puis active
							uniquement les dépôts que tu veux piloter dans Rusuban.
						</span>
					</div>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
						<button
							type="button"
							className="btn btn-sm"
							disabled={loadingCatalog}
							onClick={() => void loadGitHubInfo()}
						>
							{loadingCatalog ? "Chargement..." : "↻ Rafraîchir"}
						</button>
						{(catalog?.installUrl || ghStatus?.installUrl) && (
							<a
								className="btn btn-primary btn-sm"
								href={catalog?.installUrl || ghStatus?.installUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								+ Installer sur une autre org ↗
							</a>
						)}
					</div>
				</div>

				{catalog?.error && (
					<div className="gate-reason-box fail" style={{ marginBottom: 12 }}>
						<strong>Erreur de lecture du catalogue GitHub</strong>
						<span>{catalog.error}</span>
					</div>
				)}

				{catalog?.authMode !== "github-app" ? (
					<div
						style={{
							padding: 14,
							borderRadius: 10,
							background: "var(--shell)",
							border: "1px solid var(--line)",
							fontSize: 12.5,
							color: "var(--text-2)",
							display: "flex",
							flexDirection: "column",
							gap: 6,
						}}
					>
						<strong style={{ color: "var(--text-hi)" }}>
							En attente des secrets GitHub App sur le Worker
						</strong>
						<span>
							Une fois les 4 secrets scellés (via le workflow CI{" "}
							<code className="mono">Deploy Rusuban Cloud</code> ou{" "}
							<code className="mono">wrangler secret bulk</code>) et l&apos;App passée en mode{" "}
							<strong>Public</strong> sur GitHub pour autoriser tes organisations, toutes tes
							organisations et dépôts sélectionnés apparaîtront ici en 1 clic.
						</span>
					</div>
				) : installations.length === 0 ? (
					<div
						style={{
							padding: 14,
							borderRadius: 10,
							background: "var(--shell)",
							border: "1px solid var(--line)",
							fontSize: 12.5,
							color: "var(--text-2)",
						}}
					>
						Aucune organisation ou compte GitHub n&apos;a encore installé cette GitHub App. Clique
						sur <strong>+ Installer sur une autre org ↗</strong> pour choisir tes organisations et
						les dépôts autorisés.
					</div>
				) : (
					<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
						<div
							style={{
								display: "flex",
								flexWrap: "wrap",
								alignItems: "center",
								justifyContent: "space-between",
								gap: 10,
							}}
						>
							<div className="chip-row">
								<button
									type="button"
									className="chip"
									aria-pressed={selectedOrg === "all"}
									onClick={() => setSelectedOrg("all")}
								>
									Toutes ({installations.length})
								</button>
								{installations.map((inst) => (
									<button
										key={inst.id}
										type="button"
										className="chip"
										aria-pressed={selectedOrg === inst.accountLogin}
										onClick={() => setSelectedOrg(inst.accountLogin)}
									>
										{inst.accountLogin} ({inst.repositories.length})
									</button>
								))}
							</div>
							<input
								type="search"
								value={repoQuery}
								onChange={(e) => setRepoQuery(e.target.value)}
								placeholder="Filtrer un dépôt..."
								aria-label="Filtrer les dépôts GitHub"
								style={{
									minWidth: 200,
									padding: "6px 10px",
									borderRadius: 8,
									border: "1px solid var(--line-hi)",
									background: "var(--shell)",
									color: "var(--text-hi)",
									fontSize: 12.5,
								}}
							/>
						</div>

						{filteredInstallations.map((inst) => {
							const repos = inst.repositories.filter(
								(r) =>
									!normalizedQuery ||
									r.fullName.toLowerCase().includes(normalizedQuery) ||
									r.description.toLowerCase().includes(normalizedQuery),
							);
							return (
								<div
									key={inst.id}
									style={{
										border: "1px solid var(--line)",
										borderRadius: 12,
										padding: 12,
										background: "var(--shell)",
										display: "flex",
										flexDirection: "column",
										gap: 10,
									}}
								>
									<div
										style={{
											display: "flex",
											flexWrap: "wrap",
											alignItems: "center",
											justifyContent: "space-between",
											gap: 8,
										}}
									>
										<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
											<strong style={{ color: "var(--text-hi)", fontSize: 13.5 }}>
												{inst.accountLogin}
											</strong>
											<span className="tag">
												{inst.accountType === "Organization" ? "Organisation" : "Personnel"}
											</span>
											<span className="tag blue">
												{inst.repositorySelection === "all"
													? "Tous les dépôts"
													: "Dépôts sélectionnés"}
											</span>
										</div>
										<a
											className="btn btn-sm"
											href={inst.htmlUrl}
											target="_blank"
											rel="noopener noreferrer"
										>
											Modifier les dépôts autorisés sur GitHub ↗
										</a>
									</div>

									{inst.error && (
										<div style={{ fontSize: 12, color: "var(--red)" }}>{inst.error}</div>
									)}

									{repos.length === 0 ? (
										<div style={{ fontSize: 12, color: "var(--text-3)" }}>
											Aucun dépôt ne correspond au filtre dans {inst.accountLogin}.
										</div>
									) : (
										<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
											{repos.map((repo) => {
												const active = Boolean(repo.registeredProjectId);
												const isBusy = busyRepo === repo.fullName;
												const chosenMode = modeByRepo[repo.fullName] ?? "release-train";
												return (
													<div
														key={repo.id}
														className="plugin-row"
														style={{ alignItems: "center", flexWrap: "wrap", gap: 10 }}
													>
														<div style={{ minWidth: 200, flex: "1 1 240px" }}>
															<div
																style={{
																	display: "flex",
																	alignItems: "center",
																	gap: 6,
																	flexWrap: "wrap",
																}}
															>
																<a
																	href={repo.htmlUrl}
																	target="_blank"
																	rel="noopener noreferrer"
																	className="mono"
																	style={{
																		color: "var(--text-hi)",
																		fontWeight: 600,
																		fontSize: 12.5,
																		textDecoration: "none",
																	}}
																>
																	{repo.fullName}
																</a>
																<span className="tag">{repo.private ? "Privé" : "Public"}</span>
																<span className="tag mono">{repo.defaultBranch}</span>
																{repo.archived && <span className="tag amber">Archivé</span>}
															</div>
															{repo.description && (
																<div
																	style={{
																		fontSize: 11.5,
																		color: "var(--text-3)",
																		marginTop: 2,
																	}}
																>
																	{repo.description}
																</div>
															)}
														</div>

														<div
															style={{
																display: "flex",
																alignItems: "center",
																gap: 6,
																flexWrap: "wrap",
															}}
														>
															{active && repo.registeredProjectId ? (
																<>
																	<span className="tag green mono">
																		Actif · {repo.registeredProjectId}
																	</span>
																	<button
																		type="button"
																		className="btn btn-sm"
																		onClick={() => onSelectProject(repo.registeredProjectId ?? "")}
																	>
																		Ouvrir
																	</button>
																	<button
																		type="button"
																		className="btn btn-sm btn-reject"
																		disabled={isBusy}
																		onClick={() =>
																			void handleRemove(
																				repo.registeredProjectId ?? "",
																				repo.fullName,
																			)
																		}
																	>
																		{isBusy ? "..." : "Retirer"}
																	</button>
																</>
															) : (
																<>
																	<select
																		aria-label={`Mode de workflow pour ${repo.fullName}`}
																		value={chosenMode}
																		onChange={(e) =>
																			setModeByRepo((prev) => ({
																				...prev,
																				[repo.fullName]: e.target.value as WorkflowMode,
																			}))
																		}
																		style={{
																			padding: "5px 8px",
																			borderRadius: 7,
																			border: "1px solid var(--line-hi)",
																			background: "var(--surface)",
																			color: "var(--text-hi)",
																			fontSize: 11.5,
																		}}
																	>
																		<option value="release-train">Release Train</option>
																		<option value="continuous">Continu</option>
																	</select>
																	<button
																		type="button"
																		className="btn btn-primary btn-sm"
																		disabled={isBusy}
																		onClick={() => void handleActivate(repo)}
																	>
																		{isBusy ? "Activation..." : "+ Activer dans Rusuban"}
																	</button>
																</>
															)}
														</div>
													</div>
												);
											})}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</section>

			{/* 3. Mode de workflow + Merge Switch + Import local */}
			<section className="qc-grid-2" aria-label="Mode de workflow et gouvernance">
				<article
					className="card-panel"
					style={{ display: "flex", flexDirection: "column", gap: 10 }}
				>
					<h3 style={{ margin: 0, fontSize: 15, color: "var(--text-hi)" }}>
						Mode de workflow du projet ({project.name})
					</h3>
					<p style={{ margin: 0, fontSize: 12.5, color: "var(--text-3)" }}>
						Choisis comment les intentions aboutissent avant la livraison :
					</p>
					<div className="chip-row">
						<button
							type="button"
							className="chip"
							disabled={savingMode}
							aria-pressed={workflowMode === "release-train"}
							onClick={() => handleMode("release-train")}
						>
							Release Train (Client lourd · Intention → main, puis coupe RC)
						</button>
						<button
							type="button"
							className="chip"
							disabled={savingMode}
							aria-pressed={workflowMode === "continuous"}
							onClick={() => handleMode("continuous")}
						>
							Continu (Web / SaaS · Intention → RC → Livré)
						</button>
					</div>
					<div style={{ fontSize: 12, color: "var(--text-2)" }}>
						{workflowMode === "release-train"
							? "Mode actif : les PRs/bugs mergés terminent en « Mergé (main) ». Le pilier RC & promotion regroupe ensuite les changements pour couper une RC et la promouvoir."
							: "Mode actif : chaque intention suit l'enchaînement complet jusqu'à RC et Delivery."}
					</div>
				</article>

				<article
					className="card-panel"
					style={{ display: "flex", flexDirection: "column", gap: 10 }}
				>
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
						}}
					>
						<h3 style={{ margin: 0, fontSize: 15, color: "var(--text-hi)" }}>
							Merge Switch &amp; Migration locale
						</h3>
						<span className={`tag ${armed ? "green" : "amber"}`}>
							{armed ? "Merges ARMÉS" : "Merges en PAUSE"}
						</span>
					</div>
					<p style={{ margin: 0, fontSize: 12.5, color: "var(--text-3)" }}>
						Les agents ne mergent jamais (FR-091). Le serveur n&apos;exécute un merge que si les 8
						verrous sont verts et que tu armes ce bouton.
					</p>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
						<button
							type="button"
							className={`btn btn-sm ${armed ? "btn-reject" : "btn-approve"}`}
							disabled={togglingSwitch}
							onClick={handleSwitch}
						>
							{armed ? "Mettre les merges en PAUSE" : "Armer les merges serveur"}
						</button>

						<label className="btn btn-sm" style={{ cursor: "pointer" }}>
							{importing ? "Import..." : "Importer judgment.json (Rusuban local)"}
							<input
								type="file"
								accept=".json,application/json"
								onChange={handleFileImport}
								style={{ display: "none" }}
							/>
						</label>
					</div>
					{maintainer && (
						<div className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
							PRs: {maintainer.stats.openPrs} · Issues: {maintainer.stats.openIssues} · Jugements:{" "}
							{maintainer.stats.judgmentsStored} · À prétrier: {maintainer.stats.todoCount}
						</div>
					)}
				</article>
			</section>

			{/* 3b. Curseur de transfert des validations RC (100 % agnostique) */}
			<section className="card-panel" aria-label="Politique de transfert des validations RC">
				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 10,
						marginBottom: 12,
					}}
				>
					<div>
						<h3 style={{ margin: 0, fontSize: 15.5, color: "var(--text-hi)" }}>
							Transfert des validations RC (Smart Carry-Over)
						</h3>
						<span style={{ fontSize: 12, color: "var(--text-3)" }}>
							En RC1, 100 % des scénarios sont toujours vérifiés. Choisis le niveau de transfert dès
							RC2+ pour <strong style={{ color: "var(--text-1)" }}>{project.name}</strong> (web,
							mobile, desktop, API ou CLI).
						</span>
					</div>
					<span className="tag blue mono">
						Mode actif :{" "}
						{policyModeDraft === "strict"
							? "Strict"
							: policyModeDraft === "surgical"
								? "Chirurgical"
								: "Équilibré"}
					</span>
				</div>

				<fieldset className="rc-policy-grid fieldset-reset" aria-label="Curseur de transfert RC">
					{TRANSFER_MODE_OPTIONS.map((opt) => {
						const active = policyModeDraft === opt.id;
						return (
							<button
								key={opt.id}
								type="button"
								aria-pressed={active}
								disabled={savingPolicy}
								className={`rc-policy-card ${active ? "active" : ""}`}
								onClick={() => void handleSaveRcPolicy(opt.id)}
							>
								<div className="rc-policy-card-head">
									<strong>{opt.label}</strong>
									<span className={`tag ${active ? "vermilion" : ""}`}>{opt.badge}</span>
								</div>
								<p>{opt.summary}</p>
							</button>
						);
					})}
				</fieldset>

				<div className="rc-policy-advanced">
					<div className="field">
						<label htmlFor="rc-policy-hops">Limite de reports consécutifs (RC max)</label>
						<input
							id="rc-policy-hops"
							type="number"
							min={0}
							max={20}
							value={policyHopsDraft}
							onChange={(e) => setPolicyHopsDraft(Number(e.target.value))}
						/>
						<span style={{ fontSize: 11, color: "var(--text-3)" }}>
							Au-delà de cette limite, une validation reportée repasse en STALE pour garantir un
							re-test frais.
						</span>
					</div>

					<div className="field">
						<label htmlFor="rc-policy-globals">
							Chemins critiques globaux (1 motif par ligne → ré-invalide 100 %)
						</label>
						<textarea
							id="rc-policy-globals"
							rows={3}
							className="mono"
							placeholder={"Cargo.lock\npackage-lock.json\nDockerfile"}
							value={policyGlobalsDraft}
							onChange={(e) => setPolicyGlobalsDraft(e.target.value)}
						/>
					</div>
				</div>

				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 10,
						marginTop: 12,
					}}
				>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
						<span style={{ fontSize: 11.5, color: "var(--text-3)" }}>
							Cibles &amp; isolation (<code className="mono">parity.config.json</code>) :
						</span>
						{(rcPolicy?.targets ?? []).length > 0 ? (
							(rcPolicy?.targets ?? []).map((t) => {
								const roots = rcPolicy?.targetRoots?.[t] ?? [];
								return (
									<span key={t} className="tag mono" title={roots.join(", ")}>
										{t}
										{roots.length > 0 ? ` → ${roots[0]}` : ""}
									</span>
								);
							})
						) : (
							<span className="tag mono">détection auto au prochain sync</span>
						)}
					</div>

					<button
						type="button"
						className="btn btn-primary btn-sm"
						disabled={savingPolicy}
						onClick={() => void handleSaveRcPolicy()}
					>
						{savingPolicy ? "Enregistrement..." : "Enregistrer la politique RC"}
					</button>
				</div>
			</section>

			{/* 3c. Fournisseur ACP par défaut (Codex / Antigravity agy / Claude / OpenCode) */}
			<section className="card-panel" aria-label="Configuration des agents ACP">
				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 10,
						marginBottom: 12,
					}}
				>
					<div>
						<h3 style={{ margin: 0, fontSize: 15.5, color: "var(--text-hi)" }}>
							Agent ACP par défaut (MCP-native)
						</h3>
						<span style={{ fontSize: 12, color: "var(--text-3)" }}>
							Piloté via MCP (<code className="mono">acp_config_get</code>,{" "}
							<code className="mono">acp_config_set</code>,{" "}
							<code className="mono">acp_run_start</code>) et surchargeable à la volée sur chaque
							intention dans <strong>Workflow</strong>.
						</span>
					</div>
					<span className="tag blue mono">
						Défaut :{" "}
						{ACP_PROVIDER_OPTIONS.find((p) => p.id === acpHarnessDraft)?.label ?? acpHarnessDraft}
					</span>
				</div>

				<fieldset
					className="acp-provider-grid fieldset-reset"
					aria-label="Sélection du harnais ACP"
				>
					{ACP_PROVIDER_OPTIONS.map((opt) => {
						const active = acpHarnessDraft === opt.id;
						const readyRunners = runners.filter(
							(r) => r.status !== "offline" && r.capabilities.includes(opt.cap),
						);
						return (
							<button
								key={opt.id}
								type="button"
								aria-pressed={active}
								disabled={savingAcp}
								className={`rc-policy-card ${active ? "active" : ""}`}
								onClick={() => void handleSaveAcpConfig(opt.id)}
							>
								<div className="rc-policy-card-head">
									<strong>{opt.label}</strong>
									<span className={`tag ${readyRunners.length > 0 ? "green" : ""}`}>
										{readyRunners.length} runner(s)
									</span>
								</div>
								<p>{opt.summary}</p>
								<div className="mono" style={{ fontSize: 10.5, color: "var(--text-3)" }}>
									{opt.cmd}
									{readyRunners.length > 0
										? ` · ${readyRunners.map((r) => r.name).join(", ")}`
										: " · aucun runner en ligne"}
								</div>
							</button>
						);
					})}
				</fieldset>

				<div className="acp-advanced-grid">
					<div className="field">
						<label htmlFor="acp-default-model">Modèle par défaut (optionnel)</label>
						<input
							id="acp-default-model"
							type="text"
							className="mono"
							placeholder="ex: gemini-4-neon, claude-sonnet-4-6, gpt-5-codex"
							value={acpModelDraft}
							onChange={(e) => setAcpModelDraft(e.target.value)}
						/>
						<span style={{ fontSize: 11, color: "var(--text-3)" }}>
							Laisser vide pour utiliser le modèle par défaut du harnais CLI.
						</span>
					</div>

					<div className="acp-role-grid">
						{ACP_ROLES.map((r) => (
							<div key={r.key} className="field">
								<label htmlFor={`acp-role-${r.key}`}>Rôle {r.label}</label>
								<select
									id={`acp-role-${r.key}`}
									value={acpRoleHarnessesDraft[r.key] ?? ""}
									onChange={(e) =>
										setAcpRoleHarnessesDraft((prev) => ({
											...prev,
											[r.key]: e.target.value,
										}))
									}
								>
									<option value="">Hériter ({acpHarnessDraft})</option>
									<option value="codex">Codex</option>
									<option value="antigravity">Antigravity (agy)</option>
									<option value="claude">Claude</option>
									<option value="opencode">OpenCode</option>
								</select>
							</div>
						))}
					</div>
				</div>

				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 10,
						marginTop: 12,
					}}
				>
					<span style={{ fontSize: 11.5, color: "var(--text-3)" }}>
						Fallback auto si absent sur le runner :{" "}
						<code className="mono">
							{(acpConfig?.fallbackOrder ?? ["claude", "codex", "antigravity", "opencode"]).join(
								" → ",
							)}
						</code>
					</span>
					<button
						type="button"
						className="btn btn-primary btn-sm"
						disabled={savingAcp}
						onClick={() => void handleSaveAcpConfig()}
					>
						{savingAcp ? "Enregistrement..." : "Enregistrer la config ACP"}
					</button>
				</div>
			</section>

			{/* 3d. Notifications & Alertes (Discord / ntfy.sh / Slack / Webhook HTTPS) */}
			<NotificationsPanel
				projectId={project.id}
				projectName={project.name}
				demoMode={demoMode}
				onNotify={onNotify}
			/>

			{/* 4. Règles .rusuban/ chargées depuis la branche par défaut */}
			<section className="card-panel" aria-label="Règles .rusuban du dépôt">
				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 8,
						marginBottom: 12,
					}}
				>
					<div>
						<h3 style={{ margin: 0, fontSize: 15, color: "var(--text-hi)" }}>
							Règles du dépôt (<code className="mono">.rusuban/</code> sur{" "}
							<code className="mono">{rules?.ref || project.defaultBranch}</code>)
						</h3>
						<span style={{ fontSize: 12, color: "var(--text-3)" }}>
							Lues uniquement depuis la branche par défaut — une PR qui modifie{" "}
							<code className="mono">.rusuban/</code> ne fusionne jamais seule.
						</span>
					</div>
					{rules?.treeSha ? (
						<span className={`tag ${rules.errors.length === 0 ? "green" : "red"} mono`}>
							tree {rules.treeSha.slice(0, 10)} · {ruleFiles.length} fichier(s)
						</span>
					) : (
						<span className="tag amber">Non synchronisé / Observation seule</span>
					)}
				</div>

				{rules?.errors && rules.errors.length > 0 && (
					<div className="gate-reason-box fail" style={{ marginBottom: 12 }}>
						<strong>Erreurs locks.json (merges bloqués)</strong>
						{rules.errors.map((err) => (
							<span key={err}>{err}</span>
						))}
					</div>
				)}

				{rules?.locks && (
					<div
						style={{
							display: "flex",
							flexWrap: "wrap",
							gap: 8,
							marginBottom: 14,
							padding: 10,
							borderRadius: 10,
							background: "var(--shell)",
							border: "1px solid var(--line)",
						}}
					>
						<span className="tag blue mono">merge: {rules.locks.mergeMethod ?? "rebase"}</span>
						{rules.locks.maxLines && (
							<span className="tag mono">maxLines: {rules.locks.maxLines}</span>
						)}
						{rules.locks.maxFiles && (
							<span className="tag mono">maxFiles: {rules.locks.maxFiles}</span>
						)}
						{(rules.locks.requiredChecks ?? []).map((chk) => (
							<span key={chk} className="tag green mono">
								requis: {chk}
							</span>
						))}
						{(rules.locks.evidence ?? []).length > 0 && (
							<span className="tag vermilion">
								{rules.locks.evidence?.length} zone(s) Evidence → Dossier de preuve 3-OS
							</span>
						)}
					</div>
				)}

				{ruleFiles.length > 0 ? (
					<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
						<div className="chip-row">
							{ruleFiles.map((f) => (
								<button
									key={f.name}
									type="button"
									className="chip mono"
									aria-pressed={activeRuleFile?.name === f.name}
									onClick={() => setSelectedRuleName(f.name)}
								>
									{f.name}
								</button>
							))}
						</div>
						{activeRuleFile && <pre className="rules-preview">{activeRuleFile.text}</pre>}
					</div>
				) : (
					<p style={{ margin: 0, color: "var(--text-3)", fontSize: 12.5 }}>
						Clique sur <strong>↻ Synchroniser GitHub</strong> une fois la GitHub App installée sur{" "}
						<code className="mono">{project.repo || "ton dépôt"}</code> pour charger{" "}
						<code className="mono">.rusuban/rules/*.md</code> et{" "}
						<code className="mono">.rusuban/locks.json</code>.
					</p>
				)}
			</section>
		</div>
	);
}
