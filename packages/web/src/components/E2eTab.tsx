import { PLATFORM_LABELS } from "../data/demoFixtures";
import type { E2eRun } from "../types/factory";

interface E2eTabProps {
	runs: E2eRun[];
	onJumpToEvidence: (bundleId: string, seekSec: number) => void;
}

export function E2eTab({ runs, onJumpToEvidence }: E2eTabProps) {
	const outerRuns = runs.filter((r) => r.engine === "e2e-computer-use");
	const innerProbes = runs.filter((r) => r.engine === "dev-probe");

	function renderRunCard(run: E2eRun) {
		const scoreColor =
			run.satisfactionScore >= 90 ? "green" : run.satisfactionScore >= 75 ? "amber" : "red";

		return (
			<article
				key={run.id}
				className="card-panel"
				style={{ display: "flex", flexDirection: "column", gap: 10 }}
			>
				<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
					<span
						className={`tag ${run.status === "PASS" ? "green" : run.status === "WARN" ? "amber" : "red"}`}
					>
						{run.status}
					</span>
					<span className="tag blue">{PLATFORM_LABELS[run.platform]}</span>
					<span className="tag mono">{run.runnerName}</span>
					<span className={`tag ${scoreColor} mono`} style={{ marginLeft: "auto" }}>
						Satisfaction : {run.satisfactionScore}/100
					</span>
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
					<span>Durée : {run.durationSec.toFixed(1)}s</span>
					<span>Freeze max : {run.mechanicalChecks.frozenFrameRuns}</span>
					<span>Noir : {run.mechanicalChecks.blackFrames}</span>
					<span>Timecode : {run.mechanicalChecks.monotonicTimecode ? "monotone" : "rupture"}</span>
					<span>Audio : {run.mechanicalChecks.audioTrackPresent ? "présent" : "absent"}</span>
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
					<div style={{ fontSize: 12, color: "var(--green-text)" }}>
						Aucun défaut horodaté détecté par le critique.
					</div>
				)}
			</article>
		);
	}

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
			<section aria-label="Boucle externe critique E2E computer-use">
				<h3 style={{ margin: "0 0 10px", fontSize: 15, color: "var(--text-hi)" }}>
					Parcours critiques utilisateurs (Outer-loop Computer-Use)
				</h3>
				<div className="qc-grid-2">{outerRuns.map(renderRunCard)}</div>
			</section>

			<section aria-label="Sondes boucle interne dev">
				<h3 style={{ margin: "0 0 10px", fontSize: 15, color: "var(--text-hi)" }}>
					Sondes boucle interne dev (Inner-loop Probes)
				</h3>
				<div className="qc-grid-2">{innerProbes.map(renderRunCard)}</div>
			</section>
		</div>
	);
}
