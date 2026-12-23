import { useState } from "react";
import type { AnswerCardPayload } from "../api/client";
import { SDLC_PHASES } from "../data/demoFixtures";
import type { DecisionCard, FeaturePipelineItem, Tier } from "../types/factory";

interface WorkflowViewProps {
	features: FeaturePipelineItem[];
	cards: DecisionCard[];
	onAnswerCard: (cardId: string, payload: AnswerCardPayload) => Promise<void>;
}

const CARD_KIND_LABEL: Record<DecisionCard["kind"], string> = {
	brief: "Brief",
	mockup: "Maquette UX",
	waiver: "Waiver",
	rule: "Règle",
	spec: "Spec",
};

export function WorkflowView({ features, cards, onAnswerCard }: WorkflowViewProps) {
	const [tierFilter, setTierFilter] = useState<Tier | "all">("all");
	const [selectedGateKey, setSelectedGateKey] = useState<string | null>(null);
	const [inboxTab, setInboxTab] = useState<"pending" | "answered">("pending");
	const [notes, setNotes] = useState<Record<string, string>>({});
	const [submittingId, setSubmittingId] = useState<string | null>(null);

	const visibleFeatures =
		tierFilter === "all" ? features : features.filter((f) => f.tier === tierFilter);

	const pendingCards = cards.filter((c) => c.status === "pending");
	const answeredCards = cards.filter((c) => c.status !== "pending");
	const displayedCards = inboxTab === "pending" ? pendingCards : answeredCards;

	const phaseCounts = SDLC_PHASES.map((phase) => ({
		...phase,
		count: visibleFeatures.filter((f) => f.phase === phase.id).length,
	}));

	async function handleDecision(
		card: DecisionCard,
		decision: "approve" | "reject",
		optionId?: string,
	) {
		setSubmittingId(card.id);
		try {
			await onAnswerCard(card.id, {
				decision,
				optionId,
				note: notes[card.id]?.trim() || undefined,
			});
		} finally {
			setSubmittingId(null);
		}
	}

	return (
		<div className="workflow-layout">
			<section aria-label="Pipeline SDLC des fonctionnalités">
				<div className="pipeline-header">
					<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par Tier">
						<button
							type="button"
							className="chip"
							aria-pressed={tierFilter === "all"}
							onClick={() => setTierFilter("all")}
						>
							Tous ({features.length})
						</button>
						{([0, 1, 2] as Tier[]).map((tier) => (
							<button
								key={tier}
								type="button"
								className="chip"
								aria-pressed={tierFilter === tier}
								onClick={() => setTierFilter(tier)}
							>
								Tier {tier} ({features.filter((f) => f.tier === tier).length})
							</button>
						))}
					</fieldset>
				</div>

				<section className="phase-rail" aria-label="Phases SDLC">
					{phaseCounts.map((phase) => (
						<div key={phase.id} className="phase-step">
							<b>{phase.label}</b>
							<span>{phase.count} item(s)</span>
						</div>
					))}
				</section>

				<div className="feature-list">
					{visibleFeatures.map((feature) => {
						const currentPhaseIdx = SDLC_PHASES.findIndex((p) => p.id === feature.phase);
						return (
							<article key={feature.id} className="feature-card">
								<div className="feature-top">
									<span className="tag vermilion mono">{feature.ref}</span>
									<span className="tag blue mono">Tier {feature.tier}</span>
									<span className="tag">
										{SDLC_PHASES[currentPhaseIdx]?.label ?? feature.phase}
									</span>
									<span
										className="mono"
										style={{ fontSize: 11, color: "var(--text-3)", marginLeft: "auto" }}
									>
										{feature.ownerAgent} · {feature.branch} · {feature.updatedAt}
									</span>
								</div>

								<h3 className="feature-title">{feature.title}</h3>
								<p className="feature-summary">{feature.summary}</p>

								<div className="phase-dots">
									{SDLC_PHASES.map((phase, idx) => {
										const state =
											idx < currentPhaseIdx ? "done" : idx === currentPhaseIdx ? "current" : "";
										return (
											<div key={phase.id} className="phase-seg">
												<div className={`phase-bar ${state}`} />
												<small className={state === "current" ? "current" : ""}>
													{phase.shortLabel}
												</small>
											</div>
										);
									})}
								</div>

								<div className="gates-row">
									{feature.gates.map((gate) => {
										const key = `${feature.id}:${gate.id}`;
										const isOpen = selectedGateKey === key;
										return (
											<button
												key={gate.id}
												type="button"
												className={`gate-pill ${gate.passed ? "pass" : "fail"}`}
												aria-expanded={isOpen}
												onClick={() => setSelectedGateKey(isOpen ? null : key)}
											>
												<span>{gate.passed ? "●" : "✕"}</span>
												<span>{gate.label}</span>
											</button>
										);
									})}
								</div>

								{feature.gates.map((gate) => {
									const key = `${feature.id}:${gate.id}`;
									if (selectedGateKey !== key) return null;
									return (
										<section
											key={`${key}-detail`}
											className={`gate-reason-box ${gate.passed ? "" : "fail"}`}
											aria-label={`Détail du gate ${gate.label}`}
										>
											<div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
												<strong>
													{gate.label} — {gate.passed ? "PASS" : "BLOQUÉ"}
												</strong>
												<span className="mono" style={{ color: "var(--text-3)" }}>
													{gate.checkedAt}
												</span>
											</div>
											<span style={{ color: "var(--text-2)" }}>Règle : {gate.rule}</span>
											{gate.blockingReason && (
												<span style={{ color: "var(--red-text)", fontWeight: 500 }}>
													Raison bloquante : {gate.blockingReason}
												</span>
											)}
										</section>
									);
								})}
							</article>
						);
					})}
				</div>
			</section>

			<aside className="inbox-panel" aria-label="Human Decision Inbox">
				<div className="inbox-head">
					<div>
						<h2>Human Decision Inbox</h2>
						<span style={{ fontSize: 11.5, color: "var(--text-3)" }}>
							Sceau humain requis (FR-091)
						</span>
					</div>
					<div className="chip-row">
						<button
							type="button"
							className="chip"
							aria-pressed={inboxTab === "pending"}
							onClick={() => setInboxTab("pending")}
						>
							En attente ({pendingCards.length})
						</button>
						<button
							type="button"
							className="chip"
							aria-pressed={inboxTab === "answered"}
							onClick={() => setInboxTab("answered")}
						>
							Traitées ({answeredCards.length})
						</button>
					</div>
				</div>

				{displayedCards.length === 0 ? (
					<p style={{ color: "var(--text-3)", margin: "8px 0" }}>Aucune carte dans cette file.</p>
				) : (
					displayedCards.map((card) => (
						<article
							key={card.id}
							className={`decision-card ${card.status === "pending" ? "pending" : ""}`}
						>
							<div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
								<span className="tag vermilion">{CARD_KIND_LABEL[card.kind]}</span>
								<span className="tag mono">{card.featureRef}</span>
								<span style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-3)" }}>
									{card.authorAgent} · {card.createdAt}
								</span>
							</div>

							<h3>{card.title}</h3>
							<p>{card.context}</p>
							{card.previewMeta && (
								<span className="mono" style={{ fontSize: 11, color: "var(--blue)" }}>
									{card.previewMeta}
								</span>
							)}

							{card.status === "pending" ? (
								<>
									<textarea
										aria-label={`Note pour ${card.title}`}
										placeholder="Note optionnelle (sera enregistrée dans le journal d'audit)..."
										value={notes[card.id] ?? ""}
										onChange={(e) => setNotes((prev) => ({ ...prev, [card.id]: e.target.value }))}
									/>
									<div className="decision-actions">
										<button
											type="button"
											className="btn btn-approve btn-sm"
											disabled={submittingId === card.id}
											onClick={() => handleDecision(card, "approve", card.options[0]?.id)}
										>
											Approuver
										</button>
										<button
											type="button"
											className="btn btn-reject btn-sm"
											disabled={submittingId === card.id}
											onClick={() => handleDecision(card, "reject", card.options[1]?.id)}
										>
											Rejeter
										</button>
									</div>
								</>
							) : (
								<div
									className={`tag ${card.status === "approved" ? "green" : "red"}`}
									style={{ alignSelf: "flex-start" }}
								>
									{card.status === "approved" ? "Approuvé" : "Rejeté"}
									{card.answeredBy ? ` par ${card.answeredBy}` : ""}
									{card.answerNote ? ` — ${card.answerNote}` : ""}
								</div>
							)}
						</article>
					))
				)}
			</aside>
		</div>
	);
}
