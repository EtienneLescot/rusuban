import { useEffect, useRef, useState } from "react";
import { PLATFORM_LABELS, PLATFORM_ORDER } from "../data/demoFixtures";
import type {
	EvidenceBundle,
	EvidenceScreenshot,
	PlatformEvidence,
	RunnerOs,
} from "../types/factory";

interface EvidenceViewerTabProps {
	bundles: EvidenceBundle[];
	selectedBundleId: string;
	onSelectBundle: (bundleId: string) => void;
	initialSeekSec?: number | null;
	selectedIntentRef?: string;
	onClearIntentFilter?: () => void;
}

interface LightboxState {
	title: string;
	platformLabel: string;
	url: string;
	items: Array<{ title: string; platformLabel: string; url: string }>;
	index: number;
}

function formatTimecode(sec: number): string {
	const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
	const mins = Math.floor(safe / 60);
	const rem = safe - mins * 60;
	return `${String(mins).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
}

function formatNum(val: number | undefined, digits: number): string {
	return typeof val === "number" && Number.isFinite(val) ? val.toFixed(digits) : "—";
}

function hasPlatformArtifacts(ev: PlatformEvidence | undefined): boolean {
	if (!ev) return false;
	if (ev.hasEvidence === false) return false;
	return Boolean(
		ev.videoUrl ||
			ev.contactSheetUrl ||
			(Array.isArray(ev.screenshots) && ev.screenshots.length > 0) ||
			ev.binarySha256,
	);
}

export function EvidenceViewerTab({
	bundles,
	selectedBundleId,
	onSelectBundle,
	initialSeekSec,
	selectedIntentRef,
	onClearIntentFilter,
}: EvidenceViewerTabProps) {
	const intentFilteredBundles = selectedIntentRef
		? bundles.filter((b) => b.featureRef === selectedIntentRef)
		: bundles;
	const showingFallbackAll = Boolean(
		selectedIntentRef && intentFilteredBundles.length === 0 && bundles.length > 0,
	);
	const displayedBundles = showingFallbackAll ? bundles : intentFilteredBundles;

	const activeBundle =
		displayedBundles.find(
			(b) => b.id === selectedBundleId || b.sourceBundleIds?.includes(selectedBundleId),
		) ??
		displayedBundles[0] ??
		null;

	const hasAnyVideo = activeBundle
		? PLATFORM_ORDER.some((os) => Boolean(activeBundle.platforms?.[os]?.videoUrl))
		: false;

	const videoRefs = useRef<Record<RunnerOs, HTMLVideoElement | null>>({
		macos: null,
		linux: null,
		windows: null,
	});
	const syncingRef = useRef(false);

	const [isPlaying, setIsPlaying] = useState(false);
	const [syncLocked, setSyncLocked] = useState(true);
	const [playbackRate, setPlaybackRate] = useState(1);
	const [currentTime, setCurrentTime] = useState(0);
	const [duration, setDuration] = useState(4);
	const [lightbox, setLightbox] = useState<LightboxState | null>(null);

	useEffect(() => {
		if (!activeBundle) return;
		const firstWithDur = PLATFORM_ORDER.map(
			(os) => activeBundle.platforms?.[os]?.metrics?.durationSec ?? 0,
		).find((d) => Number.isFinite(d) && d > 0);
		setDuration(firstWithDur || 4);
		setIsPlaying(false);
		const target = initialSeekSec ?? 0;
		setCurrentTime(target);
		for (const os of PLATFORM_ORDER) {
			const el = videoRefs.current[os];
			if (el) {
				try {
					el.pause();
					el.currentTime = target;
				} catch {
					// jsdom or unbuffered metadata ignore
				}
			}
		}
	}, [activeBundle, initialSeekSec]);

	useEffect(() => {
		for (const os of PLATFORM_ORDER) {
			const el = videoRefs.current[os];
			if (el) {
				el.playbackRate = playbackRate;
			}
		}
	}, [playbackRate]);

	function togglePlayAll() {
		const nextPlay = !isPlaying;
		setIsPlaying(nextPlay);
		syncingRef.current = true;
		for (const os of PLATFORM_ORDER) {
			const el = videoRefs.current[os];
			if (!el) continue;
			if (nextPlay) {
				if (Math.abs(el.currentTime - currentTime) > 0.15) {
					try {
						el.currentTime = currentTime;
					} catch {
						// ignore
					}
				}
				const playPromise = el.play?.();
				if (playPromise && typeof playPromise.catch === "function") {
					playPromise.catch(() => {});
				}
			} else {
				el.pause?.();
			}
		}
		setTimeout(() => {
			syncingRef.current = false;
		}, 60);
	}

	function seekAll(nextSec: number) {
		setCurrentTime(nextSec);
		syncingRef.current = true;
		for (const os of PLATFORM_ORDER) {
			const el = videoRefs.current[os];
			if (!el) continue;
			try {
				el.currentTime = nextSec;
			} catch {
				// ignore
			}
		}
		setTimeout(() => {
			syncingRef.current = false;
		}, 60);
	}

	function handleVideoPlay(sourceOs: RunnerOs) {
		if (!syncLocked || syncingRef.current) return;
		syncingRef.current = true;
		setIsPlaying(true);
		const srcEl = videoRefs.current[sourceOs];
		const targetTime = srcEl?.currentTime ?? currentTime;
		for (const os of PLATFORM_ORDER) {
			if (os === sourceOs) continue;
			const el = videoRefs.current[os];
			if (!el) continue;
			try {
				if (Math.abs(el.currentTime - targetTime) > 0.15) {
					el.currentTime = targetTime;
				}
				const p = el.play?.();
				if (p && typeof p.catch === "function") p.catch(() => {});
			} catch {
				// ignore
			}
		}
		setTimeout(() => {
			syncingRef.current = false;
		}, 60);
	}

	function handleVideoPause(sourceOs: RunnerOs) {
		if (!syncLocked || syncingRef.current) return;
		syncingRef.current = true;
		setIsPlaying(false);
		for (const os of PLATFORM_ORDER) {
			if (os === sourceOs) continue;
			videoRefs.current[os]?.pause?.();
		}
		setTimeout(() => {
			syncingRef.current = false;
		}, 60);
	}

	function handleVideoSeeked(sourceOs: RunnerOs) {
		const srcEl = videoRefs.current[sourceOs];
		if (!srcEl) return;
		const t = srcEl.currentTime;
		setCurrentTime(t);
		if (!syncLocked || syncingRef.current) return;
		syncingRef.current = true;
		for (const os of PLATFORM_ORDER) {
			if (os === sourceOs) continue;
			const el = videoRefs.current[os];
			if (el && Math.abs(el.currentTime - t) > 0.15) {
				try {
					el.currentTime = t;
				} catch {
					// ignore
				}
			}
		}
		setTimeout(() => {
			syncingRef.current = false;
		}, 60);
	}

	function handleTimeUpdate(sourceOs: RunnerOs) {
		const firstVideoOs = PLATFORM_ORDER.find((os) =>
			Boolean(activeBundle?.platforms?.[os]?.videoUrl),
		);
		if (sourceOs !== firstVideoOs) return;
		const srcEl = videoRefs.current[sourceOs];
		if (!srcEl) return;
		setCurrentTime(srcEl.currentTime);
		if (Number.isFinite(srcEl.duration) && srcEl.duration > 0) {
			setDuration(srcEl.duration);
		}
	}

	function handleLoadedMetadata(sourceOs: RunnerOs) {
		const el = videoRefs.current[sourceOs];
		if (!el) return;
		const firstVideoOs = PLATFORM_ORDER.find((os) =>
			Boolean(activeBundle?.platforms?.[os]?.videoUrl),
		);
		if (sourceOs === firstVideoOs && Number.isFinite(el.duration) && el.duration > 0) {
			setDuration(el.duration);
		}
		if (initialSeekSec != null && initialSeekSec > 0) {
			try {
				el.currentTime = initialSeekSec;
			} catch {
				// ignore
			}
		}
	}

	function openLightboxForBundle(
		bundle: EvidenceBundle,
		platform: RunnerOs,
		shot?: EvidenceScreenshot,
		isSheet = false,
	) {
		const items: LightboxState["items"] = [];
		for (const os of PLATFORM_ORDER) {
			const p = bundle.platforms?.[os];
			if (!p) continue;
			if (p.contactSheetUrl) {
				items.push({
					title: `${bundle.title} — Planche contact FFmpeg`,
					platformLabel: PLATFORM_LABELS[os],
					url: p.contactSheetUrl,
				});
			}
			for (const s of p.screenshots ?? []) {
				if (s.url) {
					items.push({
						title: s.label,
						platformLabel: PLATFORM_LABELS[os],
						url: s.url,
					});
				}
			}
		}
		if (items.length === 0) return;
		const targetUrl = isSheet
			? bundle.platforms?.[platform]?.contactSheetUrl
			: (shot?.url ?? bundle.platforms?.[platform]?.contactSheetUrl);
		const idx = Math.max(
			0,
			items.findIndex((i) => i.url === targetUrl),
		);
		const chosen = items[idx] ?? items[0];
		if (!chosen) return;
		setLightbox({
			title: chosen.title,
			platformLabel: chosen.platformLabel,
			url: chosen.url,
			items,
			index: idx,
		});
	}

	if (!activeBundle) {
		return (
			<div className="empty-state">
				<strong>Aucun dossier de preuve enregistré pour ce projet</strong>
				<p>
					Les captures 3-OS (PNG, vidéos MP4 et planches contact FFmpeg) envoyées depuis vos runners
					via MCP (<code className="mono">evidence_submit</code>) ou CI apparaîtront ici côte à
					côte.
				</p>
			</div>
		);
	}

	return (
		<div>
			{selectedIntentRef && (
				<div className="context-banner">
					<span>
						{showingFallbackAll
							? `Aucune preuve rattachée directement à l'intention ${selectedIntentRef} — affichage de tous les dossiers du projet.`
							: `Filtré sur l'intention ${selectedIntentRef} (${displayedBundles.length} dossier(s)).`}
					</span>
					{onClearIntentFilter && (
						<button type="button" className="btn btn-sm" onClick={onClearIntentFilter}>
							Voir tout le projet
						</button>
					)}
				</div>
			)}

			<div
				style={{
					display: "flex",
					flexWrap: "wrap",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 12,
					marginBottom: 14,
				}}
			>
				<div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
					<label
						htmlFor="evidence-scenario-select"
						style={{ fontSize: 12, color: "var(--text-3)" }}
					>
						Scénario :
					</label>
					<select
						id="evidence-scenario-select"
						value={activeBundle.id}
						onChange={(e) => onSelectBundle(e.target.value)}
						style={{
							height: 32,
							padding: "0 10px",
							borderRadius: 8,
							border: "1px solid var(--line-strong)",
							background: "var(--card)",
							color: "var(--text-hi)",
						}}
					>
						{displayedBundles.map((b) => (
							<option key={b.id} value={b.id}>
								{b.scenarioId} — {b.title}
							</option>
						))}
					</select>
					{activeBundle.featureRef && (
						<span className="tag vermilion mono">{activeBundle.featureRef}</span>
					)}
					{activeBundle.releaseTag && <span className="tag mono">{activeBundle.releaseTag}</span>}
				</div>
			</div>

			{hasAnyVideo ? (
				<section className="sync-bar" aria-label="Contrôle de lecture vidéo synchronisée 3-OS">
					<button type="button" className="btn btn-primary btn-sm" onClick={togglePlayAll}>
						{isPlaying ? "⏸ Pause 3-OS" : "▶ Lire les 3 OS"}
					</button>

					<span className="mono" style={{ fontSize: 12, color: "var(--text-hi)" }}>
						{formatTimecode(currentTime)} / {formatTimecode(duration)}
					</span>

					<input
						type="range"
						aria-label="Position temporelle synchronisée des 3 OS"
						min={0}
						max={duration || 4}
						step={0.05}
						value={Math.min(currentTime, duration || 4)}
						onChange={(e) => seekAll(Number(e.target.value))}
					/>

					<label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
						<input
							type="checkbox"
							checked={syncLocked}
							onChange={(e) => setSyncLocked(e.target.checked)}
						/>
						<span>Synchro 3-OS</span>
					</label>

					<select
						aria-label="Vitesse de lecture"
						value={playbackRate}
						onChange={(e) => setPlaybackRate(Number(e.target.value))}
						style={{
							height: 28,
							padding: "0 8px",
							borderRadius: 7,
							border: "1px solid var(--line-strong)",
							background: "var(--shell)",
						}}
					>
						<option value={0.5}>0.5x</option>
						<option value={1}>1x</option>
						<option value={1.5}>1.5x</option>
						<option value={2}>2x</option>
					</select>
				</section>
			) : (
				<section className="sync-bar" aria-label="Dossier photographique 3-OS">
					<span className="tag green">Preuves R2 3-OS</span>
					<span style={{ fontSize: 12.5, color: "var(--text-2)" }}>
						Captures PNG vérifiées — cliquez sur n&apos;importe quelle capture pour l&apos;ouvrir en
						plein écran.
					</span>
				</section>
			)}

			<div className="evidence-3os">
				{PLATFORM_ORDER.map((os) => {
					const ev = activeBundle.platforms?.[os];
					const present = hasPlatformArtifacts(ev);
					if (!ev || !present) {
						return (
							<section
								key={os}
								className="os-pane os-pane-empty"
								aria-label={`Preuves ${PLATFORM_LABELS[os]}`}
							>
								<div
									style={{
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										gap: 8,
									}}
								>
									<strong style={{ fontSize: 14.5, color: "var(--text-hi)" }}>
										{PLATFORM_LABELS[os]}
									</strong>
									<span className="tag mono">En attente</span>
								</div>
								<p style={{ margin: "12px 0 0", fontSize: 12.5, color: "var(--text-3)" }}>
									Aucune preuve soumise sur {PLATFORM_LABELS[os]} pour ce scénario.
								</p>
							</section>
						);
					}

					const screenshots = ev.screenshots ?? [];
					const metrics = ev.metrics;
					const hasMediaVideo = Boolean(ev.videoUrl);
					const hasContactSheet = Boolean(ev.contactSheetUrl);

					return (
						<section key={os} className="os-pane" aria-label={`Preuves ${PLATFORM_LABELS[os]}`}>
							<div
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: 8,
									minHeight: 42,
								}}
							>
								<div style={{ minWidth: 0 }}>
									<strong style={{ fontSize: 14.5, color: "var(--text-hi)" }}>
										{PLATFORM_LABELS[os]}
									</strong>
									<div
										style={{
											fontSize: 11.5,
											color: "var(--text-3)",
											whiteSpace: "nowrap",
											overflow: "hidden",
											textOverflow: "ellipsis",
										}}
										title={`${ev.runnerName} · ${ev.osLabel}`}
									>
										{ev.runnerName} · {ev.osLabel}
									</div>
								</div>
								{ev.binarySha256 && (
									<span
										className={`tag ${ev.sha256Verified ? "green" : "red"} mono`}
										style={{ whiteSpace: "nowrap", flexShrink: 0 }}
										title={`SHA-256 : ${ev.binarySha256}`}
									>
										{ev.sha256Verified ? "SHA-256 ✓" : "SHA-256 ✕"} {ev.binarySha256.slice(0, 8)}
									</span>
								)}
							</div>

							{hasMediaVideo && (
								<video
									ref={(el) => {
										videoRefs.current[os] = el;
									}}
									src={ev.videoUrl}
									controls
									playsInline
									preload="metadata"
									aria-label={`Vidéo preuve ${PLATFORM_LABELS[os]}`}
									onPlay={() => handleVideoPlay(os)}
									onPause={() => handleVideoPause(os)}
									onSeeked={() => handleVideoSeeked(os)}
									onTimeUpdate={() => handleTimeUpdate(os)}
									onLoadedMetadata={() => handleLoadedMetadata(os)}
								>
									<track kind="captions" label={PLATFORM_LABELS[os]} />
								</video>
							)}

							{screenshots.length > 0 && (
								<div>
									<div style={{ fontSize: 11.5, color: "var(--text-3)", marginBottom: 6 }}>
										Captures PNG (cliquer pour plein écran)
									</div>
									<div className={`shot-grid ${screenshots.length === 1 ? "single" : ""}`}>
										{screenshots.map((shot) => (
											<button
												key={shot.id}
												type="button"
												className="shot-thumb"
												onClick={() => openLightboxForBundle(activeBundle, os, shot, false)}
											>
												<img
													src={shot.url}
													alt={`${PLATFORM_LABELS[os]} - ${shot.label}`}
													loading="lazy"
												/>
												<span>{shot.label}</span>
											</button>
										))}
									</div>
								</div>
							)}

							{hasContactSheet && (
								<div>
									<div style={{ fontSize: 11.5, color: "var(--text-3)", marginBottom: 6 }}>
										Planche contact FFmpeg
									</div>
									<button
										type="button"
										className="shot-thumb sheet-thumb"
										style={{ width: "100%" }}
										onClick={() => openLightboxForBundle(activeBundle, os, undefined, true)}
									>
										<img
											src={ev.contactSheetUrl}
											alt={`Planche contact FFmpeg ${PLATFORM_LABELS[os]}`}
											loading="lazy"
										/>
										<span>Ouvrir la planche contact 2×2</span>
									</button>
								</div>
							)}

							{metrics && (
								<div>
									<div style={{ fontSize: 11.5, color: "var(--text-3)", marginBottom: 4 }}>
										Métriques ffprobe / SSIM / Perf
									</div>
									<table className="metrics-table">
										<tbody>
											<tr>
												<th>Format / Résolution</th>
												<td>
													{metrics.codec} · {metrics.resolution}
												</td>
											</tr>
											<tr>
												<th>FPS / Durée</th>
												<td>
													{metrics.fps > 0 ? `${metrics.fps} fps · ` : ""}
													{formatNum(metrics.durationSec, 1)}s
												</td>
											</tr>
											<tr>
												<th>SSIM moy / min</th>
												<td>
													{formatNum(metrics.ssimAvg, 3)} / {formatNum(metrics.ssimMin, 3)}
												</td>
											</tr>
											<tr>
												<th>Frozen frames max</th>
												<td>{metrics.maxFrozenFrameRun ?? 0}</td>
											</tr>
											<tr>
												<th>Decode / Timecode</th>
												<td>
													exit {metrics.decodeExitCode ?? 0} ·{" "}
													{metrics.monotonicTimecode ? "monotone" : "rupture"}
												</td>
											</tr>
											{(metrics.cpuPeakPct > 0 || metrics.ramPeakMb > 0) && (
												<tr>
													<th>CPU / RAM pic</th>
													<td>
														{metrics.cpuPeakPct}% · {metrics.ramPeakMb} Mo
													</td>
												</tr>
											)}
										</tbody>
									</table>
								</div>
							)}
						</section>
					);
				})}
			</div>

			{lightbox && (
				<div
					className="modal-backdrop"
					role="dialog"
					aria-modal="true"
					aria-label="Capture plein écran"
				>
					<button
						type="button"
						className="backdrop-dismiss"
						aria-label="Fermer l'aperçu"
						onClick={() => setLightbox(null)}
					/>
					<div className="modal-card wide">
						<div className="modal-head">
							<div>
								<span className="tag vermilion" style={{ marginRight: 8 }}>
									{lightbox.platformLabel}
								</span>
								<strong style={{ color: "var(--text-hi)" }}>{lightbox.title}</strong>
							</div>
							<div style={{ display: "flex", gap: 6 }}>
								{lightbox.items.length > 1 && (
									<>
										<button
											type="button"
											className="btn btn-sm"
											onClick={() => {
												const nextIdx =
													(lightbox.index - 1 + lightbox.items.length) % lightbox.items.length;
												const item = lightbox.items[nextIdx];
												if (item) {
													setLightbox({ ...lightbox, ...item, index: nextIdx });
												}
											}}
										>
											← Précédent
										</button>
										<button
											type="button"
											className="btn btn-sm"
											onClick={() => {
												const nextIdx = (lightbox.index + 1) % lightbox.items.length;
												const item = lightbox.items[nextIdx];
												if (item) {
													setLightbox({ ...lightbox, ...item, index: nextIdx });
												}
											}}
										>
											Suivant →
										</button>
									</>
								)}
								<button type="button" className="btn btn-sm" onClick={() => setLightbox(null)}>
									Fermer
								</button>
							</div>
						</div>
						<img
							src={lightbox.url}
							alt={lightbox.title}
							style={{ width: "100%", borderRadius: 10, border: "1px solid var(--line-strong)" }}
						/>
					</div>
				</div>
			)}
		</div>
	);
}
