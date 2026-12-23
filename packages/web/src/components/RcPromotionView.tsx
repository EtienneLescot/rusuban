import { useState } from "react";
import type { GrantWaiverPayload } from "../api/client";
import { PLATFORM_LABELS, PLATFORM_ORDER } from "../data/demoFixtures";
import type {
	EvidenceBundle,
	RcCellStatus,
	RcMatrixCell,
	RcPriority,
	RcReleaseCampaign,
	RcScenarioRow,
	RcVerdict,
	RunnerOs,
} from "../types/factory";

interface RcPromotionViewProps {
	releases: RcReleaseCampaign[];
	activeReleaseTag: string;
	onSelectRelease: (tag: string) => void;
	evidenceBundles: EvidenceBundle[];
	onGrantWaiver: (tag: string, payload: GrantWaiverPayload) => Promise<void>;
	onOpenFullEvidence: (bundleId: string) => void;
}

const PRIORITIES: Array<RcPriority | "ALL"> = ["ALL", "P0", "P1", "P2", "P3"];
const STATUSES: Array<RcCellStatus | "ALL"> = [
	"ALL",
	"PASS",
	"FAIL",
	"CARRIED_OVER",
	"STALE",
	"SKIP_ENV",
	"WAIVED",
	"NOT_RUN",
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

const STATUS_TAG_CLASS: Record<RcCellStatus, string> = {
	PASS: "green",
	FAIL: "red",
	CARRIED_OVER: "blue",
	STALE: "amber",
	SKIP_ENV: "",
	WAIVED: "amber",
	NOT_RUN: "",
};

export function RcPromotionView({
	releases,
	activeReleaseTag,
	onSelectRelease,
	evidenceBundles,
	onGrantWaiver,
	onOpenFullEvidence,
}: RcPromotionViewProps) {
	const [priorityFilter, setPriorityFilter] = useState<RcPriority | "ALL">("ALL");
	const [statusFilter, setStatusFilter] = useState<RcCellStatus | "ALL">("ALL");
	const [drawerTarget, setDrawerTarget] = useState<{
		row: RcScenarioRow;
		os: RunnerOs;
	} | null>(null);
	const [waiverModalOpen, setWaiverModalOpen] = useState(false);
	const [waiverReason, setWaiverReason] = useState("");
	const [waiverExpiryDate, setWaiverExpiryDate] = useState("");
	const [submittingWaiver, setSubmittingWaiver] = useState(false);

	const campaign = releases.find((r) => r.tag === activeReleaseTag) ?? releases[0] ?? null;

	if (!campaign) {
		return <p style={{ color: "var(--text-3)" }}>Aucune campagne RC chargée.</p>;
	}

	const verdictMeta = VERDICT_META[campaign.verdict];

	const filteredScenarios = campaign.scenarios.filter((row) => {
		if (priorityFilter !== "ALL" && row.priority !== priorityFilter) {
			return false;
		}
		if (statusFilter !== "ALL") {
			const hasStatus = PLATFORM_ORDER.some((os) => row.cells[os].status === statusFilter);
			if (!hasStatus) return false;
		}
		return true;
	});

	// Group by domain preserving insertion order
	const grouped = new Map<string, RcScenarioRow[]>();
	for (const row of filteredScenarios) {
		const list = grouped.get(row.domain) ?? [];
		list.push(row);
		grouped.set(row.domain, list);
	}

	const activeDrawerCell: RcMatrixCell | null = drawerTarget
		? (campaign.scenarios.find((s) => s.id === drawerTarget.row.id)?.cells[drawerTarget.os] ??
			drawerTarget.row.cells[drawerTarget.os])
		: null;

	const activeBundle = activeDrawerCell?.evidenceBundleId
		? (evidenceBundles.find((b) => b.id === activeDrawerCell.evidenceBundleId) ?? null)
		: null;
	const activePlatformEvidence =
		activeBundle && drawerTarget ? activeBundle.platforms[drawerTarget.os] : null;

	const canGrantWaiver =
		drawerTarget !== null &&
		activeDrawerCell?.sha256Verified !== false &&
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
				platform: drawerTarget.os,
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

	return (
		<div>
			<div
				style={{
					display: "flex",
					flexWrap: "wrap",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 12,
					marginBottom: 14,
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
					<label htmlFor="rc-release-select" style={{ fontSize: 12, color: "var(--text-3)" }}>
						Release Candidate :
					</label>
					<select
						id="rc-release-select"
						value={campaign.tag}
						onChange={(e) => {
							setDrawerTarget(null);
							onSelectRelease(e.target.value);
						}}
						style={{
							height: 34,
							padding: "0 12px",
							borderRadius: 9,
							border: "1px solid var(--line-strong)",
							background: "var(--card)",
							color: "var(--text-hi)",
							fontWeight: 600,
						}}
					>
						{releases.map((rel) => (
							<option key={rel.tag} value={rel.tag}>
								{rel.tag} ({rel.verdict})
							</option>
						))}
					</select>
					<span className="tag mono">commit {campaign.commitSha}</span>
				</div>

				<a className="btn" href={campaign.githubIssueUrl} target="_blank" rel="noopener noreferrer">
					Issue Qualification GitHub #{campaign.githubIssueNumber} ↗
				</a>
			</div>

			<div
				className={`rc-verdict-banner ${campaign.verdict}`}
				role="status"
				aria-label={`Verdict RC : ${campaign.verdict}`}
			>
				<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
					<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
						<span className={`tag ${verdictMeta.tagCls} mono`} style={{ fontSize: 12.5 }}>
							{verdictMeta.title}
						</span>
						<strong style={{ fontSize: 14.5, color: "var(--text-hi)" }}>
							{verdictMeta.subtitle}
						</strong>
					</div>
					{campaign.blockingReasons.length > 0 && (
						<ul
							style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 12, color: "var(--text-2)" }}
						>
							{campaign.blockingReasons.map((reason) => (
								<li key={reason}>{reason}</li>
							))}
						</ul>
					)}
				</div>

				<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }} className="mono">
					<span className="tag green">
						P0 : {campaign.counts.p0Passed}/{campaign.counts.p0Total}
					</span>
					<span className="tag blue">Reportés : {campaign.counts.carriedOver}</span>
					<span className="tag amber">Stale : {campaign.counts.stale}</span>
					<span className="tag amber">Waivers : {campaign.counts.waived}</span>
					<span className="tag red">Échecs : {campaign.counts.failed}</span>
				</div>
			</div>

			<div
				style={{
					display: "flex",
					flexWrap: "wrap",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 12,
					marginBottom: 12,
				}}
			>
				<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par priorité">
					{PRIORITIES.map((prio) => (
						<button
							key={prio}
							type="button"
							className="chip"
							aria-pressed={priorityFilter === prio}
							onClick={() => setPriorityFilter(prio)}
						>
							{prio === "ALL" ? "Toutes priorités" : prio}
						</button>
					))}
				</fieldset>

				<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par statut">
					{STATUSES.map((st) => (
						<button
							key={st}
							type="button"
							className="chip"
							aria-pressed={statusFilter === st}
							onClick={() => setStatusFilter(st)}
						>
							{st === "ALL" ? "Tous statuts" : st}
						</button>
					))}
				</fieldset>
			</div>

			{Array.from(grouped.entries()).map(([domain, rows]) => (
				<section key={domain} style={{ marginBottom: 18 }}>
					<h3 style={{ margin: "0 0 6px", fontSize: 13.5, color: "var(--text-2)" }}>{domain}</h3>
					<table className="matrix-table">
						<thead>
							<tr>
								<th style={{ width: "36%" }}>Scénario</th>
								<th>Priorité / Gate</th>
								{PLATFORM_ORDER.map((os) => (
									<th key={os}>{PLATFORM_LABELS[os]}</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr key={row.id} className="matrix-row">
									<td>
										<strong style={{ color: "var(--text-hi)", display: "block" }}>
											{row.title}
										</strong>
										<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
											{row.id} · {row.mode}
										</span>
									</td>
									<td>
										<div
											style={{
												display: "flex",
												flexDirection: "column",
												gap: 4,
												alignItems: "flex-start",
											}}
										>
											<span
												className={`tag ${row.priority === "P0" ? "red" : row.priority === "P1" ? "amber" : "blue"} mono`}
											>
												{row.priority}
											</span>
											<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
												{row.gate}
											</span>
										</div>
									</td>
									{PLATFORM_ORDER.map((os) => {
										const cell = row.cells[os];
										const isVisible = statusFilter === "ALL" || cell.status === statusFilter;
										return (
											<td key={os} style={{ opacity: isVisible ? 1 : 0.35 }}>
												<button
													type="button"
													className={`cell-btn ${cell.status}`}
													onClick={() => setDrawerTarget({ row, os })}
												>
													<div
														style={{
															display: "flex",
															width: "100%",
															justifyContent: "space-between",
															alignItems: "center",
															gap: 6,
														}}
													>
														<span className={`tag ${STATUS_TAG_CLASS[cell.status]} mono`}>
															{cell.status}
														</span>
														<span
															className="mono"
															style={{
																fontSize: 10.5,
																color: cell.sha256Verified
																	? "var(--green-text)"
																	: "var(--red-text)",
															}}
														>
															{cell.sha256Verified ? "SHA✓" : "SHA✕"}
														</span>
													</div>
													<span style={{ fontSize: 11.5, color: "var(--text-2)" }}>
														{cell.summary}
													</span>
												</button>
											</td>
										);
									})}
								</tr>
							))}
						</tbody>
					</table>
				</section>
			))}

			{drawerTarget && activeDrawerCell && (
				<div
					className="drawer-overlay"
					role="dialog"
					aria-modal="true"
					aria-label={`Preuve ${drawerTarget.row.id} sur ${PLATFORM_LABELS[drawerTarget.os]}`}
				>
					<button
						type="button"
						className="backdrop-dismiss"
						aria-label="Fermer le tiroir de preuve"
						onClick={() => setDrawerTarget(null)}
					/>
					<aside className="evidence-drawer">
						<div className="modal-head">
							<div>
								<span className="tag vermilion mono" style={{ marginRight: 6 }}>
									{drawerTarget.row.priority}
								</span>
								<span className="tag blue">{PLATFORM_LABELS[drawerTarget.os]}</span>
							</div>
							<button type="button" className="btn btn-sm" onClick={() => setDrawerTarget(null)}>
								Fermer
							</button>
						</div>

						<h2 style={{ margin: 0, fontSize: 17, color: "var(--text-hi)" }}>
							{drawerTarget.row.title}
						</h2>

						<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
							<span className={`tag ${STATUS_TAG_CLASS[activeDrawerCell.status]} mono`}>
								{activeDrawerCell.status}
							</span>
							<span className="tag mono">gate: {drawerTarget.row.gate}</span>
							<span
								className={`tag ${activeDrawerCell.sha256Verified ? "green" : "red"} mono`}
								title={activeDrawerCell.binarySha256}
							>
								{activeDrawerCell.sha256Verified ? "SHA-256 vérifié" : "SHA-256 discordant"} (
								{activeDrawerCell.binarySha256.slice(0, 10)})
							</span>
						</div>

						<p style={{ margin: 0, color: "var(--text-2)" }}>{activeDrawerCell.summary}</p>

						{activeDrawerCell.waiver && (
							<div className="gate-reason-box">
								<strong>Waiver actif par {activeDrawerCell.waiver.grantedBy}</strong>
								<span>Motif : {activeDrawerCell.waiver.reason}</span>
								{activeDrawerCell.waiver.expiresAt && (
									<span className="mono">Expiration : {activeDrawerCell.waiver.expiresAt}</span>
								)}
							</div>
						)}

						{activePlatformEvidence && (
							<>
								<video
									src={activePlatformEvidence.videoUrl}
									controls
									playsInline
									preload="metadata"
									style={{ width: "100%", borderRadius: 10, background: "#000" }}
								>
									<track kind="captions" label={PLATFORM_LABELS[drawerTarget.os]} />
								</video>

								<div className="shot-grid">
									{activePlatformEvidence.screenshots.map((shot) => (
										<div key={shot.id} className="shot-thumb">
											<img src={shot.url} alt={shot.label} />
											<span>{shot.label}</span>
										</div>
									))}
								</div>

								<table className="metrics-table">
									<tbody>
										<tr>
											<th>Codec / Résolution</th>
											<td>
												{activePlatformEvidence.metrics.codec} ·{" "}
												{activePlatformEvidence.metrics.resolution}
											</td>
										</tr>
										<tr>
											<th>SSIM moy / min</th>
											<td>
												{activePlatformEvidence.metrics.ssimAvg.toFixed(3)} /{" "}
												{activePlatformEvidence.metrics.ssimMin.toFixed(3)}
											</td>
										</tr>
										<tr>
											<th>Frozen frames max</th>
											<td>{activePlatformEvidence.metrics.maxFrozenFrameRun}</td>
										</tr>
									</tbody>
								</table>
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
									{activeDrawerCell.sha256Verified
										? `Waiver interdit sur ${drawerTarget.row.priority} / ${drawerTarget.row.gate}`
										: "Waiver interdit : SHA-256 discordant"}
								</span>
							)}
						</div>
					</aside>
				</div>
			)}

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
							<strong>{PLATFORM_LABELS[drawerTarget.os]}</strong> pour{" "}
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
									placeholder="ex: Dérive isolée Wayland 150%, contournable et planifiée pour v2.6.1..."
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
									{submittingWaiver ? "Enregistrement..." : "Confirmer le waiver"}
								</button>
							</div>
						</form>
					</div>
				</div>
			)}
		</div>
	);
}
