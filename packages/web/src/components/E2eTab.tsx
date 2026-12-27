import { useState } from "react";
import { PLATFORM_LABELS } from "../data/demoFixtures";
import { formatRunStatusLabel, getRunStatusTagClass, isRunCancellable } from "../lib/runStatus";
import type { E2eRun } from "../types/factory";

interface E2eTabProps {
	runs: E2eRun[];
	onJumpToEvidence: (bundleId: string, seekSec: number) => void;
	onCancelRun?: (runId: string) => Promise<void>;
	selectedIntentRef?: string;
	onClearIntentFilter?: () => void;
}

export function E2eTab({
	runs,
	onJumpToEvidence,
	onCancelRun,
	selectedIntentRef,
	onClearIntentFilter,
}: E2eTabProps) {
	const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);

	async function handleCancel(runId: string) {
		if (!onCancelRun) return;
		setCancellingRunId(runId);
		try {
			await onCancelRun(runId);
		} finally {
			setCancellingRunId(null);
		}
	}
	const filteredRuns = selectedIntentRef
		? runs.filter((r) => r.featureRef === selectedIntentRef)
		: runs;
	const showingFallbackAll = Boolean(
		selectedIntentRef && filteredRuns.length === 0 && runs.length > 0,
	);
	const displayedRuns = showingFallbackAll ? runs : filteredRuns;

	const outerRuns = displayedRuns.filter((r) => r.engine === "e2e-computer-use");
	const innerProbes = displayedRuns.filter((r) => r.engine === "dev-probe");

	function renderRunCard(run: E2eRun) {
		const scoreColor =
			run.satisfactionScore >= 90 ? "green" : run.satisfactionScore >= 75 ? "amber" : "red";

		const isStalled = run.status === "STALLED";

		return (
			<article
				key={run.id}
				className={`card-panel ${isStalled ? "e2e-run-stalled" : ""}`}
				style={{ display: "flex", flexDirection: "column", gap: 10 }}
			>
				<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
					<span className={`tag ${getRunStatusTagClass(run.status)}`}>
						{isStalled && <span className="dot orange pulse" aria-hidden="true" />}
						{formatRunStatusLabel(run.status)}
					</span>
					<span className="tag blue">{PLATFORM_LABELS[run.platform]}</span>
					<span className="tag mono">{run.runnerName}</span>
					{run.featureRef && <span className="tag vermilion mono">{run.featureRef}</span>}
					<span className={`tag ${scoreColor} mono`} style={{ marginLeft: "auto" }}>
						Satisfaction : {run.satisfactionScore}/100
					</span>
					{isRunCancellable(run.status) && onCancelRun && (
						<button
							type="button"
							className="btn btn-reject btn-sm"
							disabled={cancellingRunId === run.id}
							aria-label={`Annuler le run ${run.id}`}
							onClick={() => void handleCancel(run.id)}
						>
							{cancellingRunId === run.id ? "Annulation..." : "Annuler le run"}
						</button>
					)}
				</div>

				<h4 style={{ margin: 0, fontSize: 14, color: "var(--text-hi)" }}>{run.title}</h4>

				<div
					style={{
						display: "flex",
						flexWrap: "wrap",
						gap: 8,
						fontSize: 11.5,
						color: "var(--text-3)",
					}}
					className="mono"
				>
					<span>Durée : {Number(run.durationSec ?? 0).toFixed(1)}s</span>
					<span>Freeze max : {run.mechanicalChecks?.frozenFrameRuns ?? 0}</span>
					<span>Noir : {run.mechanicalChecks?.blackFrames ?? 0}</span>
					<span>Timecode : {run.mechanicalChecks?.monotonicTimecode ? "monotone" : "rupture"}</span>
					<span>Audio : {run.mechanicalChecks?.audioTrackPresent ? "présent" : "absent"}</span>
					<span>{run.createdAt}</span>
				</div>

				{run.defects.length > 0 ? (
					<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
						<strong style={{ fontSize: 12, color: "var(--amber-text)" }}>
							Défauts horodatés ({run.defects.length})
						</strong>
						{run.defects.map((defect) => (
							<div
								key={defect.id}
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: 10,
									padding: "8px 10px",
									borderRadius: 9,
									border: "1px solid rgba(245, 158, 11, 0.35)",
									background: "var(--shell)",
								}}
							>
								<div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
									<span
										className={`tag ${defect.severity === "critical" || defect.severity === "major" ? "red" : "amber"} mono`}
									>
										{defect.timestampLabel}
									</span>
									<span style={{ fontSize: 12, color: "var(--text-1)" }}>{defect.summary}</span>
								</div>
								<button
									type="button"
									className="btn btn-sm"
									onClick={() => onJumpToEvidence(defect.evidenceBundleId, defect.timestampSec)}
								>
									Voir à {defect.timestampLabel} ↗
								</button>
							</div>
						))}
					</div>
				) : (
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "space-between",
							gap: 8,
							fontSize: 12,
							color: "var(--green-text)",
						}}
					>
						<span>Aucun défaut horodaté détecté par le critique.</span>
						{run.evidenceBundleId && (
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => onJumpToEvidence(run.evidenceBundleId ?? "", 0)}
							>
								Voir le dossier de preuve ↗
							</button>
						)}
					</div>
				)}
			</article>
		);
	}

	if (displayedRuns.length === 0) {
		return (
			<div className="empty-state">
				<strong>Aucun run E2E computer-use enregistré pour ce projet</strong>
				<p>
					Lancez un parcours critique via MCP (<code className="mono">qa_run_e2e_critical</code> ou{" "}
					<code className="mono">dev_probe_run</code>) sur vos runners connectés pour alimenter
					cette vue.
				</p>
			</div>
		);
	}

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
			{selectedIntentRef && (
				<div className="context-banner">
					<span>
						{showingFallbackAll
							? `Aucun run E2E rattaché à l'intention ${selectedIntentRef} — affichage de tous les runs du projet.`
							: `Filtré sur l'intention ${selectedIntentRef} (${displayedRuns.length} run(s)).`}
					</span>
					{onClearIntentFilter && (
						<button type="button" className="btn btn-sm" onClick={onClearIntentFilter}>
							Voir tout le projet
						</button>
					)}
				</div>
			)}

			<section aria-label="Boucle externe critique E2E computer-use">
				<h3 style={{ margin: "0 0 10px", fontSize: 15, color: "var(--text-hi)" }}>
					Parcours critiques utilisateurs (Outer-loop Computer-Use)
				</h3>
				{outerRuns.length === 0 ? (
					<p style={{ color: "var(--text-3)", margin: 0 }}>
						Aucun parcours critique externe exécuté pour le moment.
					</p>
				) : (
					<div className="qc-grid-2">{outerRuns.map(renderRunCard)}</div>
				)}
			</section>

			<section aria-label="Sondes boucle interne dev">
				<h3 style={{ margin: "0 0 10px", fontSize: 15, color: "var(--text-hi)" }}>
					Sondes boucle interne dev (Inner-loop Probes)
				</h3>
				{innerProbes.length === 0 ? (
					<p style={{ color: "var(--text-3)", margin: 0 }}>
						Aucune sonde interne dev exécutée pour le moment.
					</p>
				) : (
					<div className="qc-grid-2">{innerProbes.map(renderRunCard)}</div>
				)}
			</section>
		</div>
	);
}
