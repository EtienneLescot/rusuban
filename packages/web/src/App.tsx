import { useCallback, useEffect, useRef, useState } from "react";
import {
	type AnswerCardPayload,
	answerDecisionCard,
	type CreateEnrollTokenPayload,
	type CutRcPayload,
	cancelRun,
	createEnrollToken,
	createFeatureApi,
	cutReleaseCandidateApi,
	fetchDashboardOverview,
	type GrantWaiverPayload,
	grantWaiver,
	importLocalJudgmentsApi,
	mergePrApi,
	registerProjectApi,
	releaseRunnerLease,
	setFeatureAcpOverrideApi,
	setMergeSwitchApi,
	syncProjectSourceApi,
	type UpdateAcpConfigPayload,
	unregisterProjectApi,
	updateProjectAcpConfigApi,
	updateRcPolicyApi,
} from "./api/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { PluginsRulesView } from "./components/PluginsRulesView";
import { QualityControlView } from "./components/QualityControlView";
import { RcPromotionView } from "./components/RcPromotionView";
import { RunnersView } from "./components/RunnersView";
import { Sidebar } from "./components/Sidebar";
import { WorkflowView } from "./components/WorkflowView";
import { buildDemoOverview, recomputeReleaseVerdict } from "./data/demoFixtures";
import { buildDashboardHref, type DashboardRouteState, parseDashboardLocation } from "./lib/router";
import type {
	AcpHarness,
	CutRcResponse,
	DashboardOverview,
	EnrollTokenResponse,
	PillarId,
	ProjectRcPolicy,
	QualitySubTab,
	Tier,
	WorkflowMode,
} from "./types/factory";

const PILLAR_TITLES: Record<PillarId, { title: string; subtitle: string }> = {
	workflow: {
		title: "Workflow",
		subtitle: "Prétriage agentique, pipeline SDLC, 8 verrous PR & Human Decision Inbox",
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
	plugins: {
		title: "Plugins & Règles",
		subtitle:
			"GitHub App, origines d'intentions, notifications (Discord/ntfy/Slack), .rusuban/ & Merge Switch",
	},
};

const QUALITY_SUBTAB_LABELS: Record<QualitySubTab, string> = {
	refract: "Refract",
	e2e: "Tests E2E",
	evidence: "Dossier de preuve",
};

function readInitialRoute(): DashboardRouteState {
	if (typeof window === "undefined") {
		return {
			pillar: "workflow",
			qualitySubTab: "evidence",
			seekSec: null,
			demo: false,
		};
	}
	return parseDashboardLocation(window.location.pathname, window.location.search);
}

export function App() {
	const [route, setRoute] = useState<DashboardRouteState>(() => readInitialRoute());
	const [overview, setOverview] = useState<DashboardOverview>(() =>
		buildDemoOverview(route.projectId, route.releaseTag),
	);
	const [toast, setToast] = useState<{ message: string; kind: "ok" | "error" } | null>(null);
	const [loading, setLoading] = useState(false);
	const loadedKeyRef = useRef<string | null>(null);

	// New Project modal state
	const [newProjectOpen, setNewProjectOpen] = useState(false);
	const [projId, setProjId] = useState("");
	const [projName, setProjName] = useState("");
	const [projRepo, setProjRepo] = useState("");
	const [projBranch, setProjBranch] = useState("main");
	const [projMode, setProjMode] = useState<WorkflowMode>("release-train");
	const [savingProject, setSavingProject] = useState(false);
	const [syncingGitHub, setSyncingGitHub] = useState(false);
	const [mobileNavOpen, setMobileNavOpen] = useState(false);

	// New Intention modal state
	const [newIntentOpen, setNewIntentOpen] = useState(false);
	const [intentRef, setIntentRef] = useState("");
	const [intentTitle, setIntentTitle] = useState("");
	const [intentTier, setIntentTier] = useState<Tier>(1);
	const [intentBranch, setIntentBranch] = useState("");
	const [intentSummary, setIntentSummary] = useState("");
	const [savingIntent, setSavingIntent] = useState(false);

	const showToast = useCallback((message: string, kind: "ok" | "error" = "ok") => {
		setToast({ message, kind });
	}, []);

	useEffect(() => {
		if (!toast) return;
		const timer = setTimeout(() => setToast(null), 3800);
		return () => clearTimeout(timer);
	}, [toast]);

	const syncBrowserUrl = useCallback(
		(next: DashboardRouteState, mode: "push" | "replace" = "push") => {
			if (typeof window === "undefined") return;
			const href = buildDashboardHref(next);
			const current = `${window.location.pathname}${window.location.search}`;
			if (href === current) return;
			try {
				if (mode === "replace") {
					window.history.replaceState(null, "", href);
				} else {
					window.history.pushState(null, "", href);
				}
			} catch {
				// ignore history errors in constrained environments
			}
		},
		[],
	);

	const navigate = useCallback(
		(patch: Partial<DashboardRouteState>, mode: "push" | "replace" = "push") => {
			setMobileNavOpen(false);
			setRoute((prev) => {
				const next: DashboardRouteState = {
					...prev,
					...patch,
					projectId:
						"projectId" in patch ? patch.projectId : (prev.projectId ?? overview.project.id),
				};
				syncBrowserUrl(next, mode);
				return next;
			});
		},
		[overview.project.id, syncBrowserUrl],
	);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const onPopState = () => {
			setRoute(parseDashboardLocation(window.location.pathname, window.location.search));
		};
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, []);

	const loadOverview = useCallback(
		async (projectId: string | undefined, demoFlag: boolean) => {
			setLoading(true);
			try {
				const data = await fetchDashboardOverview(projectId, undefined, demoFlag);
				const resolvedDemo = data.mode === "demo" ? demoFlag : false;
				loadedKeyRef.current = `${data.project.id}:${resolvedDemo}`;
				setOverview(data);
				setRoute((prev) => {
					const resolvedProject = data.project.id;
					const resolvedBundle =
						prev.bundleId &&
						data.evidenceBundles.some(
							(b) => b.id === prev.bundleId || b.sourceBundleIds?.includes(prev.bundleId ?? ""),
						)
							? prev.bundleId
							: (data.evidenceBundles[0]?.id ?? prev.bundleId);
					const resolvedRelease =
						prev.releaseTag && data.releases.some((r) => r.tag === prev.releaseTag)
							? prev.releaseTag
							: data.activeReleaseTag || prev.releaseTag;
					const next: DashboardRouteState = {
						...prev,
						projectId: resolvedProject,
						bundleId: resolvedBundle,
						releaseTag: resolvedRelease,
						demo: resolvedDemo,
					};
					syncBrowserUrl(next, "replace");
					return next;
				});
			} finally {
				setLoading(false);
			}
		},
		[syncBrowserUrl],
	);

	useEffect(() => {
		const key = `${route.projectId ?? ""}:${route.demo}`;
		if (loadedKeyRef.current === key) return;
		loadedKeyRef.current = key;
		void loadOverview(route.projectId, route.demo);
	}, [loadOverview, route.demo, route.projectId]);

	async function handleRegisterProject(e: React.FormEvent) {
		e.preventDefault();
		if (!projId.trim() || !projName.trim()) return;
		setSavingProject(true);
		try {
			const created = await registerProjectApi(
				{
					id: projId.trim(),
					name: projName.trim(),
					repo: projRepo.trim(),
					defaultBranch: projBranch.trim() || "main",
					workflowMode: projMode,
				},
				overview.mode === "demo",
			);
			setOverview((prev) => ({
				...prev,
				project: created,
				projects: prev.projects.some((p) => p.id === created.id)
					? prev.projects.map((p) => (p.id === created.id ? created : p))
					: [created, ...prev.projects],
			}));
			setNewProjectOpen(false);
			setProjId("");
			setProjName("");
			setProjRepo("");
			setProjBranch("main");
			navigate({
				projectId: created.id,
				intentRef: undefined,
				releaseTag: undefined,
				bundleId: undefined,
				pillar: "workflow",
			});
			showToast(`Projet « ${created.name} » enregistré.`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la création";
			showToast(`Erreur lors de l'enregistrement : ${msg}`, "error");
		} finally {
			setSavingProject(false);
		}
	}

	async function handleCreateIntent(e: React.FormEvent) {
		e.preventDefault();
		if (!intentRef.trim() || !intentTitle.trim()) return;
		setSavingIntent(true);
		try {
			const created = await createFeatureApi(
				overview.project.id,
				{
					ref: intentRef.trim(),
					title: intentTitle.trim(),
					tier: intentTier,
					branch: intentBranch.trim(),
					summary: intentSummary.trim(),
				},
				overview.mode === "demo",
			);
			setOverview((prev) => ({
				...prev,
				features: prev.features.some((f) => f.ref === created.ref)
					? prev.features.map((f) => (f.ref === created.ref ? created : f))
					: [created, ...prev.features],
			}));
			setNewIntentOpen(false);
			setIntentRef("");
			setIntentTitle("");
			setIntentBranch("");
			setIntentSummary("");
			navigate({
				projectId: overview.project.id,
				intentRef: created.ref,
				pillar: "workflow",
			});
			showToast(`Intention ${created.ref} créée dans ${overview.project.name}.`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la création";
			showToast(`Erreur lors de la création : ${msg}`, "error");
		} finally {
			setSavingIntent(false);
		}
	}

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

	async function handleCancelRun(runId: string) {
		try {
			const existingRun = overview.runs?.find((r) => r.id === runId);
			const res = await cancelRun(
				runId,
				{ reason: "Annulé depuis Rusuban Cloud" },
				overview.mode === "demo",
				existingRun,
			);
			setOverview((prev) => ({
				...prev,
				runs: (prev.runs ?? []).map((r) => (r.id === runId ? { ...r, ...res.run } : r)),
				e2eRuns: prev.e2eRuns.map((r) => (r.id === runId ? { ...r, status: res.run.status } : r)),
			}));
			showToast(`Run ${runId} annulé.`);
			if (overview.mode !== "demo") {
				await loadOverview(overview.project.id, route.demo);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la requête";
			showToast(`Impossible d'annuler le run : ${msg}`, "error");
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
						if (!cell) return row;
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

	async function handleCutRc(payload: CutRcPayload): Promise<CutRcResponse> {
		try {
			const res = await cutReleaseCandidateApi(
				overview.project.id,
				overview.project.repo,
				payload,
				overview.mode === "demo",
			);
			setOverview((prev) => ({
				...prev,
				activeReleaseTag: res.campaign.tag,
				releases: prev.releases.some((r) => r.tag === res.campaign.tag)
					? prev.releases.map((r) => (r.tag === res.campaign.tag ? res.campaign : r))
					: [res.campaign, ...prev.releases],
			}));
			navigate({ pillar: "rc", releaseTag: res.campaign.tag });
			showToast(
				res.workflowDispatched
					? `RC ${res.campaign.tag} coupée et workflow GitHub lancé.`
					: `Campagne ${res.campaign.tag} initialisée.`,
			);
			return res;
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la coupe RC";
			showToast(`Impossible de couper la RC : ${msg}`, "error");
			throw err;
		}
	}

	function handleJumpToEvidence(bundleId: string, seekSec: number) {
		navigate({
			pillar: "quality",
			qualitySubTab: "evidence",
			bundleId: bundleId || undefined,
			seekSec: seekSec > 0 ? seekSec : null,
		});
	}

	async function handleSyncGitHub() {
		setSyncingGitHub(true);
		try {
			const res = await syncProjectSourceApi(overview.project.id, overview.mode === "demo");
			showToast(
				`Synchro GitHub OK : ${res.prs} PR(s), ${res.issues} issue(s), ${res.todoCount} à prétrier.`,
			);
			await loadOverview(overview.project.id, route.demo);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la synchro GitHub";
			showToast(`Synchro GitHub : ${msg}`, "error");
		} finally {
			setSyncingGitHub(false);
		}
	}

	async function handleToggleMergeSwitch(armed: boolean) {
		try {
			const next = await setMergeSwitchApi(overview.project.id, armed, overview.mode === "demo");
			setOverview((prev) => ({
				...prev,
				maintainer: prev.maintainer
					? { ...prev.maintainer, mergeSwitch: next }
					: {
							workflowMode: prev.project.workflowMode ?? "release-train",
							mergeSwitch: next,
							githubAuthMode: "unconfigured",
							syncedAt: null,
							rules: null,
							stats: {
								openPrs: 0,
								openIssues: 0,
								merged7d: 0,
								judgmentsStored: 0,
								todoCount: 0,
							},
						},
			}));
			showToast(
				armed
					? "Merge Switch ARMÉ — le serveur peut merger les PRs dont les 8 verrous sont verts."
					: "Merge Switch en PAUSE — aucun merge automatique ne sera exécuté.",
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur";
			showToast(`Impossible de basculer le Merge Switch : ${msg}`, "error");
		}
	}

	async function handleChangeWorkflowMode(mode: WorkflowMode) {
		try {
			const updated = await registerProjectApi(
				{
					id: overview.project.id,
					name: overview.project.name,
					repo: overview.project.repo,
					defaultBranch: overview.project.defaultBranch,
					workflowMode: mode,
				},
				overview.mode === "demo",
			);
			setOverview((prev) => ({
				...prev,
				project: { ...prev.project, workflowMode: updated.workflowMode ?? mode },
				maintainer: prev.maintainer ? { ...prev.maintainer, workflowMode: mode } : prev.maintainer,
			}));
			showToast(
				mode === "release-train"
					? "Mode Release Train activé (Intentions → main, puis coupe RC)."
					: "Mode Continu activé (Intentions → RC → Delivery).",
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur";
			showToast(`Impossible de modifier le mode : ${msg}`, "error");
		}
	}

	async function handleUpdateRcPolicy(patch: Partial<ProjectRcPolicy>) {
		try {
			const updated = await updateRcPolicyApi(overview.project.id, patch, overview.mode === "demo");
			setOverview((prev) => ({
				...prev,
				rcPolicy: {
					...(prev.rcPolicy ?? {
						mode: "balanced",
						maxCarryOverHops: 3,
						globalInvalidatePaths: [],
						targets: [],
						targetRoots: {},
					}),
					...updated,
				},
			}));
			const modeLabel =
				updated.mode === "strict"
					? "Strict (100 %)"
					: updated.mode === "surgical"
						? "Chirurgical"
						: "Équilibré";
			showToast(`Politique de transfert RC mise à jour : ${modeLabel}.`);
			if (overview.mode !== "demo") {
				await loadOverview(overview.project.id, route.demo);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur";
			showToast(`Impossible de mettre à jour la politique RC : ${msg}`, "error");
		}
	}

	async function handleUpdateAcpConfig(patch: UpdateAcpConfigPayload) {
		try {
			const updated = await updateProjectAcpConfigApi(
				overview.project.id,
				patch,
				overview.mode === "demo",
			);
			setOverview((prev) => ({
				...prev,
				acpConfig: updated,
			}));
			const labels: Record<AcpHarness, string> = {
				codex: "Codex",
				claude: "Claude",
				antigravity: "Antigravity (agy)",
				opencode: "OpenCode",
			};
			showToast(`Configuration ACP mise à jour : ${labels[updated.defaultHarness]} par défaut.`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur";
			showToast(`Impossible de mettre à jour la config ACP : ${msg}`, "error");
		}
	}

	async function handleSetFeatureAcpOverride(
		featureRef: string,
		harness: AcpHarness | null,
		model?: string | null,
	) {
		try {
			const updated = await setFeatureAcpOverrideApi(
				overview.project.id,
				{
					featureRef,
					harness,
					model,
					clear: harness === null && !model,
				},
				overview.mode === "demo",
			);
			setOverview((prev) => ({
				...prev,
				acpConfig: updated,
				features: prev.features.map((f) =>
					f.ref === featureRef ? { ...f, acpOverride: updated.featureOverrides[featureRef] } : f,
				),
			}));
			showToast(
				harness
					? `Intention ${featureRef} basculée sur ACP ${harness === "antigravity" ? "Antigravity (agy)" : harness}.`
					: `Intention ${featureRef} réinitialisée sur le réglage ACP du projet.`,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur";
			showToast(`Impossible de changer l'agent ACP : ${msg}`, "error");
		}
	}

	async function handleImportJudgments(items: Record<string, unknown>) {
		try {
			const res = await importLocalJudgmentsApi(
				overview.project.id,
				items,
				overview.mode === "demo",
			);
			showToast(
				`Import terminé : ${res.importedItems} jugement(s) et ${res.openedCards} carte(s) importés.`,
			);
			await loadOverview(overview.project.id, route.demo);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur d'import";
			showToast(`Échec de l'import : ${msg}`, "error");
		}
	}

	async function handleMergePr(prNumber: number, headSha?: string) {
		try {
			await mergePrApi(overview.project.id, prNumber, headSha, overview.mode === "demo");
			showToast(`PR #${prNumber} mergée sur son SHA exact.`);
			await loadOverview(overview.project.id, route.demo);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Merge refusé";
			showToast(`Merge PR #${prNumber} refusé : ${msg}`, "error");
		}
	}

	async function handleActivateCatalogRepo(repo: {
		id: string;
		name: string;
		fullName: string;
		defaultBranch: string;
		workflowMode: WorkflowMode;
	}) {
		try {
			const created = await registerProjectApi(
				{
					id: repo.id,
					name: repo.name,
					repo: repo.fullName,
					defaultBranch: repo.defaultBranch,
					workflowMode: repo.workflowMode,
				},
				overview.mode === "demo",
			);
			showToast(`Projet « ${created.name} » (${created.repo}) activé dans Rusuban.`);
			await loadOverview(overview.project.id, route.demo);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur d'activation";
			showToast(`Impossible d'activer ${repo.fullName} : ${msg}`, "error");
		}
	}

	async function handleUnregisterProject(projectId: string) {
		try {
			await unregisterProjectApi(projectId, overview.mode === "demo");
			showToast(`Projet « ${projectId} » retiré de l'espace Rusuban.`);
			const remaining = overview.projects.filter((p) => p.id !== projectId);
			const nextProjectId =
				projectId === overview.project.id ? remaining[0]?.id : overview.project.id;
			if (nextProjectId && nextProjectId !== overview.project.id) {
				navigate({
					projectId: nextProjectId,
					intentRef: undefined,
					bundleId: undefined,
					releaseTag: undefined,
				});
			} else {
				await loadOverview(nextProjectId, route.demo);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur de retrait";
			showToast(`Impossible de retirer ${projectId} : ${msg}`, "error");
		}
	}

	const activeReleaseTag = route.releaseTag || overview.activeReleaseTag;
	const activeRelease =
		overview.releases.find((r) => r.tag === activeReleaseTag) ?? overview.releases[0];
	const pendingCardsCount = overview.cards.filter((c) => c.status === "pending").length;
	const onlineRunnersCount = overview.runners.filter((r) => r.status !== "offline").length;
	const headerInfo = PILLAR_TITLES[route.pillar];
	const activeIntent = route.intentRef
		? overview.features.find((f) => f.ref === route.intentRef)
		: undefined;

	return (
		<div className="app-shell">
			{mobileNavOpen && (
				<button
					type="button"
					className="mobile-nav-backdrop"
					aria-label="Fermer le menu de navigation"
					onClick={() => setMobileNavOpen(false)}
				/>
			)}

			<Sidebar
				activePillar={route.pillar}
				qualitySubTab={route.qualitySubTab}
				onSelectPillar={(pillar) => navigate({ pillar, seekSec: null })}
				onSelectQualitySubTab={(subTab) =>
					navigate({ pillar: "quality", qualitySubTab: subTab, seekSec: null })
				}
				projects={overview.projects}
				activeProjectId={overview.project.id}
				onSelectProject={(projectId) =>
					navigate({
						projectId,
						intentRef: undefined,
						bundleId: undefined,
						releaseTag: undefined,
						seekSec: null,
					})
				}
				onOpenNewProject={() => {
					setMobileNavOpen(false);
					setNewProjectOpen(true);
				}}
				features={overview.features}
				selectedIntentRef={route.intentRef}
				onSelectIntent={(ref) => navigate({ intentRef: ref, seekSec: null })}
				onOpenNewIntent={() => {
					setMobileNavOpen(false);
					setNewIntentOpen(true);
				}}
				pendingCardsCount={pendingCardsCount}
				onlineRunnersCount={onlineRunnersCount}
				totalRunnersCount={overview.runners.length}
				rcVerdict={activeRelease?.verdict ?? "NEEDS_OWNER_DECISION"}
				activeReleaseTag={activeReleaseTag}
				githubConnected={
					overview.mode === "demo" ||
					(overview.maintainer?.githubAuthMode !== undefined &&
						overview.maintainer.githubAuthMode !== "unconfigured")
				}
				demoMode={overview.mode === "demo"}
				onToggleDemoMode={() => navigate({ demo: !route.demo })}
				mobileOpen={mobileNavOpen}
				onCloseMobile={() => setMobileNavOpen(false)}
			/>

			<div className="workspace">
				<header className="topbar">
					<div className="topbar-left">
						<div className="topbar-head-row">
							<button
								type="button"
								className="mobile-menu-btn"
								aria-label="Ouvrir le menu de navigation"
								aria-expanded={mobileNavOpen}
								onClick={() => setMobileNavOpen((prev) => !prev)}
							>
								☰
							</button>
							<nav className="breadcrumb-strip" aria-label="Fil d'Ariane">
								<button
									type="button"
									className="crumb-btn"
									onClick={() => navigate({ pillar: "workflow", intentRef: undefined })}
								>
									{overview.project.name}
								</button>
								<span className="crumb-sep" aria-hidden="true">
									/
								</span>
								{route.intentRef ? (
									<>
										<button
											type="button"
											className="crumb-btn active"
											onClick={() => navigate({ pillar: "workflow", intentRef: route.intentRef })}
										>
											{route.intentRef}
											{activeIntent ? ` · ${activeIntent.title}` : ""}
										</button>
										<button
											type="button"
											className="crumb-clear"
											title="Revenir à toutes les intentions"
											aria-label="Effacer le filtre d'intention"
											onClick={() => navigate({ intentRef: undefined })}
										>
											×
										</button>
									</>
								) : (
									<span className="crumb-muted">Toutes les intentions</span>
								)}
								<span className="crumb-sep" aria-hidden="true">
									/
								</span>
								<span className="crumb-current">
									{route.pillar === "quality"
										? `${headerInfo.title} · ${QUALITY_SUBTAB_LABELS[route.qualitySubTab]}`
										: headerInfo.title}
								</span>
							</nav>
						</div>
						<div className="topbar-title">
							<h1>{headerInfo.title}</h1>
							<span>{headerInfo.subtitle}</span>
						</div>
					</div>
					<div className="topbar-actions">
						{overview.maintainer && (
							<button
								type="button"
								className={`btn btn-sm ${overview.maintainer.mergeSwitch.armed ? "btn-approve" : ""}`}
								onClick={() =>
									void handleToggleMergeSwitch(!overview.maintainer?.mergeSwitch.armed)
								}
								title="Merge Switch propriétaire (FR-091)"
							>
								{overview.maintainer.mergeSwitch.armed ? "Merges : ARMÉS" : "Merges : PAUSE"}
							</button>
						)}
						{overview.project.repo && (
							<button
								type="button"
								className="btn btn-sm"
								disabled={syncingGitHub}
								onClick={() => void handleSyncGitHub()}
								title="Synchroniser PRs, Issues et .rusuban/ depuis GitHub"
							>
								{syncingGitHub ? "Sync GitHub..." : "↻ Sync GitHub"}
							</button>
						)}
						{activeReleaseTag && <span className="tag mono">{activeReleaseTag}</span>}
						<button
							type="button"
							className="btn btn-sm"
							disabled={loading}
							onClick={() => void loadOverview(overview.project.id, route.demo)}
						>
							{loading ? "Synchro..." : "Actualiser"}
						</button>
					</div>
				</header>

				<main className="stage-scroll">
					<ErrorBoundary
						resetKey={`${overview.project.id}:${route.pillar}:${route.qualitySubTab}:${route.bundleId ?? ""}:${activeReleaseTag}`}
						onReset={() => void loadOverview(overview.project.id, route.demo)}
					>
						{route.pillar === "workflow" && (
							<WorkflowView
								workflowMode={overview.maintainer?.workflowMode ?? overview.project.workflowMode}
								features={overview.features}
								cards={overview.cards}
								runs={overview.runs}
								selectedIntentRef={route.intentRef}
								onSelectIntent={(ref) => navigate({ pillar: "workflow", intentRef: ref })}
								onOpenNewIntent={() => setNewIntentOpen(true)}
								onJumpToIntentEvidence={(ref) =>
									navigate({
										pillar: "quality",
										qualitySubTab: "evidence",
										intentRef: ref,
										seekSec: null,
									})
								}
								onJumpToIntentRc={(rcTag) =>
									navigate({
										pillar: "rc",
										releaseTag: rcTag || activeReleaseTag || undefined,
									})
								}
								onAnswerCard={handleAnswerCard}
								onMergePr={handleMergePr}
								acpConfig={overview.acpConfig}
								onSetFeatureAcp={handleSetFeatureAcpOverride}
								onCancelRun={handleCancelRun}
							/>
						)}

						{route.pillar === "runners" && (
							<RunnersView
								runners={overview.runners}
								runs={overview.runs}
								onReleaseLease={handleReleaseLease}
								onCreateEnrollToken={handleCreateEnrollToken}
								onCancelRun={handleCancelRun}
							/>
						)}

						{route.pillar === "quality" && (
							<QualityControlView
								projectId={overview.project.id}
								demoMode={overview.mode === "demo"}
								selectedIntentRef={route.intentRef}
								onClearIntentFilter={() => navigate({ intentRef: undefined })}
								subTab={route.qualitySubTab}
								onSelectSubTab={(subTab) =>
									navigate({ pillar: "quality", qualitySubTab: subTab, seekSec: null })
								}
								refract={overview.refract}
								e2eRuns={overview.e2eRuns}
								evidenceBundles={overview.evidenceBundles}
								selectedBundleId={route.bundleId ?? overview.evidenceBundles[0]?.id ?? ""}
								onSelectBundle={(id) =>
									navigate({
										pillar: "quality",
										qualitySubTab: "evidence",
										bundleId: id,
										seekSec: null,
									})
								}
								seekSec={route.seekSec}
								onJumpToEvidence={handleJumpToEvidence}
								onCancelRun={handleCancelRun}
							/>
						)}

						{route.pillar === "rc" && (
							<RcPromotionView
								projectRepo={overview.project.repo}
								releases={overview.releases}
								activeReleaseTag={activeReleaseTag}
								rcPolicy={overview.rcPolicy}
								onSelectRelease={(tag) => {
									setOverview((prev) => ({ ...prev, activeReleaseTag: tag }));
									navigate({ pillar: "rc", releaseTag: tag });
								}}
								onUpdateRcPolicy={handleUpdateRcPolicy}
								evidenceBundles={overview.evidenceBundles}
								onGrantWaiver={handleGrantWaiver}
								onCutRc={handleCutRc}
								onOpenFullEvidence={(bundleId) => handleJumpToEvidence(bundleId, 0)}
							/>
						)}

						{route.pillar === "plugins" && (
							<PluginsRulesView
								project={overview.project}
								projects={overview.projects}
								maintainer={overview.maintainer}
								rcPolicy={overview.rcPolicy}
								acpConfig={overview.acpConfig}
								runners={overview.runners}
								demoMode={overview.mode === "demo"}
								onNotify={showToast}
								onSyncNow={handleSyncGitHub}
								onToggleMergeSwitch={handleToggleMergeSwitch}
								onChangeWorkflowMode={handleChangeWorkflowMode}
								onUpdateRcPolicy={handleUpdateRcPolicy}
								onUpdateAcpConfig={handleUpdateAcpConfig}
								onImportJudgments={handleImportJudgments}
								onActivateRepo={handleActivateCatalogRepo}
								onUnregisterProject={handleUnregisterProject}
								onSelectProject={(projectId) =>
									navigate({
										projectId,
										pillar: "workflow",
										intentRef: undefined,
										bundleId: undefined,
										releaseTag: undefined,
										seekSec: null,
									})
								}
							/>
						)}
					</ErrorBoundary>
				</main>
			</div>

			{newProjectOpen && (
				<div
					className="modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label="Enregistrer un projet"
				>
					<div className="modal-card">
						<div className="modal-head">
							<h2>Enregistrer un nouveau projet</h2>
							<button type="button" className="btn btn-sm" onClick={() => setNewProjectOpen(false)}>
								Fermer
							</button>
						</div>
						<form
							onSubmit={handleRegisterProject}
							style={{ display: "flex", flexDirection: "column", gap: 12 }}
						>
							<div className="form-grid">
								<div className="field">
									<label htmlFor="proj-id">Identifiant (slug URL)</label>
									<input
										id="proj-id"
										type="text"
										required
										placeholder="ex: openscreen"
										value={projId}
										onChange={(e) => setProjId(e.target.value)}
									/>
								</div>
								<div className="field">
									<label htmlFor="proj-name">Nom d&apos;affichage</label>
									<input
										id="proj-name"
										type="text"
										required
										placeholder="ex: OpenScreen"
										value={projName}
										onChange={(e) => setProjName(e.target.value)}
									/>
								</div>
							</div>
							<div className="form-grid">
								<div className="field">
									<label htmlFor="proj-repo">Dépôt GitHub (owner/repo)</label>
									<input
										id="proj-repo"
										type="text"
										placeholder="ex: owner/repo"
										value={projRepo}
										onChange={(e) => setProjRepo(e.target.value)}
									/>
								</div>
								<div className="field">
									<label htmlFor="proj-branch">Branche par défaut</label>
									<input
										id="proj-branch"
										type="text"
										value={projBranch}
										onChange={(e) => setProjBranch(e.target.value)}
									/>
								</div>
							</div>
							<div className="field">
								<label htmlFor="proj-mode">Mode de workflow</label>
								<select
									id="proj-mode"
									value={projMode}
									onChange={(e) => setProjMode(e.target.value as WorkflowMode)}
								>
									<option value="release-train">
										Release Train (Client lourd / SDK : Intention → Mergé sur main, puis coupe RC)
									</option>
									<option value="continuous">
										Continu (Web / SaaS : Intention → RC → Delivery)
									</option>
								</select>
							</div>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
								<button type="button" className="btn" onClick={() => setNewProjectOpen(false)}>
									Annuler
								</button>
								<button
									type="submit"
									className="btn btn-primary"
									disabled={savingProject || !projId.trim() || !projName.trim()}
								>
									{savingProject ? "Enregistrement..." : "Enregistrer le projet"}
								</button>
							</div>
						</form>
					</div>
				</div>
			)}

			{newIntentOpen && (
				<div
					className="modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label="Nouvelle intention"
				>
					<div className="modal-card">
						<div className="modal-head">
							<h2>Nouvelle intention — {overview.project.name}</h2>
							<button type="button" className="btn btn-sm" onClick={() => setNewIntentOpen(false)}>
								Fermer
							</button>
						</div>
						<form
							onSubmit={handleCreateIntent}
							style={{ display: "flex", flexDirection: "column", gap: 12 }}
						>
							<div className="form-grid">
								<div className="field">
									<label htmlFor="intent-ref">Référence</label>
									<input
										id="intent-ref"
										type="text"
										required
										placeholder="ex: #1850 ou INT-01"
										value={intentRef}
										onChange={(e) => setIntentRef(e.target.value)}
									/>
								</div>
								<div className="field">
									<label htmlFor="intent-tier">Tier SDLC</label>
									<select
										id="intent-tier"
										value={intentTier}
										onChange={(e) => setIntentTier(Number(e.target.value) as Tier)}
									>
										<option value={0}>Tier 0 — Correctif rapide (Dev → CI → RC)</option>
										<option value={1}>Tier 1 — Fonctionnalité standard (+ Spec &amp; QA)</option>
										<option value={2}>Tier 2 — Parcours critique (+ Maquette UX)</option>
									</select>
								</div>
							</div>
							<div className="field">
								<label htmlFor="intent-title">Titre de l&apos;intention</label>
								<input
									id="intent-title"
									type="text"
									required
									placeholder="ex: Export HDR 60fps sans frame figée"
									value={intentTitle}
									onChange={(e) => setIntentTitle(e.target.value)}
								/>
							</div>
							<div className="field">
								<label htmlFor="intent-branch">Branche Git (optionnelle)</label>
								<input
									id="intent-branch"
									type="text"
									placeholder="ex: feat/hdr-export-60fps"
									value={intentBranch}
									onChange={(e) => setIntentBranch(e.target.value)}
								/>
							</div>
							<div className="field">
								<label htmlFor="intent-summary">Résumé du besoin</label>
								<textarea
									id="intent-summary"
									rows={3}
									placeholder="Décrivez le résultat attendu et les critères clés..."
									value={intentSummary}
									onChange={(e) => setIntentSummary(e.target.value)}
								/>
							</div>
							<div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
								<button type="button" className="btn" onClick={() => setNewIntentOpen(false)}>
									Annuler
								</button>
								<button
									type="submit"
									className="btn btn-primary"
									disabled={savingIntent || !intentRef.trim() || !intentTitle.trim()}
								>
									{savingIntent ? "Création..." : "Créer l'intention"}
								</button>
							</div>
						</form>
					</div>
				</div>
			)}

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
