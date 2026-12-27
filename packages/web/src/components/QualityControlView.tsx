import { buildDashboardHref, isModifiedNavigationClick } from "../lib/router";
import type { E2eRun, EvidenceBundle, QualitySubTab, RefractSummary } from "../types/factory";
import { E2eTab } from "./E2eTab";
import { EvidenceViewerTab } from "./EvidenceViewerTab";
import { RefractTab } from "./RefractTab";

interface QualityControlViewProps {
	projectId: string;
	demoMode: boolean;
	selectedIntentRef?: string;
	onClearIntentFilter?: () => void;
	subTab: QualitySubTab;
	onSelectSubTab: (tab: QualitySubTab) => void;
	refract: RefractSummary;
	e2eRuns: E2eRun[];
	evidenceBundles: EvidenceBundle[];
	selectedBundleId: string;
	onSelectBundle: (bundleId: string) => void;
	seekSec: number | null;
	onJumpToEvidence: (bundleId: string, seekSec: number) => void;
	onCancelRun?: (runId: string) => Promise<void>;
}

export function QualityControlView({
	projectId,
	demoMode,
	selectedIntentRef,
	onClearIntentFilter,
	subTab,
	onSelectSubTab,
	refract,
	e2eRuns,
	evidenceBundles,
	selectedBundleId,
	onSelectBundle,
	seekSec,
	onJumpToEvidence,
	onCancelRun,
}: QualityControlViewProps) {
	const tabHref = (tab: QualitySubTab) =>
		buildDashboardHref({
			projectId,
			intentRef: selectedIntentRef,
			pillar: "quality",
			qualitySubTab: tab,
			bundleId: tab === "evidence" ? selectedBundleId || undefined : undefined,
			seekSec: null,
			demo: demoMode,
		});

	return (
		<div>
			<div className="subtabs" role="tablist" aria-label="Sous-onglets Tests">
				<a
					href={tabHref("refract")}
					role="tab"
					aria-selected={subTab === "refract"}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectSubTab("refract");
					}}
				>
					Refract
				</a>
				<a
					href={tabHref("e2e")}
					role="tab"
					aria-selected={subTab === "e2e"}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectSubTab("e2e");
					}}
				>
					Tests E2E computer-use
				</a>
				<a
					href={tabHref("evidence")}
					role="tab"
					aria-selected={subTab === "evidence"}
					onClick={(e) => {
						if (isModifiedNavigationClick(e)) return;
						e.preventDefault();
						onSelectSubTab("evidence");
					}}
				>
					Dossier de preuve (3-OS)
				</a>
			</div>

			{subTab === "refract" && (
				<RefractTab
					refract={refract}
					onInspectBundle={(scenarioId) => {
						const match = evidenceBundles.find((b) => b.scenarioId === scenarioId);
						onJumpToEvidence(match?.id ?? evidenceBundles[0]?.id ?? "", 0);
					}}
				/>
			)}

			{subTab === "e2e" && (
				<E2eTab
					runs={e2eRuns}
					onJumpToEvidence={onJumpToEvidence}
					onCancelRun={onCancelRun}
					selectedIntentRef={selectedIntentRef}
					onClearIntentFilter={onClearIntentFilter}
				/>
			)}

			{subTab === "evidence" && (
				<EvidenceViewerTab
					bundles={evidenceBundles}
					selectedBundleId={selectedBundleId}
					onSelectBundle={onSelectBundle}
					initialSeekSec={seekSec}
					selectedIntentRef={selectedIntentRef}
					onClearIntentFilter={onClearIntentFilter}
				/>
			)}
		</div>
	);
}
