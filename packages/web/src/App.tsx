import { useCallback, useEffect, useState } from "react";
import {
	type AnswerCardPayload,
	answerDecisionCard,
	type CreateEnrollTokenPayload,
	createEnrollToken,
	fetchDashboardOverview,
	type GrantWaiverPayload,
	grantWaiver,
	isDemoQueryEnabled,
	releaseRunnerLease,
} from "./api/client";
import { QualityControlView } from "./components/QualityControlView";
import { RcPromotionView } from "./components/RcPromotionView";
import { RunnersView } from "./components/RunnersView";
import { Sidebar } from "./components/Sidebar";
import { WorkflowView } from "./components/WorkflowView";
import { buildDemoOverview, recomputeReleaseVerdict } from "./data/demoFixtures";
import type {
	DashboardOverview,
	EnrollTokenResponse,
	PillarId,
	QualitySubTab,
} from "./types/factory";

const PILLAR_TITLES: Record<PillarId, { title: string; subtitle: string }> = {
	workflow: {
		title: "Workflow",
		subtitle: "Pipeline SDLC Tier 0/1/2, gates déterministes & Human Decision Inbox",
	},
	runners: {
		title: "Runners & machines de dev",
		subtitle: "Flotte distante WSS, baux atomiques, VNC Cloudflare Access & bootstrap root",
	},
	quality: {
		title: "Contrôle qualité",
		subtitle: "Refract, E2E computer-use & Dossier de preuve 3-OS synchronisé",
	},
	rc: {
		title: "RC & promotion",
		subtitle: "Matrice multi-OS, Smart Carry-Over, SHA-256 & waivers propriétaires",
	},
};

export function App() {
	const [activePillar, setActivePillar] = useState<PillarId>("workflow");
	const [qualitySubTab, setQualitySubTab] = useState<QualitySubTab>("evidence");
	const [selectedBundleId, setSelectedBundleId] = useState<string>("bundle-scrubbing");
	const [evidenceSeekSec, setEvidenceSeekSec] = useState<number | null>(null);
	const [forceDemo, setForceDemo] = useState<boolean>(() => isDemoQueryEnabled());
	const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(undefined);
	const [overview, setOverview] = useState<DashboardOverview>(() => buildDemoOverview());
	const [toast, setToast] = useState<{ message: string; kind: "ok" | "error" } | null>(null);
	const [loading, setLoading] = useState(false);

	const showToast = useCallback((message: string, kind: "ok" | "error" = "ok") => {
		setToast({ message, kind });
	}, []);

	useEffect(() => {
		if (!toast) return;
		const timer = setTimeout(() => setToast(null), 3600);
		return () => clearTimeout(timer);
	}, [toast]);

	const loadOverview = useCallback(
		async (projectId: string | undefined, releaseTag: string | undefined, demoFlag: boolean) => {
			setLoading(true);
			try {
				const data = await fetchDashboardOverview(projectId, releaseTag, demoFlag);
				setOverview(data);
				const firstBundle = data.evidenceBundles[0];
				if (firstBundle) {
					setSelectedBundleId((prev) =>
						data.evidenceBundles.some((b) => b.id === prev) ? prev : firstBundle.id,
					);
				}
			} finally {
				setLoading(false);
			}
		},
		[],
	);

	useEffect(() => {
		void loadOverview(selectedProjectId, undefined, forceDemo);
	}, [forceDemo, loadOverview, selectedProjectId]);

	async function handleAnswerCard(cardId: string, payload: AnswerCardPayload) {
		try {
			await answerDecisionCard(cardId, payload, overview.mode === "demo");
			setOverview((prev) => ({
				...prev,
				cards: prev.cards.map((c) =>
					c.id === cardId
						? {
								...c,
								status: payload.decision === "reject" ? "rejected" : "approved",
								answerNote: payload.note,
								answeredAt: "à l'instant",
								answeredBy: "owner",
							}
						: c,
				),
			}));
			showToast(
				payload.decision === "reject"
					? "Carte rejetée et journalisée (FR-091)."
					: "Décision approuvée et scellée (FR-091).",
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la requête";
			showToast(`Erreur lors de la réponse : ${msg}`, "error");
		}
	}

	async function handleReleaseLease(runnerId: string) {
		try {
			await releaseRunnerLease(runnerId, overview.mode === "demo");
			setOverview((prev) => ({
				...prev,
				runners: prev.runners.map((r) =>
					r.id === runnerId
						? { ...r, status: r.status === "busy" ? "online" : r.status, lease: undefined }
						: r,
				),
			}));
			showToast("Bail libéré — machine prête pour le prochain job.");
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la requête";
			showToast(`Impossible de libérer le bail : ${msg}`, "error");
		}
	}

	async function handleCreateEnrollToken(
		payload: CreateEnrollTokenPayload,
	): Promise<EnrollTokenResponse> {
		try {
			const res = await createEnrollToken(payload, overview.mode === "demo");
			showToast(`Jeton d'enrôlement généré pour ${payload.os}.`);
			return res;
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la requête";
			showToast(`Erreur lors de la génération du jeton : ${msg}`, "error");
			throw err;
		}
	}

	async function handleGrantWaiver(tag: string, payload: GrantWaiverPayload) {
		try {
			await grantWaiver(overview.project.id, tag, payload, overview.mode === "demo");
			setOverview((prev) => ({
				...prev,
				releases: prev.releases.map((rel) => {
					if (rel.tag !== tag) return rel;
					const updatedScenarios = rel.scenarios.map((row) => {
						if (row.id !== payload.scenarioId) return row;
						const cell = row.cells[payload.platform];
						return {
							...row,
							cells: {
								...row.cells,
								[payload.platform]: {
									...cell,
									status: "WAIVED" as const,
									summary: `Waiver accordé : ${payload.reason}`,
									waiver: {
										id: `waiver-${Date.now()}`,
										scenarioId: payload.scenarioId,
										platform: payload.platform,
										reason: payload.reason,
										grantedBy: "owner",
										grantedAt: new Date().toISOString(),
										expiresAt: payload.expiresAt,
									},
								},
							},
						};
					});
					return recomputeReleaseVerdict({ ...rel, scenarios: updatedScenarios });
				}),
			}));
			showToast(`Waiver accordé pour ${payload.scenarioId} (${payload.platform}).`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la requête";
			showToast(`Waiver refusé : ${msg}`, "error");
		}
	}

	function handleJumpToEvidence(bundleId: string, seekSec: number) {
		if (bundleId) setSelectedBundleId(bundleId);
		setEvidenceSeekSec(seekSec);
		setActivePillar("quality");
		setQualitySubTab("evidence");
	}

	const activeRelease =
		overview.releases.find((r) => r.tag === overview.activeReleaseTag) ?? overview.releases[0];
	const pendingCardsCount = overview.cards.filter((c) => c.status === "pending").length;
	const onlineRunnersCount = overview.runners.filter((r) => r.status !== "offline").length;
	const headerInfo = PILLAR_TITLES[activePillar];

	return (
		<div className="app-shell">
			<Sidebar
				activePillar={activePillar}
				qualitySubTab={qualitySubTab}
				onSelectPillar={setActivePillar}
				onSelectQualitySubTab={setQualitySubTab}
				projects={overview.projects}
				activeProjectId={overview.project.id}
				onSelectProject={(projectId) => setSelectedProjectId(projectId)}
				pendingCardsCount={pendingCardsCount}
				onlineRunnersCount={onlineRunnersCount}
				totalRunnersCount={overview.runners.length}
				rcVerdict={activeRelease?.verdict ?? "NEEDS_OWNER_DECISION"}
				activeReleaseTag={overview.activeReleaseTag}
				demoMode={overview.mode === "demo"}
				onToggleDemoMode={() => setForceDemo((prev) => !prev)}
			/>

			<div className="workspace">
				<header className="topbar">
					<div className="topbar-title">
						<h1>{headerInfo.title}</h1>
						<span>{headerInfo.subtitle}</span>
					</div>
					<div className="topbar-actions">
						<span className="tag mono">{overview.activeReleaseTag}</span>
						<button
							type="button"
							className="btn btn-sm"
							disabled={loading}
							onClick={() =>
								void loadOverview(overview.project.id, overview.activeReleaseTag, forceDemo)
							}
						>
							{loading ? "Synchro..." : "Actualiser"}
						</button>
					</div>
				</header>

				<main className="stage-scroll">
					{activePillar === "workflow" && (
						<WorkflowView
							features={overview.features}
							cards={overview.cards}
							onAnswerCard={handleAnswerCard}
						/>
					)}

					{activePillar === "runners" && (
						<RunnersView
							runners={overview.runners}
							onReleaseLease={handleReleaseLease}
							onCreateEnrollToken={handleCreateEnrollToken}
						/>
					)}

					{activePillar === "quality" && (
						<QualityControlView
							subTab={qualitySubTab}
							onSelectSubTab={setQualitySubTab}
							refract={overview.refract}
							e2eRuns={overview.e2eRuns}
							evidenceBundles={overview.evidenceBundles}
							selectedBundleId={selectedBundleId}
							onSelectBundle={(id) => {
								setEvidenceSeekSec(null);
								setSelectedBundleId(id);
							}}
							seekSec={evidenceSeekSec}
							onJumpToEvidence={handleJumpToEvidence}
						/>
					)}

					{activePillar === "rc" && (
						<RcPromotionView
							releases={overview.releases}
							activeReleaseTag={overview.activeReleaseTag}
							onSelectRelease={(tag) => setOverview((prev) => ({ ...prev, activeReleaseTag: tag }))}
							evidenceBundles={overview.evidenceBundles}
							onGrantWaiver={handleGrantWaiver}
							onOpenFullEvidence={(bundleId) => handleJumpToEvidence(bundleId, 0)}
						/>
					)}
				</main>
			</div>

			{toast && (
				<div
					className={`toast-bar ${toast.kind === "error" ? "error" : ""}`}
					role="status"
					aria-live="polite"
				>
					<span className={`dot ${toast.kind === "error" ? "red" : ""}`} />
					<span>{toast.message}</span>
				</div>
			)}
		</div>
	);
}
