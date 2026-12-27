import { type CSSProperties, useState } from "react";
import type { AnswerCardPayload } from "../api/client";
import { getPhasesForMode } from "../data/demoFixtures";
import {
	formatDurationShort,
	formatRunStatusLabel,
	getRunStatusTagClass,
	isRunCancellable,
} from "../lib/runStatus";
import type {
	AcpHarness,
	DecisionCard,
	FeaturePipelineItem,
	ProjectAcpConfig,
	RunSummary,
	Tier,
	WorkflowMode,
} from "../types/factory";

interface WorkflowViewProps {
	workflowMode?: WorkflowMode;
	features: FeaturePipelineItem[];
	cards: DecisionCard[];
	runs?: RunSummary[];
	selectedIntentRef?: string;
	acpConfig?: ProjectAcpConfig;
	onSelectIntent: (intentRef: string | undefined) => void;
	onOpenNewIntent: () => void;
	onJumpToIntentEvidence: (intentRef: string) => void;
	onJumpToIntentRc: (rcTag?: string) => void;
	onAnswerCard: (cardId: string, payload: AnswerCardPayload) => Promise<void>;
	onMergePr?: (prNumber: number, headSha?: string) => Promise<void>;
	onSetFeatureAcp?: (featureRef: string, harness: AcpHarness | null) => Promise<void>;
	onCancelRun?: (runId: string) => Promise<void>;
}

const ACP_SHORT_LABEL: Record<AcpHarness, string> = {
	codex: "Codex",
	antigravity: "Antigravity (agy)",
	claude: "Claude",
	opencode: "OpenCode",
};

const CARD_KIND_LABEL: Record<DecisionCard["kind"], string> = {
	brief: "Brief",
	mockup: "Maquette UX",
	waiver: "Waiver",
	rule: "Règle",
	spec: "Spec",
};

type OriginFilter = "all" | "pr" | "issue" | "manual";

export function WorkflowView({
	workflowMode,
	features,
	cards,
	runs = [],
	selectedIntentRef,
	acpConfig,
	onSelectIntent,
	onOpenNewIntent,
	onJumpToIntentEvidence,
	onJumpToIntentRc,
	onAnswerCard,
	onMergePr,
	onSetFeatureAcp,
	onCancelRun,
}: WorkflowViewProps) {
	const [tierFilter, setTierFilter] = useState<Tier | "all">("all");
	const [originFilter, setOriginFilter] = useState<OriginFilter>("all");
	const [selectedGateKey, setSelectedGateKey] = useState<string | null>(null);
	const [inboxTab, setInboxTab] = useState<"pending" | "answered">("pending");
	const [inboxScope, setInboxScope] = useState<"intent" | "project">("intent");
	const [notes, setNotes] = useState<Record<string, string>>({});
	const [submittingId, setSubmittingId] = useState<string | null>(null);
	const [mergingPr, setMergingPr] = useState<number | null>(null);
	const [savingAcpRef, setSavingAcpRef] = useState<string | null>(null);
	const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
	const projectDefaultHarness: AcpHarness = acpConfig?.defaultHarness ?? "claude";

	const phases = getPhasesForMode(workflowMode);
	const railStyle = { "--phase-count": String(phases.length) } as CSSProperties;

	const selectedIntent = selectedIntentRef
		? features.find((f) => f.ref === selectedIntentRef)
		: undefined;

	const baseFeatures = selectedIntent ? [selectedIntent] : features;
	const hasExternalOrigins = features.some(
		(f) => f.origin?.kind === "pr" || f.origin?.kind === "issue",
	);

	const visibleFeatures = baseFeatures.filter((f) => {
		if (tierFilter !== "all" && f.tier !== tierFilter) return false;
		if (originFilter !== "all") {
			const kind = f.origin?.kind ?? "manual";
			if (kind !== originFilter) return false;
		}
		return true;
	});

	const scopedCards =
		selectedIntent && inboxScope === "intent"
			? cards.filter((c) => c.featureRef === selectedIntent.ref)
			: cards;
	const pendingCards = scopedCards.filter((c) => c.status === "pending");
	const answeredCards = scopedCards.filter((c) => c.status !== "pending");
	const displayedCards = inboxTab === "pending" ? pendingCards : answeredCards;

	const phaseCounts = phases.map((phase) => ({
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

	async function handleMerge(prNumber: number, headSha?: string) {
		if (!onMergePr) return;
		setMergingPr(prNumber);
		try {
			await onMergePr(prNumber, headSha);
		} finally {
			setMergingPr(null);
		}
	}

	async function handleCancelRun(runId: string) {
		if (!onCancelRun) return;
		setCancellingRunId(runId);
		try {
			await onCancelRun(runId);
		} finally {
			setCancellingRunId(null);
		}
	}

	const featureRefSet = new Set(visibleFeatures.map((f) => f.ref));
	const unmatchedActiveRuns =
		tierFilter === "all" && originFilter === "all"
			? runs.filter(
					(r) =>
						isRunCancellable(r.status) &&
						!featureRefSet.has(r.featureRef) &&
						(!selectedIntent || r.featureRef === selectedIntent.ref),
				)
			: [];

	function renderRunItem(run: RunSummary) {
		const isStalled = run.status === "STALLED";
		const reasonText =
			typeof run.summary?.reason === "string" && run.summary.reason.trim()
				? run.summary.reason.trim()
				: null;
		return (
			<div key={run.id} className={`run-inline-item ${isStalled ? "stalled" : ""}`}>
				<div className="run-inline-meta">
					<span className={`tag ${getRunStatusTagClass(run.status)}`}>
						{isStalled && <span className="dot orange pulse" aria-hidden="true" />}
						{run.status === "running" && <span className="dot pulse" aria-hidden="true" />}
						{formatRunStatusLabel(run.status)}
					</span>
					<span className="tag mono">{run.engine}</span>
					{run.runnerId && <span className="tag mono">{run.runnerId}</span>}
					<span className="run-inline-title">{run.title}</span>
					<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
						{formatDurationShort(run.durationSec)}
					</span>
					{reasonText && (
						<span className="run-inline-reason" title={reasonText}>
							{reasonText}
						</span>
					)}
				</div>
				{isRunCancellable(run.status) && onCancelRun && (
					<button
						type="button"
						className="btn btn-reject btn-sm"
						disabled={cancellingRunId === run.id}
						aria-label={`Annuler le run ${run.id}`}
						onClick={() => void handleCancelRun(run.id)}
					>
						{cancellingRunId === run.id ? "Annulation..." : "Annuler le run"}
					</button>
				)}
			</div>
		);
	}

	return (
		<div className="workflow-layout">
			<section aria-label="Pipeline SDLC des fonctionnalités">
				{selectedIntent && (
					<div className="intent-focus-banner">
						<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
							<span className="tag vermilion mono">Intention active · {selectedIntent.ref}</span>
							<strong style={{ color: "var(--text-hi)", fontSize: 14 }}>
								{selectedIntent.title}
							</strong>
						</div>
						<div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
							{selectedIntent.origin?.url && (
								<a
									className="btn btn-sm"
									href={selectedIntent.origin.url}
									target="_blank"
									rel="noopener noreferrer"
								>
									Ouvrir sur GitHub ↗
								</a>
							)}
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => onJumpToIntentEvidence(selectedIntent.ref)}
							>
								Dossier de preuve ↗
							</button>
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => onJumpToIntentRc(selectedIntent.rcTag)}
							>
								RC &amp; promotion ↗
							</button>
							<button
								type="button"
								className="btn btn-sm"
								onClick={() => onSelectIntent(undefined)}
							>
								← Toutes les intentions
							</button>
						</div>
					</div>
				)}

				<div className="pipeline-header">
					<div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
						<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par Tier">
							<button
								type="button"
								className="chip"
								aria-pressed={tierFilter === "all"}
								onClick={() => setTierFilter("all")}
							>
								Tous ({baseFeatures.length})
							</button>
							{([0, 1, 2] as Tier[]).map((tier) => (
								<button
									key={tier}
									type="button"
									className="chip"
									aria-pressed={tierFilter === tier}
									onClick={() => setTierFilter(tier)}
								>
									Tier {tier} ({baseFeatures.filter((f) => f.tier === tier).length})
								</button>
							))}
						</fieldset>

						{hasExternalOrigins && (
							<fieldset className="chip-row fieldset-reset" aria-label="Filtrer par origine">
								{(
									[
										["all", "Origines"],
										["pr", "PRs"],
										["issue", "Issues"],
										["manual", "Manuelles"],
									] as Array<[OriginFilter, string]>
								).map(([kind, label]) => (
									<button
										key={kind}
										type="button"
										className="chip"
										aria-pressed={originFilter === kind}
										onClick={() => setOriginFilter(kind)}
									>
										{label}
									</button>
								))}
							</fieldset>
						)}
					</div>

					<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
						<span className="tag mono" title="Mode de workflow du projet">
							{workflowMode === "release-train" ? "Release Train" : "Continu"}
						</span>
						<button type="button" className="btn btn-primary btn-sm" onClick={onOpenNewIntent}>
							+ Nouvelle intention
						</button>
					</div>
				</div>

				<section className="phase-rail" style={railStyle} aria-label="Phases SDLC">
					{phaseCounts.map((phase) => (
						<div key={phase.id} className="phase-step">
							<b>{phase.label}</b>
							<span>{phase.count} item(s)</span>
						</div>
					))}
				</section>

				{unmatchedActiveRuns.length > 0 && (
					<section
						className="card-panel runs-alert-panel"
						aria-label="Runs actifs ou bloqués"
						style={{ marginBottom: 14 }}
					>
						<div className="runs-alert-head">
							<strong>Exécutions actives &amp; bloquées</strong>
							<span className="tag mono">{unmatchedActiveRuns.length} run(s)</span>
						</div>
						<div className="run-inline-list">{unmatchedActiveRuns.map(renderRunItem)}</div>
					</section>
				)}

				{visibleFeatures.length === 0 ? (
					<div className="empty-state">
						<strong>Aucune intention dans cette vue</strong>
						<p>
							Déclarez une intention ici, via MCP (<code className="mono">feature_create</code>), ou
							synchronisez vos Issues &amp; PRs GitHub depuis <strong>Plugins &amp; Règles</strong>.
						</p>
						<button type="button" className="btn btn-primary" onClick={onOpenNewIntent}>
							+ Créer la première intention
						</button>
					</div>
				) : (
					<div className="feature-list">
						{visibleFeatures.map((feature) => {
							const currentPhaseIdx = Math.max(
								0,
								phases.findIndex((p) => p.id === feature.phase),
							);
							const isSelected = selectedIntentRef === feature.ref;
							const gates = feature.gates ?? [];
							const origin = feature.origin;
							const featureRuns = runs
								.filter((r) => r.featureRef === feature.ref)
								.sort((a, b) => {
									const rank = (s: RunSummary["status"]) =>
										s === "STALLED" ? 0 : s === "running" ? 1 : s === "queued" ? 2 : 3;
									return rank(a.status) - rank(b.status);
								});
							return (
								<article
									key={feature.id}
									className={`feature-card ${isSelected ? "selected" : ""}`}
								>
									<div className="feature-top">
										<span className="tag vermilion mono">{feature.ref}</span>
										{origin?.kind === "pr" && <span className="tag blue">GitHub PR</span>}
										{origin?.kind === "issue" && <span className="tag">GitHub Issue</span>}
										{origin?.isExternalContributor && (
											<span className="tag amber">Fork externe</span>
										)}
										<span className="tag blue mono">Tier {feature.tier}</span>
										<span className={`tag ${feature.phase === "merged" ? "green" : ""}`}>
											{phases[currentPhaseIdx]?.label ?? feature.phase}
										</span>
										{feature.rcTag && <span className="tag mono">{feature.rcTag}</span>}
										{onSetFeatureAcp && (
											<label className="acp-intent-picker" title="Harnais ACP pour cette intention">
												<span className="mono">ACP</span>
												<select
													aria-label={`Agent ACP pour ${feature.ref}`}
													disabled={savingAcpRef === feature.ref}
													value={feature.acpOverride?.harness ?? ""}
													onChange={async (e) => {
														const next = e.target.value ? (e.target.value as AcpHarness) : null;
														setSavingAcpRef(feature.ref);
														try {
															await onSetFeatureAcp(feature.ref, next);
														} finally {
															setSavingAcpRef(null);
														}
													}}
												>
													<option value="">
														Défaut ({ACP_SHORT_LABEL[projectDefaultHarness]})
													</option>
													<option value="codex">Codex</option>
													<option value="antigravity">Antigravity (agy)</option>
													<option value="claude">Claude</option>
													<option value="opencode">OpenCode</option>
												</select>
											</label>
										)}
										<span
											className="mono"
											style={{ fontSize: 11, color: "var(--text-3)", marginLeft: "auto" }}
										>
											{feature.ownerAgent}
											{feature.branch ? ` · ${feature.branch}` : ""}
										</span>
									</div>

									<div
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											gap: 10,
										}}
									>
										<h3 className="feature-title">{feature.title}</h3>
										<div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
											{origin?.url && (
												<a
													className="btn btn-sm"
													href={origin.url}
													target="_blank"
													rel="noopener noreferrer"
												>
													GitHub ↗
												</a>
											)}
											{origin?.kind === "pr" &&
												origin.number &&
												feature.humanMergeEligible &&
												feature.phase !== "merged" &&
												onMergePr && (
													<button
														type="button"
														className="btn btn-approve btn-sm"
														disabled={mergingPr === origin.number}
														onClick={() => handleMerge(origin.number ?? 0, origin.headSha)}
													>
														{mergingPr === origin.number ? "Merge..." : "Merger (head exact)"}
													</button>
												)}
											{!isSelected && (
												<button
													type="button"
													className="btn btn-sm"
													onClick={() => onSelectIntent(feature.ref)}
												>
													Ouvrir →
												</button>
											)}
										</div>
									</div>

									{feature.summary && <p className="feature-summary">{feature.summary}</p>}

									<div className="phase-dots" style={railStyle}>
										{phases.map((phase, idx) => {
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

									{gates.length > 0 && (
										<div className="gates-row">
											{gates.map((gate) => {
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
									)}

									{featureRuns.length > 0 && (
										<section
											className="run-inline-list"
											aria-label={`Exécutions pour ${feature.ref}`}
										>
											{featureRuns.map(renderRunItem)}
										</section>
									)}

									{gates.map((gate) => {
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
				)}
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

				{selectedIntent && (
					<div className="chip-row">
						<button
							type="button"
							className="chip"
							aria-pressed={inboxScope === "intent"}
							onClick={() => setInboxScope("intent")}
						>
							Intention {selectedIntent.ref}
						</button>
						<button
							type="button"
							className="chip"
							aria-pressed={inboxScope === "project"}
							onClick={() => setInboxScope("project")}
						>
							Tout le projet ({cards.length})
						</button>
					</div>
				)}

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
								<button
									type="button"
									className="tag mono"
									style={{ cursor: "pointer" }}
									onClick={() => onSelectIntent(card.featureRef)}
									title={`Filtrer sur ${card.featureRef}`}
								>
									{card.featureRef}
								</button>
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
