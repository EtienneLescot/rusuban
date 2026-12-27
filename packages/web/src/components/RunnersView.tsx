import { useState } from "react";
import type { CreateEnrollTokenPayload } from "../api/client";
import {
	formatDurationShort,
	formatRunStatusLabel,
	getRunStatusTagClass,
	isRunCancellable,
} from "../lib/runStatus";
import type {
	EnrollTokenResponse,
	RunnerNode,
	RunnerOs,
	RunSummary,
	TrustMode,
} from "../types/factory";

interface RunnersViewProps {
	runners: RunnerNode[];
	runs?: RunSummary[];
	onReleaseLease: (runnerId: string) => Promise<void>;
	onCreateEnrollToken: (payload: CreateEnrollTokenPayload) => Promise<EnrollTokenResponse>;
	onCancelRun?: (runId: string) => Promise<void>;
}

const TRUST_BADGE_CLASS: Record<TrustMode, string> = {
	"dedicated-qa": "green",
	"ephemeral-vm": "blue",
	personal: "amber",
};

const OS_LABEL: Record<RunnerOs, string> = {
	macos: "macOS Cloud",
	linux: "Linux",
	windows: "Windows",
};

function formatHardware(raw: string): string {
	const trimmed = raw?.trim();
	if (!trimmed) return "Matériel non renseigné";
	if (!trimmed.startsWith("{")) return trimmed;
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const parts: string[] = [];
		if (typeof parsed.cpu === "string" && parsed.cpu) parts.push(parsed.cpu);
		if (typeof parsed.cores === "number") parts.push(`${parsed.cores} cœurs`);
		if (typeof parsed.ramGb === "number") parts.push(`${parsed.ramGb} Go RAM`);
		if (typeof parsed.memoryGb === "number") parts.push(`${parsed.memoryGb} Go RAM`);
		if (typeof parsed.gpu === "string" && parsed.gpu) parts.push(parsed.gpu);
		if (typeof parsed.hostname === "string" && parsed.hostname) parts.push(parsed.hostname);
		return parts.length > 0 ? parts.join(" · ") : trimmed;
	} catch {
		return trimmed;
	}
}

function formatHeartbeat(raw: string): string {
	if (!raw) return "—";
	const parsed = Date.parse(raw);
	if (Number.isNaN(parsed)) return raw;
	const diffSec = Math.max(0, Math.round((Date.now() - parsed) / 1000));
	if (diffSec < 60) return `il y a ${diffSec}s`;
	if (diffSec < 3600) return `il y a ${Math.floor(diffSec / 60)} min`;
	return new Date(parsed).toLocaleTimeString("fr-FR", {
		hour: "2-digit",
		minute: "2-digit",
	});
}

export function RunnersView({
	runners,
	runs = [],
	onReleaseLease,
	onCreateEnrollToken,
	onCancelRun,
}: RunnersViewProps) {
	const [releasingId, setReleasingId] = useState<string | null>(null);
	const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
	const [modalOpen, setModalOpen] = useState(false);
	const [selectedOs, setSelectedOs] = useState<RunnerOs>("macos");
	const [selectedTrust, setSelectedTrust] = useState<TrustMode>("dedicated-qa");
	const [runnerName, setRunnerName] = useState("");
	const [generating, setGenerating] = useState(false);
	const [enrollResult, setEnrollResult] = useState<EnrollTokenResponse | null>(null);
	const [copied, setCopied] = useState(false);

	async function handleRelease(runnerId: string) {
		setReleasingId(runnerId);
		try {
			await onReleaseLease(runnerId);
		} finally {
			setReleasingId(null);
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

	async function handleGenerateToken(e: React.FormEvent) {
		e.preventDefault();
		setGenerating(true);
		setCopied(false);
		try {
			const res = await onCreateEnrollToken({
				os: selectedOs,
				trust: selectedTrust,
				name: runnerName.trim() || undefined,
			});
			setEnrollResult(res);
		} catch {
			// error toast already surfaced by App handler
		} finally {
			setGenerating(false);
		}
	}

	async function handleCopyCommand() {
		if (!enrollResult) return;
		try {
			await navigator.clipboard.writeText(enrollResult.command);
			setCopied(true);
		} catch {
			setCopied(true);
		}
	}

	const onlineCount = runners.filter((r) => r.status !== "offline").length;
	const busyCount = runners.filter((r) => r.status === "busy").length;
	const activeRuns = runs.filter((r) => isRunCancellable(r.status));
	const stalledRunsCount = activeRuns.filter((r) => r.status === "STALLED").length;
	const runnerIds = new Set(runners.map((r) => r.id));
	const unassignedActiveRuns = activeRuns.filter((r) => !r.runnerId || !runnerIds.has(r.runnerId));

	return (
		<div>
			<div className="fleet-toolbar">
				<div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
					<span className="tag green">{onlineCount} en ligne</span>
					<span className="tag vermilion">
						{busyCount} {busyCount > 1 ? "baux actifs" : "bail actif"}
					</span>
					{stalledRunsCount > 0 && (
						<span className="tag stalled">
							<span className="dot orange pulse" aria-hidden="true" />
							{stalledRunsCount} run(s) bloqué(s)
						</span>
					)}
					<span className="tag">
						{runners.length} {runners.length > 1 ? "machines enregistrées" : "machine enregistrée"}
					</span>
				</div>
				<button
					type="button"
					className="btn btn-primary"
					onClick={() => {
						setEnrollResult(null);
						setCopied(false);
						setModalOpen(true);
					}}
				>
					+ Ajouter un runner
				</button>
			</div>

			{runners.length === 0 ? (
				<div className="empty-state">
					<strong>Aucun runner connecté à cette instance</strong>
					<p>
						Cliquez sur <strong>+ Ajouter un runner</strong> pour générer un jeton d&apos;enrôlement
						et connecter vos machines macOS, Linux ou Windows.
					</p>
				</div>
			) : (
				<div className="fleet-grid">
					{runners.map((runner) => {
						const runnerRuns = activeRuns.filter((r) => r.runnerId === runner.id);
						const hasStalled = runnerRuns.some((r) => r.status === "STALLED");
						const dotCls = hasStalled
							? "orange pulse"
							: runner.status === "busy"
								? "vermilion pulse"
								: runner.status === "online"
									? "pulse"
									: "grey";
						return (
							<article
								key={runner.id}
								className={`runner-card ${hasStalled ? "stalled" : runner.status === "busy" ? "busy" : ""}`}
							>
								<div className="runner-head">
									<div className="runner-name">
										<span className={`dot ${dotCls}`} />
										<h3>{runner.name}</h3>
									</div>
									<span className={`tag ${TRUST_BADGE_CLASS[runner.trust]}`}>{runner.trust}</span>
								</div>

								<div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
									<span className="tag">{OS_LABEL[runner.os]}</span>
									<span className={`tag ${runner.osControl === "root-daemon" ? "vermilion" : ""}`}>
										{runner.osControl}
									</span>
									<span className="tag mono">{runner.status}</span>
									<span
										className="mono"
										title={runner.heartbeatAt}
										style={{ fontSize: 11, color: "var(--text-3)", marginLeft: "auto" }}
									>
										heartbeat {formatHeartbeat(runner.heartbeatAt)}
									</span>
								</div>

								<div style={{ fontSize: 12, color: "var(--text-2)" }}>
									<div>
										{runner.osVersion} · {runner.arch}
									</div>
									<div style={{ color: "var(--text-3)" }}>{formatHardware(runner.hardware)}</div>
								</div>

								<ul className="cap-tags list-reset" aria-label="Capacités du runner">
									{(runner.capabilities ?? []).map((cap) => (
										<li key={cap} className="cap-tag">
											{cap}
										</li>
									))}
								</ul>

								{runner.lease ? (
									<div className="lease-box">
										<div>
											<strong style={{ color: "var(--text-hi)" }}>{runner.lease.holder}</strong>
											<div className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
												{runner.lease.featureRef} · expire {runner.lease.expiresAt}
											</div>
										</div>
										<button
											type="button"
											className="btn btn-reject btn-sm"
											disabled={releasingId === runner.id}
											onClick={() => handleRelease(runner.id)}
										>
											Release
										</button>
									</div>
								) : (
									<div style={{ fontSize: 12, color: "var(--text-3)" }}>
										{runner.status === "offline"
											? "Hors ligne — prêt à être réveillé via Tart / WSS."
											: "Disponible — aucun bail actif."}
									</div>
								)}

								{runnerRuns.length > 0 && (
									<section
										className="run-inline-list"
										aria-label={`Runs actifs sur ${runner.name}`}
									>
										{runnerRuns.map((run) => {
											const isStalled = run.status === "STALLED";
											return (
												<div
													key={run.id}
													className={`run-inline-item ${isStalled ? "stalled" : ""}`}
												>
													<div className="run-inline-meta">
														<span className={`tag ${getRunStatusTagClass(run.status)}`}>
															{isStalled && (
																<span className="dot orange pulse" aria-hidden="true" />
															)}
															{formatRunStatusLabel(run.status)}
														</span>
														<span className="tag mono">{run.featureRef || run.engine}</span>
														<span className="run-inline-title">{run.title}</span>
														<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
															{formatDurationShort(run.durationSec)}
														</span>
													</div>
													{onCancelRun && (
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
										})}
									</section>
								)}

								<div className="runner-foot">
									<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
										TCC : {runner.tccReady ? "prêt" : "requis"}
									</span>
									{runner.vncUrl && (
										<a
											className="btn btn-sm"
											href={runner.vncUrl}
											target="_blank"
											rel="noopener noreferrer"
										>
											Ouvrir l&apos;écran (VNC) ↗
										</a>
									)}
								</div>
							</article>
						);
					})}
				</div>
			)}

			{unassignedActiveRuns.length > 0 && (
				<section
					className="card-panel runs-alert-panel"
					aria-label="Runs actifs ou bloqués sans runner assigné"
					style={{ marginTop: 16 }}
				>
					<div className="runs-alert-head">
						<strong>Runs actifs &amp; bloqués hors flotte</strong>
						<span className="tag mono">{unassignedActiveRuns.length} run(s)</span>
					</div>
					<div className="run-inline-list">
						{unassignedActiveRuns.map((run) => {
							const isStalled = run.status === "STALLED";
							return (
								<div key={run.id} className={`run-inline-item ${isStalled ? "stalled" : ""}`}>
									<div className="run-inline-meta">
										<span className={`tag ${getRunStatusTagClass(run.status)}`}>
											{isStalled && <span className="dot orange pulse" aria-hidden="true" />}
											{formatRunStatusLabel(run.status)}
										</span>
										<span className="tag mono">{run.engine}</span>
										{run.featureRef && <span className="tag vermilion mono">{run.featureRef}</span>}
										<span className="run-inline-title">{run.title}</span>
										<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
											{formatDurationShort(run.durationSec)}
										</span>
									</div>
									{onCancelRun && (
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
						})}
					</div>
				</section>
			)}

			{modalOpen && (
				<div
					className="modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label="Ajouter un runner"
				>
					<div className="modal-card">
						<div className="modal-head">
							<h2>Ajouter un runner (Bootstrap 1-ligne)</h2>
							<button type="button" className="btn btn-sm" onClick={() => setModalOpen(false)}>
								Fermer
							</button>
						</div>

						<p style={{ margin: 0, color: "var(--text-3)", fontSize: 12.5 }}>
							Génère un jeton d&apos;enrôlement signé via{" "}
							<code className="mono">POST /api/v1/fleet/enroll-tokens</code> et produit la commande
							root à exécuter sur la machine cible (WSS sortant uniquement, zéro port entrant).
						</p>

						<form
							onSubmit={handleGenerateToken}
							style={{ display: "flex", flexDirection: "column", gap: 12 }}
						>
							<div className="form-grid">
								<div className="field">
									<label htmlFor="enroll-os">Système cible</label>
									<select
										id="enroll-os"
										value={selectedOs}
										onChange={(e) => {
											setSelectedOs(e.target.value as RunnerOs);
											setEnrollResult(null);
										}}
									>
										<option value="macos">macOS Cloud</option>
										<option value="linux">Linux (Ubuntu / Debian)</option>
										<option value="windows">Windows 11 VM</option>
									</select>
								</div>

								<div className="field">
									<label htmlFor="enroll-trust">Mode de confiance</label>
									<select
										id="enroll-trust"
										value={selectedTrust}
										onChange={(e) => {
											setSelectedTrust(e.target.value as TrustMode);
											setEnrollResult(null);
										}}
									>
										<option value="dedicated-qa">dedicated-qa (root-daemon)</option>
										<option value="ephemeral-vm">ephemeral-vm (Tart / VM)</option>
										<option value="personal">personal (aucune action root)</option>
									</select>
								</div>
							</div>

							<div className="field">
								<label htmlFor="enroll-name">Nom du runner (optionnel)</label>
								<input
									id="enroll-name"
									type="text"
									placeholder="ex: mac-cloud-eu-03"
									value={runnerName}
									onChange={(e) => setRunnerName(e.target.value)}
								/>
							</div>

							<div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
								<button type="submit" className="btn btn-primary" disabled={generating}>
									{generating ? "Génération..." : "Générer la commande root"}
								</button>
							</div>
						</form>

						{enrollResult && (
							<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
								<div
									style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
								>
									<strong style={{ fontSize: 12.5 }}>
										Commande prête à copier ({OS_LABEL[enrollResult.os]})
									</strong>
									<button
										type="button"
										className="btn btn-approve btn-sm"
										onClick={handleCopyCommand}
									>
										{copied ? "Copié ✓" : "Copier la commande"}
									</button>
								</div>
								<div className="cmd-box" data-testid="bootstrap-command">
									{enrollResult.command}
								</div>
								<span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
									Token : {enrollResult.token} · expire le {enrollResult.expiresAt}
								</span>
							</div>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
