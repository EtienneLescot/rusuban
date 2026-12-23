import type { E2eRun, EvidenceBundle, QualitySubTab, RefractSummary } from "../types/factory";
import { E2eTab } from "./E2eTab";
import { EvidenceViewerTab } from "./EvidenceViewerTab";
import { RefractTab } from "./RefractTab";

interface QualityControlViewProps {
	subTab: QualitySubTab;
	onSelectSubTab: (tab: QualitySubTab) => void;
	refract: RefractSummary;
	e2eRuns: E2eRun[];
	evidenceBundles: EvidenceBundle[];
	selectedBundleId: string;
	onSelectBundle: (bundleId: string) => void;
	seekSec: number | null;
	onJumpToEvidence: (bundleId: string, seekSec: number) => void;
}

export function QualityControlView({
	subTab,
	onSelectSubTab,
	refract,
	e2eRuns,
	evidenceBundles,
	selectedBundleId,
	onSelectBundle,
	seekSec,
	onJumpToEvidence,
}: QualityControlViewProps) {
	return (
		<div>
			<div className="subtabs" role="tablist" aria-label="Sous-onglets Tests">
				<button
					type="button"
					role="tab"
					aria-selected={subTab === "refract"}
					onClick={() => onSelectSubTab("refract")}
				>
					Refract
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={subTab === "e2e"}
					onClick={() => onSelectSubTab("e2e")}
				>
					Tests E2E computer-use
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={subTab === "evidence"}
					onClick={() => onSelectSubTab("evidence")}
				>
					Dossier de preuve (3-OS)
				</button>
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

			{subTab === "e2e" && <E2eTab runs={e2eRuns} onJumpToEvidence={onJumpToEvidence} />}

			{subTab === "evidence" && (
				<EvidenceViewerTab
					bundles={evidenceBundles}
					selectedBundleId={selectedBundleId}
					onSelectBundle={onSelectBundle}
					initialSeekSec={seekSec}
				/>
			)}
		</div>
	);
}
