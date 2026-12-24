import type { CSSProperties } from "react";
import { useMemo, useState } from "react";
import type { CutRcPayload, GrantWaiverPayload } from "../api/client";
import { PLATFORM_ORDER } from "../data/demoFixtures";
import type {
	CutRcResponse,
	EvidenceBundle,
	ProjectRcPolicy,
	RcCellStatus,
	RcMatrixCell,
	RcPriority,
	RcReleaseCampaign,
	RcScenarioRow,
	RcTransferMode,
	RcVerdict,
	RunnerOs,
} from "../types/factory";

interface RcPromotionViewProps {
	projectRepo: string;
	releases: RcReleaseCampaign[];
	activeReleaseTag: string;
	rcPolicy?: ProjectRcPolicy;
	onSelectRelease: (tag: string) => void;
	onUpdateRcPolicy?: (patch: Partial<ProjectRcPolicy>) => Promise<void>;
	evidenceBundles: EvidenceBundle[];
	onGrantWaiver: (tag: string, payload: GrantWaiverPayload) => Promise<void>;
	onCutRc: (payload: CutRcPayload) => Promise<CutRcResponse>;
	onOpenFullEvidence: (bundleId: string) => void;
}

const PRIORITIES: Array<RcPriority | "ALL"> = ["ALL", "P0", "P1", "P2", "P3"];
const STATUSES: Array<RcCellStatus | "ALL"> = [
	"ALL",
	"PASS",
	"FAIL",
	"CARRIED_OVER",
	"STALE",
	"WAIVED",
	"NOT_RUN",
	"SKIP_ENV",
];

const VERDICT_META: Record<RcVerdict, { title: string; subtitle: string; tagCls: string }> = {
	PROMOTE_READY: {
		title: "PROMOTE_READY",
		subtitle: "Tous les P0 et release-blockers sont verts avec SHA-256 vérifiés.",
		tagCls: "green",
	},
	BLOCKED_CUT_NEXT_RC: {
		title: "BLOCKED_CUT_NEXT_RC",
		subtitle: "Des bloqueurs P0, STALE ou SHA-256 discordants empêchent la promotion.",
		tagCls: "red",
	},
	NEEDS_OWNER_DECISION: {
		title: "NEEDS_OWNER_DECISION",
		subtitle: "P0 verts — des scénarios P1/P2 attendent une décision ou un waiver propriétaire.",
		tagCls: "amber",
	},
};

const STATUS_META: Record<
	RcCellStatus,
	{ label: string; shortLabel: string; icon: string; tagCls: string }
> = {
	PASS: { label: "PASS", shortLabel: "PASS", icon: "✓", tagCls: "green" },
	FAIL: { label: "FAIL", shortLabel: "FAIL", icon: "✕", tagCls: "red" },
	CARRIED_OVER: { label: "Reporté", shortLabel: "Reporté", icon: "↻", tagCls: "blue" },
	STALE: { label: "Stale", shortLabel: "Stale", icon: "⚠", tagCls: "amber" },
	WAIVED: { label: "Waived", shortLabel: "Waived", icon: "⚑", tagCls: "amber" },
	NOT_RUN: { label: "À lancer", shortLabel: "À lancer", icon: "—", tagCls: "" },
	SKIP_ENV: { label: "N/A", shortLabel: "N/A", icon: "·", tagCls: "" },
};

const MODE_LABELS: Record<RcScenarioRow["mode"], { label: string; cls: string }> = {
	static: { label: "État UI", cls: "mode-static" },
	"animated-sequence": { label: "Séquence animée", cls: "mode-seq" },
	measurement: { label: "Mesure", cls: "mode-measure" },
	"human-only": { label: "Humain", cls: "mode-human" },
};

const CHECK_KIND_LABEL: Record<"control" | "action" | "assertion", string> = {
	control: "Contrôle",
	action: "Étape OS",
	assertion: "Assertion",
};

const TARGET_DISPLAY_LABELS: Record<string, string> = {
	macos: "macOS",
	linux: "Linux",
	windows: "Windows",
	ios: "iOS",
	android: "Android",
	web: "Web",
	chromium: "Chromium",
	webkit: "WebKit",
	firefox: "Firefox",
	api: "API",
	cli: "CLI",
};

function formatTargetLabel(target: string): string {
	const key = target.trim().toLowerCase();
	return TARGET_DISPLAY_LABELS[key] ?? target.replace(/^./, (c) => c.toUpperCase());
}

const POLICY_MODE_LABELS: Record<RcTransferMode, { label: string; short: string; tip: string }> = {
	strict: {
		label: "Strict (100 %)",
		short: "Strict",
		tip: "Aucun report : tout est revérifié sur chaque RC et toutes les cibles.",
	},
	balanced: {
		label: "Équilibré",
		short: "Équilibré",
		tip: "RC1 = 100 %. Dès RC2 : rejoue smoke-core, échecs, scénarios touchés + tout leur domaine (isolé par cible).",
	},
	surgical: {
		label: "Chirurgical",
		short: "Chirurgical",
		tip: "RC1 = 100 %. Dès RC2 : rejoue smoke-core, échecs et uniquement les watchPaths exacts (isolé par cible).",
	},
};

const INVALIDATION_LABELS: Record<string, string> = {
	global: "Chemin critique global",
	"watch-path": "WatchPath modifié",
	"domain-blast": "Propagation domaine",
	"hop-limit": "Limite de reports atteinte",
	"policy-strict": "Mode Strict (100 %)",
	"smoke-core": "Smoke-core (toujours frais)",
	"new-series": "Nouvelle série RC1",
};

function suggestNextRcTag(currentTag?: string): string {
	if (!currentTag) return "v0.1.0-rc.1";
	const rcMatch = /^(.*[.\-_]rc[.\-_]?)(\d+)$/i.exec(currentTag);
	if (rcMatch?.[1] && rcMatch[2]) {
		return `${rcMatch[1]}${Number(rcMatch[2]) + 1}`;
	}
	return `${currentTag}-rc.1`;
}

function isCellShaMismatch(cell: RcMatrixCell | null | undefined): boolean {
	if (!cell) return false;
	if (typeof cell.sha256Mismatch === "boolean") return cell.sha256Mismatch;
	if (cell.status === "NOT_RUN" || cell.status === "SKIP_ENV") return false;
	return Boolean(cell.binarySha256) && !cell.sha256Verified;
}

function cellHasExecutedSha(cell: RcMatrixCell | null | undefined): boolean {
	if (!cell) return false;
	if (cell.status === "NOT_RUN" || cell.status === "SKIP_ENV") return false;
	return Boolean(cell.binarySha256?.trim());
}

function summarizeBlockers(reasons: string[]): {
	failures: string[];
	stale: string[];
	notRun: string[];
	other: string[];
} {
	const failures: string[] = [];
	const stale: string[] = [];
	const notRun: string[] = [];
	const other: string[] = [];
	for (const r of reasons) {
		if (/SHA-256|mismatch|failed|FAIL/i.test(r)) {
			failures.push(r);
		} else if (/STALE|invalidated/i.test(r)) {
			stale.push(r);
		} else if (/NOT_RUN|has not run/i.test(r)) {
			notRun.push(r);
		} else {
			other.push(r);
		}
	}
	return { failures, stale, notRun, other };
}

export function RcPromotionView({
	projectRepo,
	releases,
	activeReleaseTag,
	rcPolicy,
	onSelectRelease,
	onUpdateRcPolicy,
	evidenceBundles,
	onGrantWaiver,
	onCutRc,
	onOpenFullEvidence,
}: RcPromotionViewProps) {
	const [priorityFilter, setPriorityFilter] = useState<RcPriority | "ALL">("ALL");
	const [statusFilter, setStatusFilter] = useState<RcCellStatus | "ALL">("ALL");
	const [searchQuery, setSearchQuery] = useState("");
	const [collapsedDomains, setCollapsedDomains] = useState<Record<string, boolean>>({});
	const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
	const [copiedShaTarget, setCopiedShaTarget] = useState<string | null>(null);
	const [switchingPolicy, setSwitchingPolicy] = useState(false);

	const [drawerTarget, setDrawerTarget] = useState<{
		row: RcScenarioRow;
		target: string;
	} | null>(null);
	const [waiverModalOpen, setWaiverModalOpen] = useState(false);
	const [waiverReason, setWaiverReason] = useState("");
	const [waiverExpiryDate, setWaiverExpiryDate] = useState("");
	const [submittingWaiver, setSubmittingWaiver] = useState(false);

	const [cutModalOpen, setCutModalOpen] = useState(false);
	const [cutTag, setCutTag] = useState("");
	const [cutBump, setCutBump] = useState<"patch" | "minor" | "major">("patch");
	const [cutCommitSha, setCutCommitSha] = useState("");
	const [cutPrevTag, setCutPrevTag] = useState("");
	const [cutTransferMode, setCutTransferMode] = useState<"" | RcTransferMode>("");
	const [cutDispatch, setCutDispatch] = useState(true);
	const [cuttingRc, setCuttingRc] = useState(false);
	const [cutResult, setCutResult] = useState<CutRcResponse | null>(null);

	const campaign = releases.find((r) => r.tag === activeReleaseTag) ?? releases[0] ?? null;
	const validRepo = /^[^/\s]+\/[^/\s]+$/.test(projectRepo);
	const promoteUrl = validRepo
		? `https://github.com/${projectRepo}/actions/workflows/promote.yml`
		: "";

	const scenarios = campaign?.scenarios ?? [];
	const activeTargets = useMemo<string[]>(() => {
		if (campaign?.targets && campaign.targets.length > 0) return campaign.targets;
		if (rcPolicy?.targets && rcPolicy.targets.length > 0) return rcPolicy.targets;
		const seen = new Set<string>();
		for (const row of scenarios) {
			for (const key of Object.keys(row.cells ?? {})) seen.add(key);
		}
		return seen.size > 0 ? Array.from(seen) : [...PLATFORM_ORDER];
	}, [campaign?.targets, rcPolicy?.targets, scenarios]);

	const activePolicyMode: RcTransferMode = campaign?.policyMode ?? rcPolicy?.mode ?? "balanced";

	async function handleQuickPolicyMode(mode: RcTransferMode) {
		if (!onUpdateRcPolicy || mode === activePolicyMode) return;
		setSwitchingPolicy(true);
		try {
			await onUpdateRcPolicy({ mode });
		} finally {
			setSwitchingPolicy(false);
		}
	}

	const cellStats = useMemo(() => {
		const counts: Record<RcCellStatus, number> = {
			PASS: 0,
			FAIL: 0,
			CARRIED_OVER: 0,
			STALE: 0,
			WAIVED: 0,
			NOT_RUN: 0,
			SKIP_ENV: 0,
		};
		let totalCells = 0;
		let totalChecks = 0;
		const priorityCounts: Record<RcPriority, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };

		for (const row of scenarios) {
			priorityCounts[row.priority] = (priorityCounts[row.priority] ?? 0) + 1;
			totalChecks += row.checks?.length ?? 0;
			for (const target of activeTargets) {
				const st = row.cells?.[target]?.status ?? "NOT_RUN";
				counts[st] = (counts[st] ?? 0) + 1;
				if (st !== "SKIP_ENV") totalCells += 1;
			}
		}
		const greenCells = counts.PASS + counts.CARRIED_OVER + counts.WAIVED;
		const pct = totalCells > 0 ? Math.round((greenCells / totalCells) * 100) : 0;
		return { counts, totalCells, greenCells, pct, totalChecks, priorityCounts };
	}, [scenarios, activeTargets]);

	const filteredScenarios = useMemo(() => {
		const q = searchQuery.trim().toLowerCase();
		return scenarios.filter((row) => {
			if (priorityFilter !== "ALL" && row.priority !== priorityFilter) {
				return false;
			}
			if (statusFilter !== "ALL") {
				const hasStatus = activeTargets.some((t) => row.cells?.[t]?.status === statusFilter);
				if (!hasStatus) return false;
			}
			if (q) {
				const inMeta =
					row.id.toLowerCase().includes(q) ||
					row.title.toLowerCase().includes(q) ||
					row.domain.toLowerCase().includes(q) ||
					row.gate.toLowerCase().includes(q);
				const inPaths = (row.watchPaths ?? []).some((p) => p.toLowerCase().includes(q));
				const inChecks = (row.checks ?? []).some(
					(ch) =>
						ch.id.toLowerCase().includes(q) ||
						ch.label.toLowerCase().includes(q) ||
						(ch.detail?.toLowerCase().includes(q) ?? false),
				);
				if (!inMeta && !inPaths && !inChecks) return false;
			}
			return true;
		});
	}, [scenarios, activeTargets, priorityFilter, statusFilter, searchQuery]);

	const grouped = useMemo(() => {
		const prioRank: Record<RcPriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
		const map = new Map<string, RcScenarioRow[]>();
		for (const row of filteredScenarios) {
			const list = map.get(row.domain) ?? [];
			list.push(row);
			map.set(row.domain, list);
		}
		for (const list of map.values()) {
			list.sort((a, b) => {
				const pr = (prioRank[a.priority] ?? 9) - (prioRank[b.priority] ?? 9);
				if (pr !== 0) return pr;
				return a.id.localeCompare(b.id, undefined, { numeric: true, sensitivity: "base" });
			});
		}
		return Array.from(map.entries());
	}, [filteredScenarios]);

	const allDomainsCollapsed =
		grouped.length > 0 && grouped.every(([domain]) => Boolean(collapsedDomains[domain]));

	function toggleAllDomains() {
		if (allDomainsCollapsed) {
			setCollapsedDomains({});
		} else {
			const next: Record<string, boolean> = {};
			for (const [domain] of grouped) next[domain] = true;
			setCollapsedDomains(next);
		}
	}

	function toggleDomain(domain: string) {
		setCollapsedDomains((prev) => ({ ...prev, [domain]: !prev[domain] }));
	}

	function toggleRowExpanded(rowId: string) {
		setExpandedRows((prev) => ({ ...prev, [rowId]: !prev[rowId] }));
	}

	function copySha(target: string, sha: string) {
		if (!sha || typeof navigator === "undefined" || !navigator.clipboard) return;
		navigator.clipboard.writeText(sha).catch(() => {});
		setCopiedShaTarget(target);
		setTimeout(() => setCopiedShaTarget((cur) => (cur === target ? null : cur)), 1500);
	}

	function openCutModal() {
		setCutTag(suggestNextRcTag(campaign?.tag));
		setCutPrevTag(campaign?.tag ?? "");
		setCutCommitSha("");
		setCutTransferMode("");
		setCutResult(null);
		setCutModalOpen(true);
	}

	async function handleSubmitCutRc(e: React.FormEvent) {
		e.preventDefault();
		if (!cutTag.trim()) return;
		setCuttingRc(true);
		try {
			const res = await onCutRc({
				tag: cutTag.trim(),
				bump: cutBump,
				commitSha: cutCommitSha.trim() || undefined,
				prevTag: cutPrevTag.trim() || undefined,
				transferMode: cutTransferMode || undefined,
				dispatchWorkflow: cutDispatch,
			});
			setCutResult(res);
		} finally {
			setCuttingRc(false);
		}
	}

	const cutModal = cutModalOpen ? (
		<div
			className="modal-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label="Couper une Release Candidate"
		>
			<div className="modal-card">
				<div className="modal-head">
					<h2>Couper une Release Candidate (RC)</h2>
					<button type="button" className="btn btn-sm" onClick={() => setCutModalOpen(false)}>
						Fermer
					</button>
				</div>

				<p style={{ margin: 0, color: "var(--text-3)", fontSize: 12.5 }}>
					Initialise la campagne RC dans Rusuban Cloud (avec Smart Carry-Over depuis la RC
					précédente) et déclenche <code className="mono">prerelease.yml</code> sur GitHub si un
					token GitHub est configuré.
				</p>

				<form
					onSubmit={handleSubmitCutRc}
					style={{ display: "flex", flexDirection: "column", gap: 12 }}
				>
					<div className="form-grid">
						<div className="field">
							<label htmlFor="cut-rc-tag">Tag RC</label>
							<input
								id="cut-rc-tag"
								type="text"
								required
								placeholder="ex: v3.0.0-rc.7"
								value={cutTag}
								onChange={(e) => setCutTag(e.target.value)}
							/>
						</div>
						<div className="field">
							<label htmlFor="cut-rc-bump">Bump SemVer</label>
							<select
								id="cut-rc-bump"
								value={cutBump}
								onChange={(e) => setCutBump(e.target.value as "patch" | "minor" | "major")}
							>
								<option value="patch">patch</option>
								<option value="minor">minor</option>
								<option value="major">major</option>
							</select>
						</div>
					</div>

					<div className="form-grid">
						<div className="field">
							<label htmlFor="cut-rc-prev">RC précédente (Smart Carry-Over)</label>
							<input
								id="cut-rc-prev"
								type="text"
								placeholder="optionnel, ex: v3.0.0-rc.6"
								value={cutPrevTag}
								onChange={(e) => setCutPrevTag(e.target.value)}
							/>
						</div>
						<div className="field">
							<label htmlFor="cut-rc-sha">Commit SHA (optionnel)</label>
							<input
								id="cut-rc-sha"
								type="text"
								placeholder="auto depuis CI si vide"
								value={cutCommitSha}
								onChange={(e) => setCutCommitSha(e.target.value)}
							/>
						</div>
					</div>

					<div className="field">
						<label htmlFor="cut-rc-policy">Politique de transfert pour cette RC</label>
						<select
							id="cut-rc-policy"
							value={cutTransferMode}
							onChange={(e) => setCutTransferMode(e.target.value as "" | RcTransferMode)}
						>
							<option value="">
								Défaut du projet ({POLICY_MODE_LABELS[rcPolicy?.mode ?? "balanced"].label})
							</option>
							<option value="strict">Strict (100 % — tout revérifier)</option>
							<option value="balanced">Équilibré (watchPaths + domaine, isolé par cible)</option>
							<option value="surgical">Chirurgical (watchPaths exacts uniquement)</option>
						</select>
					</div>

					<label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
						<input
							type="checkbox"
							checked={cutDispatch}
							onChange={(e) => setCutDispatch(e.target.checked)}
						/>
						<span>Déclencher le workflow GitHub prerelease.yml si disponible</span>
					</label>

					<div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
						<button type="button" className="btn" onClick={() => setCutModalOpen(false)}>
							Annuler
						</button>
						<button
							type="submit"
							className="btn btn-primary"
							disabled={cuttingRc || !cutTag.trim()}
						>
							{cuttingRc ? "Création..." : "Initialiser la RC"}
						</button>
					</div>
				</form>

				{cutResult && (
					<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
						<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
							<span className="tag green mono">Campagne {cutResult.campaign.tag} prête</span>
							{cutResult.workflowDispatched ? (
								<span className="tag green">prerelease.yml déclenché sur GitHub</span>
							) : (
								<span className="tag amber">Déclenchement GitHub manuel / CLI</span>
							)}
						</div>
						<div className="cmd-box">{cutResult.ghCommand}</div>
						<div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
							{cutResult.githubWorkflowUrl && (
								<a
									className="btn btn-primary btn-sm"
									href={cutResult.githubWorkflowUrl}
									target="_blank"
									rel="noopener noreferrer"
								>
									Ouvrir prerelease.yml sur GitHub ↗
								</a>
							)}
						</div>
					</div>
				)}
			</div>
		</div>
	) : null;

	if (!campaign) {
		return (
			<div>
				<div className="empty-state">
					<strong>Aucune campagne Release Candidate pour ce projet</strong>
					<p>
						Coupez votre première RC ici (ou via l&apos;outil MCP{" "}
						<code className="mono">rc_cut</code>) pour démarrer la matrice multi-OS et suivre le
						verdict de promotion.
					</p>
					<button type="button" className="btn btn-primary" onClick={openCutModal}>
						+ Couper une RC
					</button>
				</div>
				{cutModal}
			</div>
		);
	}

	const verdictMeta = VERDICT_META[campaign.verdict];
	const blockerGroups = summarizeBlockers(campaign.blockingReasons ?? []);
	const hasAnyExpectedSha = activeTargets.some((t) => Boolean(campaign.expectedSha256?.[t]));

	const activeDrawerCell: RcMatrixCell | null = drawerTarget
		? (scenarios.find((s) => s.id === drawerTarget.row.id)?.cells?.[drawerTarget.target] ??
			drawerTarget.row.cells?.[drawerTarget.target] ??
			null)
		: null;

	const activeBundle = activeDrawerCell?.evidenceBundleId
		? (evidenceBundles.find(
				(b) =>
					b.id === activeDrawerCell.evidenceBundleId ||
					b.sourceBundleIds?.includes(activeDrawerCell.evidenceBundleId ?? ""),
			) ?? null)
		: null;
	const activePlatformEvidence =
		activeBundle && drawerTarget
			? (activeBundle.platforms?.[drawerTarget.target as RunnerOs] ?? null)
			: null;

	const activeShaMismatch = isCellShaMismatch(activeDrawerCell);
	const canGrantWaiver =
		drawerTarget !== null &&
		!activeShaMismatch &&
		(drawerTarget.row.priority === "P1" || drawerTarget.row.priority === "P2") &&
		drawerTarget.row.gate !== "smoke-core" &&
		drawerTarget.row.gate !== "release-blocker";

	async function handleSubmitWaiver(e: React.FormEvent) {
		e.preventDefault();
		if (!campaign || !drawerTarget || !waiverReason.trim()) return;
		setSubmittingWaiver(true);
		try {
			const trimmedDate = waiverExpiryDate.trim();
			const expiresAt = trimmedDate ? `${trimmedDate}T23:59:59Z` : undefined;
			await onGrantWaiver(campaign.tag, {
				scenarioId: drawerTarget.row.id,
				platform: drawerTarget.target,
				reason: waiverReason.trim(),
				expiresAt,
			});
			setWaiverModalOpen(false);
			setWaiverReason("");
			setWaiverExpiryDate("");
		} finally {
			setSubmittingWaiver(false);
		}
	}

	const totalDenom = Math.max(cellStats.totalCells, 1);
	const pctPass = (cellStats.counts.PASS / totalDenom) * 100;
	const pctCarry = (cellStats.counts.CARRIED_OVER / totalDenom) * 100;
	const pctWaived = (cellStats.counts.WAIVED / totalDenom) * 100;
	const pctStale = (cellStats.counts.STALE / totalDenom) * 100;
	const pctFail = (cellStats.counts.FAIL / totalDenom) * 100;

	const gridStyle = { "--rc-target-count": activeTargets.length } as CSSProperties;

	return (
		<div className="rc-view" style={gridStyle}>
			{/* Top Release Bar */}
			<div className="rc-top-bar">
				<div className="rc-release-picker-group">
					<label htmlFor="rc-release-select" className="rc-picker-label">
						Release Candidate :
					</label>
					<select
						id="rc-release-select"
						className="rc-release-select"
						value={campaign.tag}
						onChange={(e) => {
							setDrawerTarget(null);
							onSelectRelease(e.target.value);
						}}
					>
						{releases.map((rel) => (
							<option key={rel.tag} value={rel.tag}>
								{rel.tag} ({rel.verdict})
							</option>
						))}
					</select>
					{campaign.commitSha && (
						<span className="tag mono" title={campaign.commitSha}>
							commit {campaign.commitSha.slice(0, 10)}
						</span>
					)}
					{(campaign.changedFilesCount ?? 0) > 0 && (
						<span className="tag mono">{campaign.changedFilesCount} fichiers modifiés</span>
					)}
				</div>

				<div className="rc-top-actions">
					{onUpdateRcPolicy ? (
						<fieldset
							className="rc-policy-inline fieldset-reset"
							aria-label="Curseur de transfert des validations"
						>
							{(["strict", "balanced", "surgical"] as const).map((m) => (
								<button
									key={m}
									type="button"
									className="chip"
									disabled={switchingPolicy}
									aria-pressed={activePolicyMode === m}
									title={POLICY_MODE_LABELS[m].tip}
									onClick={() => void handleQuickPolicyMode(m)}
								>
									{POLICY_MODE_LABELS[m].short}
								</button>
							))}
						</fieldset>
					) : (
						<span className="tag blue mono" title={POLICY_MODE_LABELS[activePolicyMode].tip}>
							Transfert : {POLICY_MODE_LABELS[activePolicyMode].short}
						</span>
					)}
					{campaign.githubIssueNumber > 0 && campaign.githubIssueUrl ? (
						<a
							className="btn btn-sm"
							href={campaign.githubIssueUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							Issue Qualification GitHub #{campaign.githubIssueNumber} ↗
						</a>
					) : campaign.githubIssueUrl ? (
						<a
							className="btn btn-sm"
							href={campaign.githubIssueUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							Release GitHub ↗
						</a>
					) : null}
					{campaign.verdict === "PROMOTE_READY" && promoteUrl && (
						<a
							className="btn btn-approve btn-sm"
							href={promoteUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							Promouvoir sur GitHub ↗
						</a>
					)}
					<button type="button" className="btn btn-primary btn-sm" onClick={openCutModal}>
						+ Couper une RC
					</button>
				</div>
			</div>

			{/* Executive Verdict & Progress Card */}
			<section
				className={`rc-verdict-card ${campaign.verdict}`}
				role="status"
				aria-label={`Verdict RC : ${campaign.verdict}`}
			>
				<div className="rc-verdict-top">
					<div className="rc-verdict-headline">
						<div className="rc-verdict-title-row">
							<span className={`tag ${verdictMeta.tagCls} mono rc-verdict-pill`}>
								{verdictMeta.title}
							</span>
							<strong className="rc-verdict-sub">{verdictMeta.subtitle}</strong>
						</div>

						<div className="rc-progress-wrap">
							<div className="rc-progress-track" aria-hidden="true">
								{pctPass > 0 && (
									<div className="rc-progress-seg seg-pass" style={{ width: `${pctPass}%` }} />
								)}
								{pctCarry > 0 && (
									<div className="rc-progress-seg seg-carry" style={{ width: `${pctCarry}%` }} />
								)}
								{pctWaived > 0 && (
									<div className="rc-progress-seg seg-waived" style={{ width: `${pctWaived}%` }} />
								)}
								{pctStale > 0 && (
									<div className="rc-progress-seg seg-stale" style={{ width: `${pctStale}%` }} />
								)}
								{pctFail > 0 && (
									<div className="rc-progress-seg seg-fail" style={{ width: `${pctFail}%` }} />
								)}
							</div>
							<div className="rc-progress-caption mono">
								<span>
									<strong>{cellStats.pct}%</strong> qualifié ({cellStats.greenCells}/
									{cellStats.totalCells} cellules)
								</span>
								<span>
									{scenarios.length} scénarios
									{cellStats.totalChecks > 0 ? ` · ${cellStats.totalChecks} sous-checks` : ""}
								</span>
							</div>
						</div>
					</div>

					<div className="rc-kpi-strip mono">
						<div className="rc-kpi-tile kpi-green">
							<span className="rc-kpi-label">P0</span>
							<span className="rc-kpi-value">
								{campaign.counts?.p0Passed ?? 0}/{campaign.counts?.p0Total ?? 0}
							</span>
						</div>
						<div className="rc-kpi-tile kpi-blue">
							<span className="rc-kpi-label">Reportés</span>
							<span className="rc-kpi-value">{campaign.counts?.carriedOver ?? 0}</span>
						</div>
						<div className="rc-kpi-tile kpi-amber">
							<span className="rc-kpi-label">Stale</span>
							<span className="rc-kpi-value">{campaign.counts?.stale ?? 0}</span>
						</div>
						<div className="rc-kpi-tile kpi-amber">
							<span className="rc-kpi-label">Waivers</span>
							<span className="rc-kpi-value">{campaign.counts?.waived ?? 0}</span>
						</div>
						<div className="rc-kpi-tile kpi-red">
							<span className="rc-kpi-label">Échecs</span>
							<span className="rc-kpi-value">{campaign.counts?.failed ?? 0}</span>
						</div>
						<div className="rc-kpi-tile kpi-muted">
							<span className="rc-kpi-label">À lancer</span>
							<span className="rc-kpi-value">{cellStats.counts.NOT_RUN}</span>
						</div>
					</div>
				</div>

				{/* Expected Artifact Identity Strip (platform-agnostic) */}
				{hasAnyExpectedSha && (
					<div className="rc-sha-strip">
						<span className="rc-sha-strip-label">Empreintes attendues (SHA-256) :</span>
						<div className="rc-sha-pills">
							{activeTargets.map((target) => {
								const sha = campaign.expectedSha256?.[target] ?? "";
								const label = formatTargetLabel(target);
								return (
									<button
										key={target}
										type="button"
										className={`rc-sha-pill mono ${sha ? "has-sha" : "no-sha"}`}
										title={sha || `Aucun artefact ${label} détecté`}
										onClick={() => copySha(target, sha)}
										disabled={!sha}
									>
										<span className="rc-sha-os">{label}</span>
										<span>
											{copiedShaTarget === target
												? "Copié ✓"
												: sha
													? `${sha.slice(0, 12)}…`
													: "En attente"}
										</span>
									</button>
								);
							})}
						</div>
					</div>
				)}

				{(campaign.globalInvalidatedBy ?? []).length > 0 && (
					<div className="rc-global-inval-banner mono">
						<span className="tag amber">Invalidation globale (100 %)</span>
						<span>
							Chemin(s) critique(s) modifié(s) :{" "}
							{(campaign.globalInvalidatedBy ?? []).slice(0, 4).join(", ")}
						</span>
					</div>
				)}

				{/* Collapsible Blockers Summary (never floods the page with 84 raw lines) */}
				{(campaign.blockingReasons ?? []).length > 0 && (
					<details className="rc-blockers-details" open={campaign.blockingReasons.length <= 3}>
						<summary className="rc-blockers-summary">
							<span className="rc-blockers-count mono">
								{campaign.blockingReasons.length} bloqueur
								{campaign.blockingReasons.length > 1 ? "s" : ""}
							</span>
							<span className="rc-blockers-breakdown">
								{blockerGroups.failures.length > 0 && (
									<span className="tag red mono">{blockerGroups.failures.length} échec / SHA</span>
								)}
								{blockerGroups.stale.length > 0 && (
									<span className="tag amber mono">{blockerGroups.stale.length} stale</span>
								)}
								{blockerGroups.notRun.length > 0 && (
									<span className="tag mono">{blockerGroups.notRun.length} P0 à exécuter</span>
								)}
								{blockerGroups.other.length > 0 && (
									<span className="tag amber mono">{blockerGroups.other.length} autre</span>
								)}
							</span>
							<span className="rc-blockers-hint">Voir le détail ▾</span>
						</summary>
						<div className="rc-blockers-body">
							{blockerGroups.failures.length > 0 && (
								<div className="rc-blocker-group">
									<strong className="rc-blocker-group-title is-red">
										Échecs &amp; SHA-256 ({blockerGroups.failures.length})
									</strong>
									<ul>
										{blockerGroups.failures.map((r) => (
											<li key={r}>{r}</li>
										))}
									</ul>
								</div>
							)}
							{blockerGroups.stale.length > 0 && (
								<div className="rc-blocker-group">
									<strong className="rc-blocker-group-title is-amber">
										Invalidés par le diff ({blockerGroups.stale.length})
									</strong>
									<ul>
										{blockerGroups.stale.map((r) => (
											<li key={r}>{r}</li>
										))}
									</ul>
								</div>
							)}
							{blockerGroups.notRun.length > 0 && (
								<div className="rc-blocker-group">
									<strong className="rc-blocker-group-title">
										Scénarios P0 en attente ({blockerGroups.notRun.length})
									</strong>
									<ul className="rc-blocker-cols">
										{blockerGroups.notRun.map((r) => (
											<li key={r}>{r}</li>
										))}
									</ul>
								</div>
							)}
							{blockerGroups.other.length > 0 && (
								<div className="rc-blocker-group">
									<strong className="rc-blocker-group-title">
										Autres ({blockerGroups.other.length})
									</strong>
									<ul>
										{blockerGroups.other.map((r) => (
											<li key={r}>{r}</li>
										))}
									</ul>
								</div>
							)}
						</div>
					</details>
				)}
			</section>

			{scenarios.length === 0 ? (
				<div className="empty-state">
					<strong>Aucun scénario enregistré dans le catalogue de cette RC</strong>
					<p>
						Soumettez les preuves 3-OS depuis vos runners ou synchronisez le catalogue{" "}
						<code className="mono">parity/</code> du dépôt pour remplir la matrice de qualification
						de <code className="mono">{campaign.tag}</code>.
					</p>
				</div>
			) : (
				<>
					{/* Search & Filter Toolbar */}
					<div className="rc-toolbar">
						<div className="rc-toolbar-left">
							<input
								type="search"
								className="rc-search-input"
								aria-label="Rechercher dans la matrice"
								placeholder="Rechercher ID, scénario ou chemin…"
								value={searchQuery}
								onChange={(e) => setSearchQuery(e.target.value)}
							/>

							<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par priorité">
								{PRIORITIES.map((prio) => (
									<button
										key={prio}
										type="button"
										className="chip"
										aria-label={prio === "ALL" ? "Toutes priorités" : prio}
										aria-pressed={priorityFilter === prio}
										onClick={() => setPriorityFilter(prio)}
									>
										{prio === "ALL" ? "Toutes" : prio}
										{prio !== "ALL" && cellStats.priorityCounts[prio] > 0 && (
											<span className="rc-chip-count">{cellStats.priorityCounts[prio]}</span>
										)}
									</button>
								))}
							</fieldset>
						</div>

						<div className="rc-toolbar-right">
							<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par statut">
								{STATUSES.map((st) => {
									const count = st === "ALL" ? cellStats.totalCells : cellStats.counts[st];
									if (st !== "ALL" && count === 0 && statusFilter !== st) return null;
									return (
										<button
											key={st}
											type="button"
											className="chip"
											aria-label={st === "ALL" ? "Tous statuts" : st}
											aria-pressed={statusFilter === st}
											onClick={() => setStatusFilter(st)}
										>
											{st === "ALL" ? "Tous statuts" : STATUS_META[st].shortLabel}
											{st !== "ALL" && <span className="rc-chip-count">{count}</span>}
										</button>
									);
								})}
							</fieldset>

							{grouped.length > 1 && (
								<button type="button" className="btn btn-sm" onClick={toggleAllDomains}>
									{allDomainsCollapsed ? "Tout déplier" : "Tout replier"}
								</button>
							)}
						</div>
					</div>

					{/* Unified Aligned Header */}
					{grouped.length === 0 ? (
						<div className="empty-state">
							<strong>Aucun scénario ne correspond aux filtres</strong>
							<p>Réinitialisez la recherche ou les filtres de priorité / statut.</p>
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => {
									setPriorityFilter("ALL");
									setStatusFilter("ALL");
									setSearchQuery("");
								}}
							>
								Réinitialiser les filtres
							</button>
						</div>
					) : (
						<div className="rc-matrix-stack">
							<div className="rc-grid-header" aria-hidden="true">
								<div>Scénario &amp; sous-checks</div>
								<div>Priorité / Gate</div>
								{activeTargets.map((target) => (
									<div key={target} className="rc-grid-os-head">
										{formatTargetLabel(target)}
									</div>
								))}
							</div>

							{grouped.map(([domain, rows]) => {
								const isCollapsed = Boolean(collapsedDomains[domain]);
								let domGreen = 0;
								let domTotal = 0;
								let domFail = 0;
								let domChecks = 0;
								for (const row of rows) {
									domChecks += row.checks?.length ?? 0;
									for (const target of activeTargets) {
										const st = row.cells?.[target]?.status ?? "NOT_RUN";
										if (st === "SKIP_ENV") continue;
										domTotal += 1;
										if (st === "PASS" || st === "CARRIED_OVER" || st === "WAIVED") {
											domGreen += 1;
										} else if (st === "FAIL") {
											domFail += 1;
										}
									}
								}
								const domBadgeCls =
									domFail > 0 ? "red" : domTotal > 0 && domGreen === domTotal ? "green" : "";

								return (
									<section key={domain} className="rc-domain-card">
										<button
											type="button"
											className="rc-domain-head"
											aria-expanded={!isCollapsed}
											onClick={() => toggleDomain(domain)}
										>
											<div className="rc-domain-head-left">
												<span className="rc-chevron">{isCollapsed ? "▸" : "▾"}</span>
												<h3 className="rc-domain-title">{domain}</h3>
												<span className="rc-domain-meta mono">
													{rows.length} scénario{rows.length > 1 ? "s" : ""}
													{domChecks > 0 ? ` · ${domChecks} sous-checks` : ""}
												</span>
											</div>
											<div className="rc-domain-head-right mono">
												{domFail > 0 && (
													<span className="tag red">
														{domFail} échec{domFail > 1 ? "s" : ""}
													</span>
												)}
												<span className={`tag ${domBadgeCls}`}>
													{domGreen}/{domTotal} ✓
												</span>
											</div>
										</button>

										{!isCollapsed && (
											<div className="rc-domain-rows">
												{rows.map((row) => {
													const checks = row.checks ?? [];
													const watchPaths = row.watchPaths ?? [];
													const exceptions = row.platformExceptions ?? [];
													const hasDetails =
														checks.length > 0 || watchPaths.length > 0 || exceptions.length > 0;
													const isExpanded = Boolean(expandedRows[row.id]);
													const modeMeta = MODE_LABELS[row.mode] ?? MODE_LABELS.static;

													return (
														<div key={row.id} className="rc-row-wrap">
															<div className="rc-grid-row">
																{/* Scenario Title & Metadata */}
																<div className="rc-scenario-cell">
																	<div className="rc-scenario-title-line">
																		{hasDetails ? (
																			<button
																				type="button"
																				className="rc-expand-btn"
																				aria-expanded={isExpanded}
																				aria-label={`Détails du scénario ${row.id}`}
																				onClick={() => toggleRowExpanded(row.id)}
																			>
																				{isExpanded ? "▾" : "▸"}
																			</button>
																		) : (
																			<span className="rc-expand-spacer" aria-hidden="true" />
																		)}
																		<div className="rc-scenario-text">
																			<strong className="rc-scenario-title">{row.title}</strong>
																			<div className="rc-scenario-sub mono">
																				<span className="rc-id-pill">{row.id}</span>
																				<span className={`rc-mode-pill ${modeMeta.cls}`}>
																					{modeMeta.label}
																				</span>
																				{checks.length > 0 && (
																					<button
																						type="button"
																						className="rc-checks-pill"
																						onClick={() => toggleRowExpanded(row.id)}
																					>
																						{checks.length} sous-check
																						{checks.length > 1 ? "s" : ""}
																					</button>
																				)}
																				{watchPaths.length > 0 && (
																					<span
																						className="rc-watch-count"
																						title={watchPaths.join("\n")}
																					>
																						{watchPaths.length} watchPath
																						{watchPaths.length > 1 ? "s" : ""}
																					</span>
																				)}
																			</div>
																		</div>
																	</div>
																</div>

																{/* Priority & Gate */}
																<div className="rc-prio-cell">
																	<span
																		className={`tag ${row.priority === "P0" ? "red" : row.priority === "P1" ? "amber" : "blue"} mono`}
																	>
																		{row.priority}
																	</span>
																	<span className="rc-gate-label mono">{row.gate}</span>
																</div>

																{/* Dynamic Target Cells */}
																<div className="rc-os-cells">
																	{activeTargets.map((target) => {
																		const cell = row.cells?.[target];
																		const targetLabel = formatTargetLabel(target);
																		if (!cell) {
																			return (
																				<div key={target} className="rc-os-cell">
																					<div className="rc-cell-empty mono">
																						<span className="rc-cell-os-label">{targetLabel}</span>
																						<span>— À lancer</span>
																					</div>
																				</div>
																			);
																		}
																		const meta = STATUS_META[cell.status];
																		const isDimmed =
																			statusFilter !== "ALL" && cell.status !== statusFilter;
																		const showSha = cellHasExecutedSha(cell);
																		const shaBad = isCellShaMismatch(cell);
																		const showInlineSummary =
																			cell.status === "FAIL" ||
																			cell.status === "STALE" ||
																			cell.status === "WAIVED";

																		return (
																			<div
																				key={target}
																				className="rc-os-cell"
																				style={{ opacity: isDimmed ? 0.3 : 1 }}
																			>
																				<button
																					type="button"
																					className={`rc-cell-pill ${cell.status}`}
																					title={`${targetLabel} · ${cell.status} — ${cell.summary}`}
																					onClick={() => setDrawerTarget({ row, target })}
																				>
																					<span className="rc-cell-os-label mono">
																						{targetLabel}
																					</span>
																					<div className="rc-cell-pill-top">
																						<span className="rc-cell-status mono">
																							<span className="rc-cell-icon" aria-hidden="true">
																								{meta.icon}
																							</span>
																							{meta.shortLabel}
																						</span>
																						{showSha && (
																							<span
																								className={`rc-cell-sha mono ${shaBad ? "bad" : "ok"}`}
																								title={
																									shaBad
																										? "SHA-256 artefact discordant !"
																										: `SHA-256 vérifié (${cell.binarySha256.slice(0, 10)})`
																								}
																							>
																								{shaBad ? "SHA✕" : "SHA✓"}
																							</span>
																						)}
																						{cell.status === "CARRIED_OVER" &&
																							cell.carriedOverFrom && (
																								<span className="rc-cell-carry mono">
																									{cell.carriedOverFrom.replace(/^.*-/, "")}
																									{typeof cell.carryOverHops === "number" &&
																									cell.carryOverHops > 0
																										? ` · ×${cell.carryOverHops}`
																										: ""}
																								</span>
																							)}
																						{cell.status === "PASS" && cell.durationSec > 0 && (
																							<span className="rc-cell-dur mono">
																								{cell.durationSec.toFixed(0)}s
																							</span>
																						)}
																					</div>
																					{showInlineSummary && cell.summary && (
																						<span className="rc-cell-detail">{cell.summary}</span>
																					)}
																				</button>
																			</div>
																		);
																	})}
																</div>
															</div>

															{/* Expandable Sub-Checks & WatchPaths Details */}
															{isExpanded && hasDetails && (
																<div className="rc-row-details">
																	{checks.length > 0 && (
																		<div className="rc-details-section">
																			<div className="rc-details-heading">
																				Sous-checks déclaratifs ({checks.length})
																			</div>
																			<ol className="rc-checks-list">
																				{checks.map((ch) => (
																					<li key={`${row.id}-${ch.id}`} className="rc-check-item">
																						<div className="rc-check-head">
																							<span
																								className={`rc-check-kind kind-${ch.kind} mono`}
																							>
																								{CHECK_KIND_LABEL[ch.kind]}
																							</span>
																							<span className="rc-check-label">{ch.label}</span>
																						</div>
																						{ch.detail && (
																							<span className="rc-check-detail">{ch.detail}</span>
																						)}
																					</li>
																				))}
																			</ol>
																		</div>
																	)}

																	{watchPaths.length > 0 && (
																		<div className="rc-details-section">
																			<div className="rc-details-heading">
																				Chemins surveillés (Smart Carry-Over)
																			</div>
																			<div className="rc-watch-chips mono">
																				{watchPaths.map((wp) => (
																					<span key={wp} className="rc-watch-chip">
																						{wp}
																					</span>
																				))}
																			</div>
																		</div>
																	)}

																	{exceptions.length > 0 && (
																		<div className="rc-details-section">
																			<div className="rc-details-heading">
																				Exceptions plateforme
																			</div>
																			<div className="rc-exception-list">
																				{exceptions.map((ex) => (
																					<div
																						key={`${ex.platform}-${ex.reason}`}
																						className="rc-exception-item"
																					>
																						<span className="tag amber mono">{ex.platform}</span>
																						<span>{ex.reason}</span>
																					</div>
																				))}
																			</div>
																		</div>
																	)}
																</div>
															)}
														</div>
													);
												})}
											</div>
										)}
									</section>
								);
							})}
						</div>
					)}
				</>
			)}

			{/* Slide-over Evidence & Scenario Drawer */}
			{drawerTarget && activeDrawerCell && (
				<div
					className="drawer-overlay"
					role="dialog"
					aria-modal="true"
					aria-label={`Preuve ${drawerTarget.row.id} sur ${formatTargetLabel(drawerTarget.target)}`}
				>
					<button
						type="button"
						className="backdrop-dismiss"
						aria-label="Fermer le tiroir de preuve"
						onClick={() => setDrawerTarget(null)}
					/>
					<aside className="evidence-drawer">
						<div className="modal-head">
							<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
								<span className="tag vermilion mono">{drawerTarget.row.priority}</span>
								<span className="tag blue">{formatTargetLabel(drawerTarget.target)}</span>
								<span className="tag mono">{drawerTarget.row.id}</span>
							</div>
							<button type="button" className="btn btn-sm" onClick={() => setDrawerTarget(null)}>
								Fermer
							</button>
						</div>

						<h2 style={{ margin: 0, fontSize: 17, color: "var(--text-hi)" }}>
							{drawerTarget.row.title}
						</h2>

						<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
							<span className={`tag ${STATUS_META[activeDrawerCell.status].tagCls} mono`}>
								{activeDrawerCell.status}
							</span>
							<span className="tag mono">gate: {drawerTarget.row.gate}</span>
							{activeDrawerCell.invalidationKind && (
								<span className="tag amber mono">
									{INVALIDATION_LABELS[activeDrawerCell.invalidationKind] ??
										activeDrawerCell.invalidationKind}
								</span>
							)}
							{cellHasExecutedSha(activeDrawerCell) ? (
								<span
									className={`tag ${activeShaMismatch ? "red" : "green"} mono`}
									title={activeDrawerCell.binarySha256}
								>
									{activeShaMismatch ? "SHA-256 discordant" : "SHA-256 vérifié"} (
									{activeDrawerCell.binarySha256.slice(0, 10)})
								</span>
							) : (
								<span className="tag mono">Aucune exécution soumise</span>
							)}
						</div>

						<p style={{ margin: 0, color: "var(--text-2)" }}>{activeDrawerCell.summary}</p>

						{campaign.expectedSha256?.[drawerTarget.target] && (
							<div className="rc-drawer-meta mono">
								<span>SHA-256 attendu ({formatTargetLabel(drawerTarget.target)}) :</span>
								<code>{campaign.expectedSha256[drawerTarget.target]}</code>
							</div>
						)}

						{activeDrawerCell.waiver && (
							<div className="gate-reason-box">
								<strong>Waiver actif par {activeDrawerCell.waiver.grantedBy}</strong>
								<span>Motif : {activeDrawerCell.waiver.reason}</span>
								{activeDrawerCell.waiver.expiresAt && (
									<span className="mono">Expiration : {activeDrawerCell.waiver.expiresAt}</span>
								)}
							</div>
						)}

						{(drawerTarget.row.checks ?? []).length > 0 && (
							<div className="rc-drawer-checks">
								<strong>Sous-checks requis ({drawerTarget.row.checks?.length ?? 0})</strong>
								<ol className="rc-checks-list">
									{(drawerTarget.row.checks ?? []).map((ch) => (
										<li key={ch.id} className="rc-check-item">
											<div className="rc-check-head">
												<span className={`rc-check-kind kind-${ch.kind} mono`}>
													{CHECK_KIND_LABEL[ch.kind]}
												</span>
												<span className="rc-check-label">{ch.label}</span>
											</div>
											{ch.detail && <span className="rc-check-detail">{ch.detail}</span>}
										</li>
									))}
								</ol>
							</div>
						)}

						{activePlatformEvidence && (
							<>
								{activePlatformEvidence.videoUrl && (
									<video
										src={activePlatformEvidence.videoUrl}
										controls
										playsInline
										preload="metadata"
										style={{ width: "100%", borderRadius: 10, background: "#000" }}
									>
										<track kind="captions" label={formatTargetLabel(drawerTarget.target)} />
									</video>
								)}

								{(activePlatformEvidence.screenshots ?? []).length > 0 && (
									<div
										className={`shot-grid ${activePlatformEvidence.screenshots.length === 1 ? "single" : ""}`}
									>
										{activePlatformEvidence.screenshots.map((shot) => (
											<div key={shot.id} className="shot-thumb">
												<img src={shot.url} alt={shot.label} />
												<span>{shot.label}</span>
											</div>
										))}
									</div>
								)}

								{activePlatformEvidence.metrics && (
									<table className="metrics-table">
										<tbody>
											<tr>
												<th>Format / Résolution</th>
												<td>
													{activePlatformEvidence.metrics.codec} ·{" "}
													{activePlatformEvidence.metrics.resolution}
												</td>
											</tr>
											<tr>
												<th>SSIM moy / min</th>
												<td>
													{Number(activePlatformEvidence.metrics.ssimAvg ?? 0).toFixed(3)} /{" "}
													{Number(activePlatformEvidence.metrics.ssimMin ?? 0).toFixed(3)}
												</td>
											</tr>
											<tr>
												<th>Frozen frames max</th>
												<td>{activePlatformEvidence.metrics.maxFrozenFrameRun ?? 0}</td>
											</tr>
										</tbody>
									</table>
								)}
							</>
						)}

						<div
							style={{
								display: "flex",
								flexWrap: "wrap",
								gap: 8,
								marginTop: "auto",
								paddingTop: 12,
								borderTop: "1px solid var(--line)",
							}}
						>
							{activeBundle && (
								<button
									type="button"
									className="btn"
									onClick={() => {
										setDrawerTarget(null);
										onOpenFullEvidence(activeBundle.id);
									}}
								>
									Comparer les 3 OS côte à côte ↗
								</button>
							)}

							{canGrantWaiver ? (
								<button
									type="button"
									className="btn btn-primary"
									onClick={() => setWaiverModalOpen(true)}
								>
									Accorder un waiver ({drawerTarget.row.priority})
								</button>
							) : (
								<span className="tag red">
									{activeShaMismatch
										? "Waiver interdit : SHA-256 discordant"
										: `Waiver interdit sur ${drawerTarget.row.priority} / ${drawerTarget.row.gate}`}
								</span>
							)}
						</div>
					</aside>
				</div>
			)}

			{/* Waiver Modal */}
			{waiverModalOpen && drawerTarget && (
				<div
					className="modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label="Accorder un waiver"
				>
					<div className="modal-card">
						<div className="modal-head">
							<h2>Accorder un waiver ({drawerTarget.row.priority})</h2>
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => setWaiverModalOpen(false)}
							>
								Fermer
							</button>
						</div>

						<p style={{ margin: 0, color: "var(--text-3)", fontSize: 12.5 }}>
							Scénario <strong className="mono">{drawerTarget.row.id}</strong> sur{" "}
							<strong>{formatTargetLabel(drawerTarget.target)}</strong> pour{" "}
							<strong className="mono">{campaign.tag}</strong>. Action humaine enregistrée via{" "}
							<code className="mono">POST /api/v1/projects/.../waivers</code>.
						</p>

						<form
							onSubmit={handleSubmitWaiver}
							style={{ display: "flex", flexDirection: "column", gap: 12 }}
						>
							<div className="field">
								<label htmlFor="waiver-reason">Justification du waiver</label>
								<textarea
									id="waiver-reason"
									required
									rows={3}
									placeholder="ex: Dérive isolée Wayland 150%, contournable et planifiée pour v3.0.1..."
									value={waiverReason}
									onChange={(e) => setWaiverReason(e.target.value)}
								/>
							</div>

							<div className="field">
								<label htmlFor="waiver-expiry">Date d&apos;expiration ISO (optionnelle)</label>
								<input
									id="waiver-expiry"
									type="date"
									value={waiverExpiryDate}
									onChange={(e) => setWaiverExpiryDate(e.target.value)}
								/>
							</div>

							<div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
								<button type="button" className="btn" onClick={() => setWaiverModalOpen(false)}>
									Annuler
								</button>
								<button
									type="submit"
									className="btn btn-primary"
									disabled={submittingWaiver || !waiverReason.trim()}
								>
									{submittingWaiver ? "Signature..." : "Confirmer le waiver"}
								</button>
							</div>
						</form>
					</div>
				</div>
			)}

			{cutModal}
		</div>
	);
}
