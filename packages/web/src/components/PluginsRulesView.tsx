import { useEffect, useState } from "react";
import { fetchGitHubPluginStatus } from "../api/client";
import type {
	GitHubPluginStatus,
	MaintainerOverview,
	ProjectSummary,
	WorkflowMode,
} from "../types/factory";

interface PluginsRulesViewProps {
	project: ProjectSummary;
	maintainer?: MaintainerOverview;
	demoMode: boolean;
	onSyncNow: () => Promise<void>;
	onToggleMergeSwitch: (armed: boolean) => Promise<void>;
	onChangeWorkflowMode: (mode: WorkflowMode) => Promise<void>;
	onImportJudgments: (items: Record<string, unknown>) => Promise<void>;
}

export function PluginsRulesView({
	project,
	maintainer,
	demoMode,
	onSyncNow,
	onToggleMergeSwitch,
	onChangeWorkflowMode,
	onImportJudgments,
}: PluginsRulesViewProps) {
	const [ghStatus, setGhStatus] = useState<GitHubPluginStatus | null>(null);
	const [syncing, setSyncing] = useState(false);
	const [importing, setImporting] = useState(false);
	const [selectedRuleName, setSelectedRuleName] = useState<string>("");
	const [togglingSwitch, setTogglingSwitch] = useState(false);
	const [savingMode, setSavingMode] = useState(false);

	useEffect(() => {
		let cancelled = false;
		void fetchGitHubPluginStatus(demoMode)
			.then((st) => {
				if (!cancelled) setGhStatus(st);
			})
			.catch(() => {
				// handled softly
			});
		return () => {
			cancelled = true;
		};
	}, [demoMode]);

	const rules = maintainer?.rules ?? null;
	const ruleFiles = rules?.files ?? [];
	const activeRuleFile = ruleFiles.find((f) => f.name === selectedRuleName) ?? ruleFiles[0] ?? null;
	const workflowMode: WorkflowMode =
		maintainer?.workflowMode ?? project.workflowMode ?? "release-train";
	const armed = maintainer?.mergeSwitch?.armed === true;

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
								Installer sur mes dépôts ↗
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

			{/* 2. Mode de workflow + Merge Switch + Import local */}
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

			{/* 3. Règles .rusuban/ chargées depuis la branche par défaut */}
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
