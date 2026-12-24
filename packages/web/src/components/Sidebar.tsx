import { buildDashboardHref, isModifiedNavigationClick } from "../lib/router";
import type {
	FeaturePipelineItem,
	PillarId,
	ProjectSummary,
	QualitySubTab,
	RcVerdict,
} from "../types/factory";

interface SidebarProps {
	activePillar: PillarId;
	qualitySubTab: QualitySubTab;
	onSelectPillar: (pillar: PillarId) => void;
	onSelectQualitySubTab: (subTab: QualitySubTab) => void;
	projects: ProjectSummary[];
	activeProjectId: string;
	onSelectProject: (projectId: string) => void;
	onOpenNewProject: () => void;
	features: FeaturePipelineItem[];
	selectedIntentRef?: string;
	onSelectIntent: (intentRef: string | undefined) => void;
	onOpenNewIntent: () => void;
	pendingCardsCount: number;
	onlineRunnersCount: number;
	totalRunnersCount: number;
	rcVerdict: RcVerdict;
	activeReleaseTag: string;
	githubConnected: boolean;
	demoMode: boolean;
	onToggleDemoMode: () => void;
	mobileOpen?: boolean;
	onCloseMobile?: () => void;
}

const VERDICT_BADGE: Record<RcVerdict, { label: string; cls: string }> = {
	PROMOTE_READY: { label: "READY", cls: "ok" },
	BLOCKED_CUT_NEXT_RC: { label: "BLOCKED", cls: "blocked" },
	NEEDS_OWNER_DECISION: { label: "DECISION", cls: "alert" },
};

export function Sidebar({
	activePillar,
	qualitySubTab,
	onSelectPillar,
	onSelectQualitySubTab,
	projects,
	activeProjectId,
	onSelectProject,
	onOpenNewProject,
	features,
	selectedIntentRef,
	onSelectIntent,
	onOpenNewIntent,
	pendingCardsCount,
	onlineRunnersCount,
	totalRunnersCount,
	rcVerdict,
	activeReleaseTag,
	githubConnected,
	demoMode,
	onToggleDemoMode,
	mobileOpen = false,
	onCloseMobile,
}: SidebarProps) {
	const verdictBadge = VERDICT_BADGE[rcVerdict];

	const hrefFor = (pillar: PillarId, subTab: QualitySubTab = qualitySubTab) =>
		buildDashboardHref({
			projectId: activeProjectId,
			intentRef: selectedIntentRef,
			pillar,
			qualitySubTab: subTab,
			releaseTag: pillar === "rc" ? activeReleaseTag || undefined : undefined,
			seekSec: null,
			demo: demoMode,
		});

	return (
		<aside
			className={`sidebar ${mobileOpen ? "mobile-open" : ""}`}
			aria-label="Navigation principale Rusuban"
		>
			<div className="brand-block">
				<span className="seal" lang="ja" aria-hidden="true">
					番
				</span>
				<div className="brand-text">
					<strong>Rusuban</strong>
					<span>Rusuban Cloud</span>
				</div>
				{onCloseMobile && (
					<button
						type="button"
						className="sidebar-close-btn"
						aria-label="Fermer le menu"
						onClick={onCloseMobile}
					>
						×
					</button>
				)}
			</div>

			<section className="hierarchy-block" aria-label="Hiérarchie Projet et Intention">
				<div className="project-picker">
					<div className="picker-head">
						<label htmlFor="project-select">1 · Projet</label>
						<button
							type="button"
							className="picker-add-btn"
							onClick={onOpenNewProject}
							title="Enregistrer un nouveau projet"
							aria-label="Nouveau projet"
						>
							+ Projet
						</button>
					</div>
					<select
						id="project-select"
						value={activeProjectId}
						onChange={(e) => onSelectProject(e.target.value)}
					>
						{projects.map((p) => (
							<option key={p.id} value={p.id}>
								{p.repo ? `${p.name} (${p.repo})` : p.name}
							</option>
						))}
					</select>
				</div>

				<div className="intent-picker">
					<div className="picker-head">
						<label htmlFor="intent-select">2 · Intention</label>
						<button
							type="button"
							className="picker-add-btn"
							onClick={onOpenNewIntent}
							title="Créer une nouvelle intention dans ce projet"
							aria-label="Nouvelle intention"
						>
							+ Intention
						</button>
					</div>
					<select
						id="intent-select"
						value={selectedIntentRef ?? ""}
						onChange={(e) => onSelectIntent(e.target.value || undefined)}
					>
						<option value="">Toutes les intentions ({features.length})</option>
						{features.map((f) => (
							<option key={f.id} value={f.ref}>
								{f.ref} · {f.title} (T{f.tier})
							</option>
						))}
					</select>
				</div>
			</section>

			<nav className="nav-section" aria-label="Les 4 piliers">
				<span className="nav-label">Piliers</span>

				<a
					href={hrefFor("workflow")}
					className="nav-item"
					aria-current={activePillar === "workflow" ? "page" : undefined}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectPillar("workflow");
					}}
				>
					<span className="nav-item-main">
						<span>Workflow</span>
					</span>
					{pendingCardsCount > 0 && (
						<span className="nav-badge alert" title="Cartes en attente de décision">
							{pendingCardsCount}
						</span>
					)}
				</a>

				<a
					href={hrefFor("runners")}
					className="nav-item"
					aria-current={activePillar === "runners" ? "page" : undefined}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectPillar("runners");
					}}
				>
					<span className="nav-item-main">
						<span>Runners &amp; machines de dev</span>
					</span>
					<span className="nav-badge">
						{onlineRunnersCount}/{totalRunnersCount}
					</span>
				</a>

				<a
					href={hrefFor("quality", qualitySubTab)}
					className="nav-item"
					aria-current={activePillar === "quality" ? "page" : undefined}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectPillar("quality");
					}}
				>
					<span className="nav-item-main">
						<span>Contrôle qualité</span>
					</span>
					<span className="nav-badge">Tests</span>
				</a>

				<fieldset className="nav-sublist fieldset-reset" aria-label="Tests">
					<a
						href={hrefFor("quality", "refract")}
						className="nav-subitem"
						aria-current={
							activePillar === "quality" && qualitySubTab === "refract" ? "true" : undefined
						}
						onClick={(e) => {
							if (isModifiedNavigationClick(e)) return;
							e.preventDefault();
							onSelectQualitySubTab("refract");
						}}
					>
						<span>Refract</span>
					</a>
					<a
						href={hrefFor("quality", "e2e")}
						className="nav-subitem"
						aria-current={
							activePillar === "quality" && qualitySubTab === "e2e" ? "true" : undefined
						}
						onClick={(e) => {
							if (isModifiedNavigationClick(e)) return;
							e.preventDefault();
							onSelectQualitySubTab("e2e");
						}}
					>
						<span>Tests E2E computer-use</span>
					</a>
					<a
						href={hrefFor("quality", "evidence")}
						className="nav-subitem"
						aria-current={
							activePillar === "quality" && qualitySubTab === "evidence" ? "true" : undefined
						}
						onClick={(e) => {
							if (isModifiedNavigationClick(e)) return;
							e.preventDefault();
							onSelectQualitySubTab("evidence");
						}}
					>
						<span>Dossier de preuve</span>
					</a>
				</fieldset>

				<a
					href={hrefFor("rc")}
					className="nav-item"
					aria-current={activePillar === "rc" ? "page" : undefined}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectPillar("rc");
					}}
				>
					<span className="nav-item-main">
						<span>RC &amp; promotion</span>
					</span>
					{activeReleaseTag ? (
						<span className={`nav-badge ${verdictBadge.cls}`} title={activeReleaseTag}>
							{verdictBadge.label}
						</span>
					) : (
						<span className="nav-badge">—</span>
					)}
				</a>

				<span className="nav-label" style={{ marginTop: 8 }}>
					Intégrations
				</span>

				<a
					href={hrefFor("plugins")}
					className="nav-item"
					aria-current={activePillar === "plugins" ? "page" : undefined}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectPillar("plugins");
					}}
				>
					<span className="nav-item-main">
						<span>Plugins &amp; Règles</span>
					</span>
					<span className={`nav-badge ${githubConnected ? "ok" : "alert"}`}>
						{githubConnected ? "GitHub" : "Setup"}
					</span>
				</a>
			</nav>

			<div className="sidebar-foot">
				<div className={`mode-pill ${demoMode ? "demo" : ""}`}>
					<span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
						<span className={`dot ${demoMode ? "vermilion pulse" : "pulse"}`} />
						<span>{demoMode ? "Mode Démo" : "Cloud Live"}</span>
					</span>
					<button
						type="button"
						className="btn btn-sm"
						onClick={onToggleDemoMode}
						title="Basculer entre données démo et API Cloud"
					>
						{demoMode ? "Live" : "Démo"}
					</button>
				</div>
			</div>
		</aside>
	);
}
