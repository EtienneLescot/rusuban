import type { PillarId, ProjectSummary, QualitySubTab, RcVerdict } from "../types/factory";

interface SidebarProps {
	activePillar: PillarId;
	qualitySubTab: QualitySubTab;
	onSelectPillar: (pillar: PillarId) => void;
	onSelectQualitySubTab: (subTab: QualitySubTab) => void;
	projects: ProjectSummary[];
	activeProjectId: string;
	onSelectProject: (projectId: string) => void;
	pendingCardsCount: number;
	onlineRunnersCount: number;
	totalRunnersCount: number;
	rcVerdict: RcVerdict;
	activeReleaseTag: string;
	demoMode: boolean;
	onToggleDemoMode: () => void;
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
	pendingCardsCount,
	onlineRunnersCount,
	totalRunnersCount,
	rcVerdict,
	activeReleaseTag,
	demoMode,
	onToggleDemoMode,
}: SidebarProps) {
	const verdictBadge = VERDICT_BADGE[rcVerdict];

	return (
		<aside className="sidebar" aria-label="Navigation principale Rusuban">
			<div className="brand-block">
				<span className="seal" lang="ja" aria-hidden="true">
					番
				</span>
				<div className="brand-text">
					<strong>Rusuban</strong>
					<span>Rusuban Cloud</span>
				</div>
			</div>

			<div className="project-picker">
				<label htmlFor="project-select">Projet</label>
				<select
					id="project-select"
					value={activeProjectId}
					onChange={(e) => onSelectProject(e.target.value)}
				>
					{projects.map((p) => (
						<option key={p.id} value={p.id}>
							{p.name} ({p.repo})
						</option>
					))}
				</select>
			</div>

			<nav className="nav-section" aria-label="Les 4 piliers">
				<span className="nav-label">Piliers</span>

				<button
					type="button"
					className="nav-item"
					aria-current={activePillar === "workflow" ? "page" : undefined}
					onClick={() => onSelectPillar("workflow")}
				>
					<span className="nav-item-main">
						<span>Workflow</span>
					</span>
					{pendingCardsCount > 0 && (
						<span className="nav-badge alert" title="Cartes en attente de décision">
							{pendingCardsCount}
						</span>
					)}
				</button>

				<button
					type="button"
					className="nav-item"
					aria-current={activePillar === "runners" ? "page" : undefined}
					onClick={() => onSelectPillar("runners")}
				>
					<span className="nav-item-main">
						<span>Runners &amp; machines de dev</span>
					</span>
					<span className="nav-badge">
						{onlineRunnersCount}/{totalRunnersCount}
					</span>
				</button>

				<button
					type="button"
					className="nav-item"
					aria-current={activePillar === "quality" ? "page" : undefined}
					onClick={() => onSelectPillar("quality")}
				>
					<span className="nav-item-main">
						<span>Contrôle qualité</span>
					</span>
					<span className="nav-badge">Tests</span>
				</button>

				<fieldset className="nav-sublist fieldset-reset" aria-label="Tests">
					<button
						type="button"
						className="nav-subitem"
						aria-current={
							activePillar === "quality" && qualitySubTab === "refract" ? "true" : undefined
						}
						onClick={() => {
							onSelectPillar("quality");
							onSelectQualitySubTab("refract");
						}}
					>
						<span>Refract</span>
					</button>
					<button
						type="button"
						className="nav-subitem"
						aria-current={
							activePillar === "quality" && qualitySubTab === "e2e" ? "true" : undefined
						}
						onClick={() => {
							onSelectPillar("quality");
							onSelectQualitySubTab("e2e");
						}}
					>
						<span>Tests E2E computer-use</span>
					</button>
					<button
						type="button"
						className="nav-subitem"
						aria-current={
							activePillar === "quality" && qualitySubTab === "evidence" ? "true" : undefined
						}
						onClick={() => {
							onSelectPillar("quality");
							onSelectQualitySubTab("evidence");
						}}
					>
						<span>Dossier de preuve</span>
					</button>
				</fieldset>

				<button
					type="button"
					className="nav-item"
					aria-current={activePillar === "rc" ? "page" : undefined}
					onClick={() => onSelectPillar("rc")}
				>
					<span className="nav-item-main">
						<span>RC &amp; promotion</span>
					</span>
					<span className={`nav-badge ${verdictBadge.cls}`} title={activeReleaseTag}>
						{verdictBadge.label}
					</span>
				</button>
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
