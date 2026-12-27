import type {
	DashboardOverview,
	NotificationDeliveryRecord,
	NotificationEventKind,
	PhaseDefinition,
	PublicNotificationChannel,
	RcPriority,
	RcReleaseCampaign,
	RcVerdict,
	RunnerOs,
	WorkflowMode,
} from "../types/factory";

export const NOTIFICATION_EVENT_KINDS: NotificationEventKind[] = [
	"run.completed",
	"run.failed",
	"run.stalled",
	"runner.dropped",
	"rc.gate_changed",
	"decision.required",
];

export function maskWebhookUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	try {
		const parsed = new URL(trimmed);
		const segments = parsed.pathname.split("/").filter(Boolean);
		if (segments.length === 0) {
			return `${parsed.origin}/••••`;
		}
		const last = segments[segments.length - 1] ?? "";
		const suffix = last.length > 4 ? last.slice(-4) : "";
		const prefix = segments.length > 1 ? `/${segments.slice(0, -1).join("/")}` : "";
		return `${parsed.origin}${prefix}/••••${suffix}`;
	} catch {
		return "https://••••";
	}
}

export function buildDemoNotificationChannels(projectId: string): PublicNotificationChannel[] {
	return [
		{
			id: `ch-discord-${projectId}`,
			projectId,
			name: "Discord #rusuban-alerts",
			kind: "discord",
			maskedUrl: "https://discord.com/api/webhooks/129483/••••k9Qx",
			hasSecret: false,
			events: [
				"run.failed",
				"run.stalled",
				"runner.dropped",
				"rc.gate_changed",
				"decision.required",
			],
			enabled: true,
			createdAt: "2026-12-20T09:15:00Z",
			updatedAt: "2026-12-23T08:40:00Z",
		},
		{
			id: `ch-ntfy-${projectId}`,
			projectId,
			name: "ntfy.sh Mobile Push",
			kind: "ntfy",
			maskedUrl: "https://ntfy.sh/••••-ops",
			hasSecret: true,
			events: ["run.stalled", "decision.required"],
			enabled: true,
			createdAt: "2026-12-21T14:22:00Z",
			updatedAt: "2026-12-23T09:10:00Z",
		},
	];
}

export function buildDemoNotificationDeliveries(projectId: string): NotificationDeliveryRecord[] {
	return [
		{
			id: `del-stalled-${projectId}`,
			projectId,
			channelId: `ch-discord-${projectId}`,
			channelName: "Discord #rusuban-alerts",
			kind: "discord",
			eventType: "run.stalled",
			title: "Run run-win-stalled-902 bloqué (aucun heartbeat depuis 185s)",
			status: "sent",
			httpStatus: 204,
			createdAt: "2026-12-23T10:06:12Z",
		},
		{
			id: `del-decision-${projectId}`,
			projectId,
			channelId: `ch-ntfy-${projectId}`,
			channelName: "ntfy.sh Mobile Push",
			kind: "ntfy",
			eventType: "decision.required",
			title: "Waiver P1 requis pour wayland-hidpi-150",
			status: "sent",
			httpStatus: 200,
			createdAt: "2026-12-23T09:57:04Z",
		},
		{
			id: `del-rc-rate-${projectId}`,
			projectId,
			channelId: `ch-discord-${projectId}`,
			channelName: "Discord #rusuban-alerts",
			kind: "discord",
			eventType: "rc.gate_changed",
			title: "Verdict v2.6.0-rc.2 passé à NEEDS_OWNER_DECISION",
			status: "failed",
			httpStatus: 429,
			error: "Rate limited by remote webhook",
			createdAt: "2026-12-23T09:16:30Z",
		},
	];
}

export const SDLC_PHASES: PhaseDefinition[] = [
	{ id: "discovery", label: "Discovery", shortLabel: "Disc" },
	{ id: "mockup", label: "Maquette", shortLabel: "Maq" },
	{ id: "spec", label: "Spec", shortLabel: "Spec" },
	{ id: "dev", label: "Dev", shortLabel: "Dev" },
	{ id: "ci", label: "CI", shortLabel: "CI" },
	{ id: "qa_critical", label: "QA Critique", shortLabel: "QA" },
	{ id: "rc", label: "RC", shortLabel: "RC" },
	{ id: "delivered", label: "Delivery", shortLabel: "Deliv" },
];

export const SDLC_PHASES_RELEASE_TRAIN: PhaseDefinition[] = [
	{ id: "discovery", label: "Prétriage", shortLabel: "Triage" },
	{ id: "mockup", label: "Maquette", shortLabel: "Maq" },
	{ id: "spec", label: "Spec", shortLabel: "Spec" },
	{ id: "dev", label: "Dev", shortLabel: "Dev" },
	{ id: "ci", label: "CI", shortLabel: "CI" },
	{ id: "qa_critical", label: "QA Critique", shortLabel: "QA" },
	{ id: "merged", label: "Mergé (main)", shortLabel: "Main" },
];

export function getPhasesForMode(mode?: WorkflowMode): PhaseDefinition[] {
	return mode === "release-train" ? SDLC_PHASES_RELEASE_TRAIN : SDLC_PHASES;
}

export const PLATFORM_ORDER: RunnerOs[] = ["macos", "linux", "windows"];

export const PLATFORM_LABELS: Record<RunnerOs, string> = {
	macos: "macOS Cloud",
	linux: "Linux",
	windows: "Windows",
};

export function recomputeReleaseVerdict(campaign: RcReleaseCampaign): RcReleaseCampaign {
	let p0Passed = 0;
	let p0Total = 0;
	let carriedOver = 0;
	let stale = 0;
	let waived = 0;
	let failed = 0;
	const blockingReasons: string[] = [];
	let needsOwnerDecision = false;

	for (const row of campaign.scenarios) {
		for (const os of PLATFORM_ORDER) {
			const cell = row.cells[os];
			if (!cell) continue;
			if (row.priority === "P0") {
				p0Total += 1;
				if (cell.status === "PASS") {
					p0Passed += 1;
				}
			}
			if (cell.status === "CARRIED_OVER") carriedOver += 1;
			if (cell.status === "STALE") {
				stale += 1;
				blockingReasons.push(
					`${row.id} (${PLATFORM_LABELS[os]}) : STALE — ${cell.staleReason ?? "watchPath modifié"}`,
				);
			}
			if (cell.status === "WAIVED") waived += 1;
			if (cell.status === "FAIL") {
				failed += 1;
				if (row.priority === "P0" || row.gate === "smoke-core" || row.gate === "release-blocker") {
					blockingReasons.push(`${row.priority} blocker : ${row.title} (${PLATFORM_LABELS[os]})`);
				} else {
					needsOwnerDecision = true;
					blockingReasons.push(
						`${row.priority} en attente de waiver : ${row.title} (${PLATFORM_LABELS[os]})`,
					);
				}
			}
			if (!cell.sha256Verified) {
				blockingReasons.push(`SHA-256 non vérifié sur ${PLATFORM_LABELS[os]} (${row.id})`);
			}
		}
	}

	const hasHardBlocker =
		p0Passed < p0Total ||
		stale > 0 ||
		campaign.scenarios.some((row) =>
			PLATFORM_ORDER.some((os) => {
				const cell = row.cells[os];
				if (!cell) return false;
				return (
					!cell.sha256Verified ||
					(cell.status === "FAIL" &&
						(row.priority === "P0" || row.gate === "smoke-core" || row.gate === "release-blocker"))
				);
			}),
		);

	let verdict: RcVerdict = "PROMOTE_READY";
	if (hasHardBlocker) {
		verdict = "BLOCKED_CUT_NEXT_RC";
	} else if (needsOwnerDecision) {
		verdict = "NEEDS_OWNER_DECISION";
	}

	return {
		...campaign,
		verdict,
		blockingReasons,
		counts: {
			p0Passed,
			p0Total,
			carriedOver,
			stale,
			waived,
			failed,
		},
	};
}

export const PRIORITY_ORDER: Record<RcPriority, number> = {
	P0: 0,
	P1: 1,
	P2: 2,
	P3: 3,
};

export function buildDemoOverview(
	projectId = "openscreen",
	releaseTag = "v2.6.0-rc.2",
): DashboardOverview {
	const shaMac = "8f4c2a19d07e6b31a490c11e8f3b22d9a04e1c7b9031f2a4b6d8e0123456789a";
	const shaLinux = "3d91e04b7c82a19f5520d4e6a781c3b2e904f5a6c7d8e9f0123456789abcdef0";
	const shaWin = "b72a8c50e19f3d44a612c9e0b873f4d1a2e5c6b7d8e9f01234567890abcdef12";

	const rawReleasesInput: RcReleaseCampaign[] = [
		{
			tag: "v2.6.0-rc.1",
			project: projectId,
			commitSha: "9c41f0a",
			verdict: "BLOCKED_CUT_NEXT_RC",
			blockingReasons: [],
			githubIssueNumber: 414,
			githubIssueUrl: "https://github.com/example-org/openscreen/issues/414",
			createdAt: "2026-12-21T16:40:00Z",
			expectedSha256: { macos: shaMac, linux: shaLinux, windows: shaWin },
			counts: { p0Passed: 0, p0Total: 0, carriedOver: 0, stale: 0, waived: 0, failed: 0 },
			scenarios: [
				{
					id: "timeline-scrubbing",
					domain: "Timeline & Scrubbing",
					title: "Scrub fluide timeline 60fps + préview synchro",
					priority: "P0",
					gate: "smoke-core",
					mode: "animated-sequence",
					watchPaths: ["src/timeline/**", "rust/compositor/**"],
					cells: {
						macos: {
							scenarioId: "timeline-scrubbing",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.994 · 0 freeze frame",
						},
						linux: {
							scenarioId: "timeline-scrubbing",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: "deadbeef00000000000000000000000000000000000000000000000000000000",
							sha256Verified: false,
							durationSec: 4.0,
							summary: "Binaire AppImage périmé — SHA-256 discordant",
						},
						windows: {
							scenarioId: "timeline-scrubbing",
							platform: "windows",
							status: "FAIL",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "Freeze frame run = 6 à 00:02.4s (>2)",
						},
					},
				},
				{
					id: "hud-click-through",
					domain: "Capture & HUD",
					title: "HUD click-through + capture ScreenCaptureKit/WGC",
					priority: "P0",
					gate: "smoke-core",
					mode: "animated-sequence",
					watchPaths: ["electron/windows.ts", "electron/native/**"],
					cells: {
						macos: {
							scenarioId: "hud-click-through",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "Hit-test curseur OK · contenu exclu",
						},
						linux: {
							scenarioId: "hud-click-through",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "PipeWire portal capture OK",
						},
						windows: {
							scenarioId: "hud-click-through",
							platform: "windows",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SetWindowDisplayAffinity OK",
						},
					},
				},
			],
		},
		{
			tag: "v2.6.0-rc.2",
			project: projectId,
			commitSha: "e73b218",
			verdict: "NEEDS_OWNER_DECISION",
			blockingReasons: [],
			githubIssueNumber: 418,
			githubIssueUrl: "https://github.com/example-org/openscreen/issues/418",
			createdAt: "2026-12-23T09:15:00Z",
			expectedSha256: { macos: shaMac, linux: shaLinux, windows: shaWin },
			counts: { p0Passed: 0, p0Total: 0, carriedOver: 0, stale: 0, waived: 0, failed: 0 },
			scenarios: [
				{
					id: "timeline-scrubbing",
					domain: "Timeline & Scrubbing",
					title: "Scrub fluide timeline 60fps + préview synchro",
					priority: "P0",
					gate: "smoke-core",
					mode: "animated-sequence",
					watchPaths: ["src/timeline/**", "rust/compositor/**"],
					cells: {
						macos: {
							scenarioId: "timeline-scrubbing",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.996 · 0 freeze frame",
						},
						linux: {
							scenarioId: "timeline-scrubbing",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.991 · 1 freeze frame max",
						},
						windows: {
							scenarioId: "timeline-scrubbing",
							platform: "windows",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.989 · 1 freeze frame max",
						},
					},
				},
				{
					id: "hud-click-through",
					domain: "Capture & HUD",
					title: "HUD click-through + capture ScreenCaptureKit/WGC",
					priority: "P0",
					gate: "smoke-core",
					mode: "animated-sequence",
					watchPaths: ["electron/windows.ts", "electron/native/**"],
					cells: {
						macos: {
							scenarioId: "hud-click-through",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "HUD exclu de la capture · curseur OS OK",
						},
						linux: {
							scenarioId: "hud-click-through",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "Wayland portal + HUD OK",
						},
						windows: {
							scenarioId: "hud-click-through",
							platform: "windows",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "WGC + SendInput OK",
						},
					},
				},
				{
					id: "export-4k-h264",
					domain: "Export & Codecs",
					title: "Export MP4 H.264 faststart + piste audio AAC",
					priority: "P0",
					gate: "release-blocker",
					mode: "measurement",
					watchPaths: ["rust/compositor/export.rs", "src/exporter/**"],
					cells: {
						macos: {
							scenarioId: "export-4k-h264",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 12.4,
							summary: "moov atom en tête · AAC 48kHz OK",
						},
						linux: {
							scenarioId: "export-4k-h264",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 14.1,
							summary: "x264 faststart · decodeExitCode=0",
						},
						windows: {
							scenarioId: "export-4k-h264",
							platform: "windows",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 13.8,
							summary: "NVENC/x264 fallback OK",
						},
					},
				},
				{
					id: "wayland-hidpi-150",
					domain: "Capture & HUD",
					title: "Scaling fractionnaire HiDPI 150% sur curseur & annotations",
					priority: "P1",
					gate: "core",
					mode: "static",
					watchPaths: ["src/cursor/**", "electron/native/wgc-capture/**"],
					cells: {
						macos: {
							scenarioId: "wayland-hidpi-150",
							platform: "macos",
							status: "CARRIED_OVER",
							carriedOverFrom: "v2.6.0-rc.1",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 2.1,
							summary: "Reporté de rc.1 (watchPaths inchangés)",
						},
						linux: {
							scenarioId: "wayland-hidpi-150",
							platform: "linux",
							status: "FAIL",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 3.2,
							summary: "Décalage curseur +6px sous scaling fractionnaire GNOME 150%",
						},
						windows: {
							scenarioId: "wayland-hidpi-150",
							platform: "windows",
							status: "CARRIED_OVER",
							carriedOverFrom: "v2.6.0-rc.1",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 2.4,
							summary: "Reporté de rc.1 (watchPaths inchangés)",
						},
					},
				},
				{
					id: "webcam-pip-overlay",
					domain: "Webcam & Audio",
					title: "Overlay Webcam PiP + switch périphérique à chaud",
					priority: "P2",
					gate: "core",
					mode: "animated-sequence",
					watchPaths: ["src/webcam/**"],
					cells: {
						macos: {
							scenarioId: "webcam-pip-overlay",
							platform: "macos",
							status: "CARRIED_OVER",
							carriedOverFrom: "v2.6.0-rc.1",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 3.5,
							summary: "Reporté de rc.1",
						},
						linux: {
							scenarioId: "webcam-pip-overlay",
							platform: "linux",
							status: "WAIVED",
							waiver: {
								id: "waiver-lin-cam",
								scenarioId: "webcam-pip-overlay",
								platform: "linux",
								reason:
									"Vivo Linux headless sans webcam physique ; couvert sur Mac Cloud & Windows VM",
								grantedBy: "owner",
								grantedAt: "2026-12-23T08:50:00Z",
								expiresAt: "v2.6.1",
							},
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 0,
							summary: "Waiver accordé : pas de webcam physique sur Vivo Linux",
						},
						windows: {
							scenarioId: "webcam-pip-overlay",
							platform: "windows",
							status: "CARRIED_OVER",
							carriedOverFrom: "v2.6.0-rc.1",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 3.7,
							summary: "Reporté de rc.1",
						},
					},
				},
				{
					id: "dark-mode-tray-i18n",
					domain: "UI & Localisation",
					title: "Menu tray & bascule langue FR/EN sans coupure",
					priority: "P3",
					gate: "advisory",
					mode: "static",
					watchPaths: ["src/i18n/**"],
					cells: {
						macos: {
							scenarioId: "dark-mode-tray-i18n",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 1.5,
							summary: "i18n check OK",
						},
						linux: {
							scenarioId: "dark-mode-tray-i18n",
							platform: "linux",
							status: "SKIP_ENV",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 0,
							summary: "AppIndicator non requis en session Wayland headless",
						},
						windows: {
							scenarioId: "dark-mode-tray-i18n",
							platform: "windows",
							status: "NOT_RUN",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 0,
							summary: "En file sur Windows QA VM",
						},
					},
				},
			],
		},
		{
			tag: "v2.6.0-rc.3",
			project: projectId,
			commitSha: "f92d44c",
			verdict: "PROMOTE_READY",
			blockingReasons: [],
			githubIssueNumber: 421,
			githubIssueUrl: "https://github.com/example-org/openscreen/issues/421",
			createdAt: "2026-12-23T10:30:00Z",
			expectedSha256: { macos: shaMac, linux: shaLinux, windows: shaWin },
			counts: { p0Passed: 0, p0Total: 0, carriedOver: 0, stale: 0, waived: 0, failed: 0 },
			scenarios: [
				{
					id: "timeline-scrubbing",
					domain: "Timeline & Scrubbing",
					title: "Scrub fluide timeline 60fps + préview synchro",
					priority: "P0",
					gate: "smoke-core",
					mode: "animated-sequence",
					watchPaths: ["src/timeline/**", "rust/compositor/**"],
					cells: {
						macos: {
							scenarioId: "timeline-scrubbing",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.997 · 0 freeze frame",
						},
						linux: {
							scenarioId: "timeline-scrubbing",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.993 · 0 freeze frame",
						},
						windows: {
							scenarioId: "timeline-scrubbing",
							platform: "windows",
							status: "PASS",
							evidenceBundleId: "bundle-scrubbing",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "SSIM 0.992 · 0 freeze frame",
						},
					},
				},
				{
					id: "hud-click-through",
					domain: "Capture & HUD",
					title: "HUD click-through + capture ScreenCaptureKit/WGC",
					priority: "P0",
					gate: "smoke-core",
					mode: "animated-sequence",
					watchPaths: ["electron/windows.ts", "electron/native/**"],
					cells: {
						macos: {
							scenarioId: "hud-click-through",
							platform: "macos",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "OK",
						},
						linux: {
							scenarioId: "hud-click-through",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "OK",
						},
						windows: {
							scenarioId: "hud-click-through",
							platform: "windows",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 4.0,
							summary: "OK",
						},
					},
				},
				{
					id: "wayland-hidpi-150",
					domain: "Capture & HUD",
					title: "Scaling fractionnaire HiDPI 150% sur curseur & annotations",
					priority: "P1",
					gate: "core",
					mode: "static",
					watchPaths: ["src/cursor/**"],
					cells: {
						macos: {
							scenarioId: "wayland-hidpi-150",
							platform: "macos",
							status: "CARRIED_OVER",
							carriedOverFrom: "v2.6.0-rc.2",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaMac,
							sha256Verified: true,
							durationSec: 2.1,
							summary: "Reporté de rc.2",
						},
						linux: {
							scenarioId: "wayland-hidpi-150",
							platform: "linux",
							status: "PASS",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaLinux,
							sha256Verified: true,
							durationSec: 2.9,
							summary: "Patch scaling Wayland validé (delta 0px)",
						},
						windows: {
							scenarioId: "wayland-hidpi-150",
							platform: "windows",
							status: "CARRIED_OVER",
							carriedOverFrom: "v2.6.0-rc.2",
							evidenceBundleId: "bundle-hud",
							binarySha256: shaWin,
							sha256Verified: true,
							durationSec: 2.4,
							summary: "Reporté de rc.2",
						},
					},
				},
			],
		},
	];
	const rawReleases = rawReleasesInput.map(recomputeReleaseVerdict);

	return {
		mode: "demo",
		project: {
			id: projectId,
			name: projectId === "rusuban" ? "Rusuban" : "OpenScreen",
			repo: projectId === "rusuban" ? "example-org/rusuban" : "example-org/openscreen",
			defaultBranch: "main",
		},
		projects: [
			{
				id: "openscreen",
				name: "OpenScreen",
				repo: "example-org/openscreen",
				defaultBranch: "main",
			},
			{
				id: "rusuban",
				name: "Rusuban",
				repo: "example-org/rusuban",
				defaultBranch: "main",
			},
		],
		activeReleaseTag: releaseTag,
		fetchedAt: "2026-12-23T10:08:42Z",
		features: [
			{
				id: "feat-412",
				ref: "FEAT-412",
				title: "Timeline Scrubbing 60fps & Compositor Sync",
				tier: 2,
				phase: "qa_critical",
				ownerAgent: "claude-dev-1",
				branch: "feat/timeline-scrub-sync",
				summary:
					"Synchronisation du scrub multi-piste avec le compositeur Rust et capture de preuve animée.",
				updatedAt: "il y a 4 min",
				gates: [
					{
						id: "g-spec-412",
						label: "Spec validée",
						rule: "Owner brief & spec approval required for Tier 2",
						passed: true,
						checkedAt: "2026-12-23T08:12:00Z",
					},
					{
						id: "g-ci-412",
						label: "CI 3-OS",
						rule: "Typecheck + Vitest + native helper builds green",
						passed: true,
						checkedAt: "2026-12-23T09:40:00Z",
					},
					{
						id: "g-qa-412",
						label: "QA Critique P0",
						rule: "Refract sequence scrubbing + SSIM >= 0.98 + maxFrozenFrameRun <= 2",
						passed: false,
						blockingReason:
							"Windows QA VM (rc.1 trace) : 1 séquence résiduelle sur rapid-seek 00:02.8s demande re-vérification sur rc.2 + validation HiDPI Linux.",
						checkedAt: "2026-12-23T10:05:00Z",
					},
				],
			},
			{
				id: "feat-419",
				ref: "FEAT-419",
				title: "ScreenCaptureKit Apple Picker Fallback",
				tier: 1,
				phase: "rc",
				ownerAgent: "codex-acp-2",
				branch: "feat/sck-picker-fallback",
				summary:
					"Bascule propre quand la capture macOS 15.2+ passe par le sélecteur système Apple.",
				updatedAt: "il y a 18 min",
				gates: [
					{
						id: "g-ci-419",
						label: "CI macOS + Tests",
						rule: "Swift helper compile + unit tests green",
						passed: true,
						checkedAt: "2026-12-23T09:20:00Z",
					},
					{
						id: "g-rc-419",
						label: "RC v2.6.0-rc.2",
						rule: "All smoke-core gates green on Mac Cloud",
						passed: true,
						checkedAt: "2026-12-23T09:52:00Z",
					},
				],
			},
			{
				id: "feat-423",
				ref: "FEAT-423",
				title: "Webcam PiP bordure éditoriale & ombre portée",
				tier: 1,
				phase: "mockup",
				ownerAgent: "claude-ux",
				branch: "feat/webcam-pip-style",
				summary: "Nouvelle maquette de superposition caméra circulaire avec ombre douce.",
				updatedAt: "il y a 31 min",
				gates: [
					{
						id: "g-maq-423",
						label: "Maquette UX",
						rule: "Human decision card must be approved before Spec",
						passed: false,
						blockingReason:
							"Carte #card-mockup-423 en attente d'approbation humaine dans l'Inbox (FR-091 : un agent ne peut pas s'auto-approuver).",
						checkedAt: "2026-12-23T09:37:00Z",
					},
				],
			},
			{
				id: "feat-425",
				ref: "FEAT-425",
				title: "Correctif index seek WebM sous Linux",
				tier: 0,
				phase: "ci",
				ownerAgent: "opencode-3",
				branch: "fix/webm-seek-linux",
				summary: "Correctif rapide Tier 0 sans phase maquette sur le parseur de clusters WebM.",
				updatedAt: "il y a 9 min",
				gates: [
					{
						id: "g-ci-425",
						label: "CI Linux",
						rule: "Vitest webm-seek-index green",
						passed: true,
						checkedAt: "2026-12-23T10:01:00Z",
					},
				],
			},
			{
				id: "feat-426",
				ref: "FEAT-426",
				title: "Audio système virtuel macOS sans driver tiers",
				tier: 2,
				phase: "discovery",
				ownerAgent: "claude-architect",
				branch: "discovery/sck-audio-tap",
				summary: "Exploration ProcessTap CoreAudio pour capturer l'audio système sans BlackHole.",
				updatedAt: "il y a 42 min",
				gates: [
					{
						id: "g-disc-426",
						label: "Brief Discovery",
						rule: "Owner must validate Tier 2 brief before Maquette",
						passed: false,
						blockingReason:
							"Carte #card-brief-426 en attente de validation du périmètre macOS 14.2+ minimum.",
						checkedAt: "2026-12-23T09:25:00Z",
					},
				],
			},
			{
				id: "feat-410",
				ref: "FEAT-410",
				title: "Export H.264 4K60 moov faststart",
				tier: 2,
				phase: "delivered",
				ownerAgent: "codex-acp-1",
				branch: "feat/4k-faststart",
				summary: "Livré en v2.6.0-rc.1 avec preuves FFprobe vérifiées sur les 3 OS.",
				updatedAt: "hier",
				gates: [
					{
						id: "g-deliv-410",
						label: "Promotion validée",
						rule: "All P0/P1 gates + SHA-256 verified",
						passed: true,
						checkedAt: "2026-12-22T18:10:00Z",
					},
				],
			},
		],
		cards: [
			{
				id: "card-waiver-linux-dpia",
				kind: "waiver",
				featureRef: "v2.6.0-rc.2 · wayland-hidpi-150",
				title: "Accorder un waiver P1 pour le décalage curseur +6px sous Wayland 150% ?",
				context:
					"Le test Refract + E2E computer-use sur Vivo Linux relève un offset de +6px uniquement en scaling fractionnaire 150% sous GNOME Wayland. macOS Cloud et Windows QA VM sont verts. Un correctif complet touche src/cursor/linux-wayland.ts.",
				authorAgent: "qa-critic",
				createdAt: "il y a 11 min",
				status: "pending",
				previewMeta: "P1 · core · Vivo Linux (Ubuntu 24.04 Wayland)",
				options: [
					{
						id: "waive",
						label: "Accorder le waiver pour v2.6.0",
						effect: "Débloque la promotion de rc.2 avec note de version et ticket suivi v2.6.1.",
						recommended: false,
					},
					{
						id: "fix",
						label: "Refuser et couper rc.3 avec le patch",
						effect:
							"Lance un agent dev sur Vivo Linux pour corriger le scaling fractionnaire avant promotion.",
						recommended: true,
					},
				],
			},
			{
				id: "card-mockup-423",
				kind: "mockup",
				featureRef: "FEAT-423",
				title: "Valider la maquette UX : Webcam PiP bordure vermillon & ombre portée",
				context:
					"L'agent UX propose un anneau 2px #d97757 actif pendant l'enregistrement, masqué automatiquement dans la capture finale sauf si l'option PiP est armée.",
				authorAgent: "claude-ux",
				createdAt: "il y a 31 min",
				status: "pending",
				previewMeta: "Maquette v2 · Contrastes AA vérifiés",
				options: [
					{
						id: "approve",
						label: "Approuver la maquette",
						effect: "Passe FEAT-423 en phase Spec et génère les invariants Refract.",
						recommended: true,
					},
					{
						id: "revise",
						label: "Demander une itération",
						effect: "Renvoie la carte à l'agent UX avec votre note.",
					},
				],
			},
			{
				id: "card-brief-426",
				kind: "brief",
				featureRef: "FEAT-426",
				title: "Valider le brief Tier 2 : Audio système natif via CoreAudio ProcessTap",
				context:
					"Requiert macOS 14.2+ (abandon du support audio système natif sous macOS 13 sans BlackHole). Impacte les runners Mac Cloud et la checklist RC.",
				authorAgent: "claude-architect",
				createdAt: "il y a 42 min",
				status: "pending",
				previewMeta: "Tier 2 · Brief Discovery",
				options: [
					{
						id: "approve",
						label: "Valider le périmètre macOS 14.2+",
						effect: "Débloque la phase Maquette pour FEAT-426.",
						recommended: true,
					},
				],
			},
			{
				id: "card-spec-419",
				kind: "spec",
				featureRef: "FEAT-419",
				title: "Approuver la spec ScreenCaptureKit Apple Picker Fallback",
				context:
					"Validation de la machine d'état quand OPENSCREEN_MAC_SOURCE_PICKER=legacy est absent.",
				authorAgent: "codex-acp-2",
				createdAt: "il y a 3 h",
				status: "approved",
				options: [],
				answerNote: "Validé — garder le tunnel VNC prêt pour le test manuel du sélecteur Apple.",
				answeredAt: "il y a 2 h",
				answeredBy: "owner",
			},
		],
		runners: [
			{
				id: "mac-cloud-01",
				name: "Mac Cloud",
				os: "macos",
				osVersion: "macOS 15.3.1 Sequoia",
				arch: "arm64 (Apple M3 Max)",
				status: "busy",
				trust: "dedicated-qa",
				osControl: "root-daemon",
				tccReady: true,
				hardware: "16 vCPU · 64 Go RAM · Display 2560×1440 HiDPI",
				heartbeatAt: "il y a 4 s",
				capabilities: [
					"desktop-qa",
					"refract",
					"acp-claude",
					"acp-codex",
					"tart",
					"gpu",
					"screencapturekit",
				],
				lease: {
					id: "lease-mac-412",
					jobId: "job-rc2-scrub",
					holder: "qa-critic (ACP Claude)",
					featureRef: "FEAT-412 · v2.6.0-rc.2",
					acquiredAt: "il y a 3 min",
					expiresAt: "dans 12 min",
				},
				vncUrl: "https://vnc-demo.example.invalid/novnc?runner=mac-cloud-01",
			},
			{
				id: "vivo-linux-01",
				name: "Vivo Linux",
				os: "linux",
				osVersion: "Ubuntu 24.04.1 LTS (Wayland)",
				arch: "x64 (Ryzen 9 · Radeon)",
				status: "online",
				trust: "personal",
				osControl: "standard",
				tccReady: true,
				hardware: "16 threads · 32 Go RAM · Display 1920×1080",
				heartbeatAt: "il y a 7 s",
				capabilities: ["desktop-qa", "refract", "acp-opencode", "acp-codex", "wayland", "pipewire"],
			},
			{
				id: "win-qa-vm-01",
				name: "Windows QA VM",
				os: "windows",
				osVersion: "Windows 11 Pro 24H2",
				arch: "x64 (8 vCPU · WGC)",
				status: "busy",
				trust: "ephemeral-vm",
				osControl: "root-daemon",
				tccReady: true,
				hardware: "8 vCPU · 32 Go RAM · Display 1920×1080",
				heartbeatAt: "il y a 2 s",
				capabilities: ["desktop-qa", "refract", "acp-codex", "acp-claude", "gpu", "wgc"],
				lease: {
					id: "lease-win-902",
					jobId: "job-rc2-e2e-win",
					holder: "qa-critic (E2E Computer-Use)",
					featureRef: "v2.6.0-rc.2",
					acquiredAt: "il y a 6 min",
					expiresAt: "dans 9 min",
				},
				vncUrl: "https://vnc-demo.example.invalid/novnc?runner=win-qa-vm-01",
			},
			{
				id: "mac-tart-02",
				name: "Mac Tart Ephemeral #2",
				os: "macos",
				osVersion: "macOS 15.2 (Tart VM)",
				arch: "arm64",
				status: "offline",
				trust: "ephemeral-vm",
				osControl: "root-daemon",
				tccReady: true,
				hardware: "8 vCPU · 16 Go RAM · Clone éphémère",
				heartbeatAt: "il y a 24 min",
				capabilities: ["desktop-qa", "tart", "acp-claude"],
			},
		],
		runs: [
			{
				id: "run-mac-412",
				projectId,
				featureRef: "FEAT-412",
				runnerId: "mac-cloud-01",
				engine: "acp",
				title: "ACP Claude — Vérification scrub timeline 60fps",
				status: "running",
				durationSec: 184,
				startedAt: "2026-12-23T10:05:38Z",
			},
			{
				id: "run-win-stalled-902",
				projectId,
				featureRef: "FEAT-412",
				runnerId: "win-qa-vm-01",
				engine: "e2e-computer-use",
				title: "E2E WGC — Capture & rapid-seek Windows QA VM",
				status: "STALLED",
				durationSec: 492,
				summary: { reason: "Aucun heartbeat runner depuis 185s" },
				startedAt: "2026-12-23T09:59:10Z",
			},
			{
				id: "run-mac-419",
				projectId,
				featureRef: "FEAT-419",
				runnerId: "mac-cloud-01",
				engine: "e2e-computer-use",
				title: "ScreenCaptureKit Apple Picker Fallback",
				status: "PASS",
				satisfactionScore: 96,
				durationSec: 38.4,
				startedAt: "2026-12-23T09:49:10Z",
				finishedAt: "2026-12-23T09:49:48Z",
			},
		],
		refract: {
			runId: "ref-20261223-1004",
			commitSha: "e73b218",
			executedAt: "2026-12-23T10:04:12Z",
			states: [
				{
					id: "timeline-scrubbing",
					group: "Timeline & Scrubbing",
					surface: "EditorTimelineCanvas",
					status: "PASS",
					diffRatio: 0.002,
					baselineLabel: "v2.6.0-rc.1",
					candidateLabel: "v2.6.0-rc.2",
					message: "Parité pixels 99.8% sur les 3 OS (delta anti-aliasing < 0.005)",
				},
				{
					id: "hud-click-through",
					group: "Capture & HUD",
					surface: "LaunchHudOverlay",
					status: "PASS",
					diffRatio: 0.001,
					baselineLabel: "v2.6.0-rc.1",
					candidateLabel: "v2.6.0-rc.2",
					message: "Barre contrôleurs alignée et exclue du flux WGC / ScreenCaptureKit",
				},
				{
					id: "wayland-hidpi-150",
					group: "Capture & HUD",
					surface: "CursorOverlayLayer",
					status: "DRIFT",
					diffRatio: 0.038,
					baselineLabel: "macOS Cloud",
					candidateLabel: "Vivo Linux 150%",
					message: "Dérive coordonnées curseur (+6px Y) sous scaling fractionnaire GNOME Wayland",
				},
				{
					id: "export-modal-4k",
					group: "Export & Codecs",
					surface: "ExportSettingsDialog",
					status: "PASS",
					diffRatio: 0.004,
					baselineLabel: "v2.6.0-rc.1",
					candidateLabel: "v2.6.0-rc.2",
					message: "Contrôles H.264 / bitrate / faststart identiques",
				},
			],
			invariants: [
				{
					id: "inv-timecode",
					name: "monotone-timecode",
					file: "rust/compositor/src/timeline.rs",
					status: "PASS",
					detail:
						"Tous les timestamps PTS progressent de manière strictement monotone lors du scrub.",
				},
				{
					id: "inv-hud-affinity",
					name: "content-protection-active",
					file: "electron/windows.ts",
					status: "PASS",
					detail:
						"Le HUD reste invisible dans la capture finale sur macOS 15.3 et Windows 11 24H2.",
				},
				{
					id: "inv-hidpi-cursor",
					name: "cursor-logical-scale",
					file: "src/cursor/linux-wayland.ts",
					status: "FAIL",
					detail:
						"Le facteur 1.5x Wayland n'est pas divisé avant la projection sur le canvas d'export.",
				},
			],
			contracts: {
				totalContracts: 14,
				cleanContracts: 13,
				brokenContracts: 1,
				diffCoreSummary:
					"diff-core : 4 fichiers modifiés dans rust/compositor & src/timeline ; 13/14 contrats stables, 1 dérive P1 isolée sur le scaling curseur Linux 150%.",
				changedFiles: [
					"rust/compositor/src/timeline.rs",
					"src/timeline/Scrubber.tsx",
					"electron/native/screencapturekit/PickerBridge.swift",
					"src/cursor/linux-wayland.ts",
				],
			},
		},
		e2eRuns: [
			{
				id: "e2e-outer-mac-01",
				engine: "e2e-computer-use",
				title: "Parcours critique complet : Capture HUD -> Scrub timeline -> Export MP4",
				platform: "macos",
				runnerName: "Mac Cloud",
				status: "PASS",
				satisfactionScore: 96,
				durationSec: 38.4,
				createdAt: "il y a 6 min",
				mechanicalChecks: {
					frozenFrameRuns: 0,
					blackFrames: 0,
					decodeExitCode: 0,
					monotonicTimecode: true,
					audioTrackPresent: true,
				},
				defects: [],
			},
			{
				id: "e2e-outer-win-02",
				engine: "e2e-computer-use",
				title: "Scrub rapide multi-clips + arrêt enregistrement via icône Tray",
				platform: "windows",
				runnerName: "Windows QA VM",
				status: "WARN",
				satisfactionScore: 84,
				durationSec: 41.2,
				createdAt: "il y a 9 min",
				mechanicalChecks: {
					frozenFrameRuns: 1,
					blackFrames: 0,
					decodeExitCode: 0,
					monotonicTimecode: true,
					audioTrackPresent: true,
				},
				defects: [
					{
						id: "def-win-01",
						timestampSec: 2.8,
						timestampLabel: "00:02.8",
						severity: "minor",
						summary:
							"Micro-saccade de 1 frame sur le curseur de scrub lors du retour arrière rapide.",
						evidenceBundleId: "bundle-scrubbing",
					},
				],
			},
			{
				id: "e2e-outer-lin-03",
				engine: "e2e-computer-use",
				title: "Vérification curseur & annotations en HiDPI 150% Wayland",
				platform: "linux",
				runnerName: "Vivo Linux",
				status: "FAIL",
				satisfactionScore: 71,
				durationSec: 29.0,
				createdAt: "il y a 12 min",
				mechanicalChecks: {
					frozenFrameRuns: 1,
					blackFrames: 0,
					decodeExitCode: 0,
					monotonicTimecode: true,
					audioTrackPresent: false,
				},
				defects: [
					{
						id: "def-lin-01",
						timestampSec: 1.5,
						timestampLabel: "00:01.5",
						severity: "major",
						summary: "Curseur rendu 6px plus bas que la cible cliquée sous scaling GNOME 150%.",
						evidenceBundleId: "bundle-hud",
					},
				],
			},
			{
				id: "dev-probe-412",
				engine: "dev-probe",
				title: "Sonde boucle interne dev : drag_trajectory sur piste vidéo",
				platform: "macos",
				runnerName: "Mac Cloud",
				status: "PASS",
				satisfactionScore: 98,
				durationSec: 6.2,
				createdAt: "il y a 22 min",
				mechanicalChecks: {
					frozenFrameRuns: 0,
					blackFrames: 0,
					decodeExitCode: 0,
					monotonicTimecode: true,
					audioTrackPresent: true,
				},
				defects: [],
			},
		],
		evidenceBundles: [
			{
				id: "bundle-scrubbing",
				scenarioId: "timeline-scrubbing",
				title: "Scrub fluide timeline 60fps + préview synchro",
				featureRef: "FEAT-412",
				releaseTag: "v2.6.0-rc.2",
				createdAt: "2026-12-23T10:02:00Z",
				platforms: {
					macos: {
						platform: "macos",
						runnerName: "Mac Cloud",
						osLabel: "macOS 15.3 (arm64)",
						binarySha256: shaMac,
						expectedSha256: shaMac,
						sha256Verified: true,
						videoUrl: "/demo/macos.mp4",
						contactSheetUrl: "/demo/macos-sheet.png",
						screenshots: [
							{
								id: "mac-s1",
								label: "Début scrub 00:00.5",
								url: "/demo/macos-1.png",
								timestampSec: 0.5,
							},
							{
								id: "mac-s2",
								label: "Milieu scrub 00:02.8",
								url: "/demo/macos-2.png",
								timestampSec: 2.8,
							},
						],
						metrics: {
							codec: "h264 (avc1)",
							resolution: "1920×1080",
							fps: 60,
							durationSec: 4.0,
							ssimAvg: 0.996,
							ssimMin: 0.991,
							maxFrozenFrameRun: 0,
							decodeExitCode: 0,
							monotonicTimecode: true,
							cpuPeakPct: 24,
							ramPeakMb: 412,
						},
					},
					linux: {
						platform: "linux",
						runnerName: "Vivo Linux",
						osLabel: "Ubuntu 24.04 (Wayland)",
						binarySha256: shaLinux,
						expectedSha256: shaLinux,
						sha256Verified: true,
						videoUrl: "/demo/linux.mp4",
						contactSheetUrl: "/demo/linux-sheet.png",
						screenshots: [
							{
								id: "lin-s1",
								label: "Début scrub 00:00.5",
								url: "/demo/linux-1.png",
								timestampSec: 0.5,
							},
							{
								id: "lin-s2",
								label: "Milieu scrub 00:02.8",
								url: "/demo/linux-2.png",
								timestampSec: 2.8,
							},
						],
						metrics: {
							codec: "h264 (avc1)",
							resolution: "1920×1080",
							fps: 60,
							durationSec: 4.0,
							ssimAvg: 0.991,
							ssimMin: 0.983,
							maxFrozenFrameRun: 1,
							decodeExitCode: 0,
							monotonicTimecode: true,
							cpuPeakPct: 31,
							ramPeakMb: 388,
						},
					},
					windows: {
						platform: "windows",
						runnerName: "Windows QA VM",
						osLabel: "Windows 11 24H2 (WGC)",
						binarySha256: shaWin,
						expectedSha256: shaWin,
						sha256Verified: true,
						videoUrl: "/demo/windows.mp4",
						contactSheetUrl: "/demo/windows-sheet.png",
						screenshots: [
							{
								id: "win-s1",
								label: "Début scrub 00:00.5",
								url: "/demo/windows-1.png",
								timestampSec: 0.5,
							},
							{
								id: "win-s2",
								label: "Milieu scrub 00:02.8",
								url: "/demo/windows-2.png",
								timestampSec: 2.8,
							},
						],
						metrics: {
							codec: "h264 (avc1)",
							resolution: "1920×1080",
							fps: 60,
							durationSec: 4.0,
							ssimAvg: 0.989,
							ssimMin: 0.979,
							maxFrozenFrameRun: 1,
							decodeExitCode: 0,
							monotonicTimecode: true,
							cpuPeakPct: 38,
							ramPeakMb: 446,
						},
					},
				},
			},
			{
				id: "bundle-hud",
				scenarioId: "hud-click-through",
				title: "HUD click-through + capture ScreenCaptureKit/WGC",
				featureRef: "FEAT-419",
				releaseTag: "v2.6.0-rc.2",
				createdAt: "2026-12-23T09:51:00Z",
				platforms: {
					macos: {
						platform: "macos",
						runnerName: "Mac Cloud",
						osLabel: "macOS 15.3 (arm64)",
						binarySha256: shaMac,
						expectedSha256: shaMac,
						sha256Verified: true,
						videoUrl: "/demo/macos.mp4",
						contactSheetUrl: "/demo/macos-sheet.png",
						screenshots: [
							{ id: "hud-mac-1", label: "HUD Idle", url: "/demo/macos-1.png", timestampSec: 0.5 },
							{
								id: "hud-mac-2",
								label: "Capture active",
								url: "/demo/macos-2.png",
								timestampSec: 2.8,
							},
						],
						metrics: {
							codec: "h264 (avc1)",
							resolution: "2560×1440",
							fps: 60,
							durationSec: 4.0,
							ssimAvg: 0.998,
							ssimMin: 0.995,
							maxFrozenFrameRun: 0,
							decodeExitCode: 0,
							monotonicTimecode: true,
							cpuPeakPct: 19,
							ramPeakMb: 360,
						},
					},
					linux: {
						platform: "linux",
						runnerName: "Vivo Linux",
						osLabel: "Ubuntu 24.04 (Wayland)",
						binarySha256: shaLinux,
						expectedSha256: shaLinux,
						sha256Verified: true,
						videoUrl: "/demo/linux.mp4",
						contactSheetUrl: "/demo/linux-sheet.png",
						screenshots: [
							{
								id: "hud-lin-1",
								label: "Portal PipeWire",
								url: "/demo/linux-1.png",
								timestampSec: 0.5,
							},
							{
								id: "hud-lin-2",
								label: "Annotation HiDPI",
								url: "/demo/linux-2.png",
								timestampSec: 2.8,
							},
						],
						metrics: {
							codec: "h264 (avc1)",
							resolution: "1920×1080",
							fps: 60,
							durationSec: 4.0,
							ssimAvg: 0.962,
							ssimMin: 0.941,
							maxFrozenFrameRun: 1,
							decodeExitCode: 0,
							monotonicTimecode: true,
							cpuPeakPct: 27,
							ramPeakMb: 342,
						},
					},
					windows: {
						platform: "windows",
						runnerName: "Windows QA VM",
						osLabel: "Windows 11 24H2 (WGC)",
						binarySha256: shaWin,
						expectedSha256: shaWin,
						sha256Verified: true,
						videoUrl: "/demo/windows.mp4",
						contactSheetUrl: "/demo/windows-sheet.png",
						screenshots: [
							{
								id: "hud-win-1",
								label: "HUD DisplayAffinity",
								url: "/demo/windows-1.png",
								timestampSec: 0.5,
							},
							{
								id: "hud-win-2",
								label: "Tray stop",
								url: "/demo/windows-2.png",
								timestampSec: 2.8,
							},
						],
						metrics: {
							codec: "h264 (avc1)",
							resolution: "1920×1080",
							fps: 60,
							durationSec: 4.0,
							ssimAvg: 0.994,
							ssimMin: 0.988,
							maxFrozenFrameRun: 0,
							decodeExitCode: 0,
							monotonicTimecode: true,
							cpuPeakPct: 29,
							ramPeakMb: 398,
						},
					},
				},
			},
		],
		releases: rawReleases,
	};
}
