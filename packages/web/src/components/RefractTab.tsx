import type { RefractSummary } from "../types/factory";

interface RefractTabProps {
	refract: RefractSummary;
	onInspectBundle?: (scenarioId: string) => void;
}

export function RefractTab({ refract, onInspectBundle }: RefractTabProps) {
	const states = refract.states ?? [];
	const invariants = refract.invariants ?? [];
	const changedFiles = refract.contracts?.changedFiles ?? [];
	const passStates = states.filter((s) => s.status === "PASS").length;
	const passInvariants = invariants.filter((i) => i.status === "PASS").length;

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
			<div className="card-panel" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
				<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
					<span className="tag vermilion mono">Run {refract.runId || "—"}</span>
					{refract.commitSha && <span className="tag mono">commit {refract.commitSha}</span>}
					<span className="tag green">
						États : {passStates}/{states.length} PASS
					</span>
					<span className={`tag ${passInvariants === invariants.length ? "green" : "amber"}`}>
						Invariants : {passInvariants}/{invariants.length}
					</span>
					<span
						className={`tag ${(refract.contracts?.brokenContracts ?? 0) === 0 ? "green" : "red"}`}
					>
						Contrats : {refract.contracts?.cleanContracts ?? 0}/
						{refract.contracts?.totalContracts ?? 0}
					</span>
				</div>
				<p style={{ margin: 0, color: "var(--text-2)" }}>
					{refract.contracts?.diffCoreSummary ||
						"Aucun run Refract enregistré sur ce projet. Déclenchez un contrôle via qa_run_refract ou votre pipeline CI."}
				</p>
				{changedFiles.length > 0 && (
					<div className="cap-tags">
						{changedFiles.map((file) => (
							<span key={file} className="cap-tag">
								{file}
							</span>
						))}
					</div>
				)}
			</div>

			{states.length === 0 && invariants.length === 0 ? (
				<div className="empty-state">
					<strong>En attente du premier run Refract</strong>
					<p>
						Utilisez <code className="mono">qa_run_refract</code> en MCP ou soumettez un rapport{" "}
						<code className="mono">refract</code> depuis CI pour comparer les états visuels et
						séquences animées ici.
					</p>
				</div>
			) : (
				<div className="qc-grid-2">
					<section className="card-panel" aria-label="États de parité Refract">
						<h3 style={{ margin: "0 0 12px", fontSize: 14.5, color: "var(--text-hi)" }}>
							États de parité (Refract)
						</h3>
						{states.length === 0 ? (
							<p style={{ color: "var(--text-3)", margin: 0 }}>Aucun état Refract.</p>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{states.map((state) => (
									<div
										key={`${state.id}-${state.surface}`}
										style={{
											padding: "10px 12px",
											borderRadius: 10,
											border: "1px solid var(--line)",
											background: "var(--shell)",
											display: "flex",
											flexDirection: "column",
											gap: 5,
										}}
									>
										<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
											<span
												className={`tag ${
													state.status === "PASS"
														? "green"
														: state.status === "DRIFT"
															? "amber"
															: "red"
												}`}
											>
												{state.status}
											</span>
											<strong style={{ color: "var(--text-hi)" }}>{state.surface}</strong>
											<span
												className="mono"
												style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-3)" }}
											>
												Δ {(Number(state.diffRatio ?? 0) * 100).toFixed(2)}%
											</span>
										</div>
										<div style={{ fontSize: 12, color: "var(--text-2)" }}>{state.message}</div>
										<div
											style={{
												display: "flex",
												alignItems: "center",
												justifyContent: "space-between",
												fontSize: 11,
												color: "var(--text-3)",
											}}
										>
											<span className="mono">
												{state.baselineLabel} → {state.candidateLabel}
											</span>
											{onInspectBundle && (
												<button
													type="button"
													className="btn btn-sm"
													onClick={() => onInspectBundle(state.id)}
												>
													Voir preuves
												</button>
											)}
										</div>
									</div>
								))}
							</div>
						)}
					</section>

					<section className="card-panel" aria-label="Invariants et Contrats">
						<h3 style={{ margin: "0 0 12px", fontSize: 14.5, color: "var(--text-hi)" }}>
							Invariants &amp; Contrats
						</h3>
						{invariants.length === 0 ? (
							<p style={{ color: "var(--text-3)", margin: 0 }}>
								Aucun invariant déclaré sur ce run.
							</p>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{invariants.map((inv) => (
									<div
										key={inv.id}
										style={{
											padding: "10px 12px",
											borderRadius: 10,
											border: "1px solid var(--line)",
											background: "var(--shell)",
											display: "flex",
											flexDirection: "column",
											gap: 4,
										}}
									>
										<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
											<span className={`tag ${inv.status === "PASS" ? "green" : "red"}`}>
												{inv.status}
											</span>
											<strong className="mono" style={{ fontSize: 12.5, color: "var(--text-hi)" }}>
												{inv.name}
											</strong>
										</div>
										<span className="mono" style={{ fontSize: 11, color: "var(--blue)" }}>
											{inv.file}
										</span>
										<span style={{ fontSize: 12, color: "var(--text-2)" }}>{inv.detail}</span>
									</div>
								))}
							</div>
						)}
					</section>
				</div>
			)}
		</div>
	);
}
