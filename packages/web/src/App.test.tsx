import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { buildDemoOverview } from "./data/demoFixtures";
import type { DashboardOverview } from "./types/factory";

describe("@rusuban/web Dashboard", () => {
	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline demo test mode")));
	});

	async function waitReady() {
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Actualiser" })).toBeEnabled();
		});
	}

	it("renders the 4-pillar sidebar navigation, Projet/Intention hierarchy, and real URLs", async () => {
		render(<App />);
		await waitReady();

		const nav = screen.getByRole("navigation", { name: "Les 4 piliers" });
		const workflowLink = within(nav).getByRole("link", { name: /Workflow/i });
		const runnersLink = within(nav).getByRole("link", { name: /Runners & machines de dev/i });
		const qualityLink = within(nav).getByRole("link", { name: /Contrôle qualité/i });
		const refractLink = within(nav).getByRole("link", { name: /Refract/i });
		const e2eLink = within(nav).getByRole("link", { name: /Tests E2E computer-use/i });
		const evidenceLink = within(nav).getByRole("link", { name: /Dossier de preuve/i });
		const rcLink = within(nav).getByRole("link", { name: /RC & promotion/i });

		expect(workflowLink).toHaveAttribute("href", "/p/openscreen/workflow?demo=1");
		expect(runnersLink).toHaveAttribute("href", "/p/openscreen/runners?demo=1");
		expect(qualityLink).toBeInTheDocument();
		expect(refractLink).toHaveAttribute("href", "/p/openscreen/quality/refract?demo=1");
		expect(e2eLink).toHaveAttribute("href", "/p/openscreen/quality/e2e?demo=1");
		expect(evidenceLink).toHaveAttribute("href", "/p/openscreen/quality/evidence?demo=1");
		expect(rcLink).toHaveAttribute("href", "/p/openscreen/releases/v2.6.0-rc.2?demo=1");

		expect(screen.getByText("Mode Démo")).toBeInTheDocument();
		expect(screen.getByLabelText(/1 · Projet/i)).toHaveValue("openscreen");
		expect(screen.getByLabelText(/2 · Intention/i)).toHaveValue("");

		// Selecting an intention updates the URL and topbar breadcrumb
		fireEvent.change(screen.getByLabelText(/2 · Intention/i), { target: { value: "FEAT-412" } });
		expect(window.location.pathname).toBe("/p/openscreen/intents/FEAT-412");
		expect(screen.getByText(/Intention active · FEAT-412/i)).toBeInTheDocument();
	});

	it("displays SDLC phases, clickable blocking gate reasons, and Human Decision Inbox approval", async () => {
		render(<App />);
		await waitReady();

		// Deterministic gate blocking reason reveals on click
		const qaGateBtn = screen.getByRole("button", { name: /QA Critique P0/i });
		fireEvent.click(qaGateBtn);
		expect(screen.getByText(/Raison bloquante :/i)).toBeInTheDocument();
		expect(screen.getByText(/rapid-seek 00:02\.8s/i)).toBeInTheDocument();

		// Tier filtering
		const main = screen.getByRole("main");
		fireEvent.click(within(main).getByRole("button", { name: /Tier 0 \(1\)/i }));
		expect(within(main).getByText(/Correctif index seek WebM sous Linux/i)).toBeInTheDocument();
		expect(
			within(main).queryByText(/Timeline Scrubbing 60fps & Compositor Sync/i),
		).not.toBeInTheDocument();
		fireEvent.click(within(main).getByRole("button", { name: /Tous \(/i }));

		// Human Decision Inbox approval
		const inbox = screen.getByRole("complementary", { name: "Human Decision Inbox" });
		expect(within(inbox).getByText(/En attente \(3\)/i)).toBeInTheDocument();
		const approveButtons = within(inbox).getAllByRole("button", { name: "Approuver" });
		const firstApprove = approveButtons[0];
		expect(firstApprove).toBeDefined();
		if (firstApprove) fireEvent.click(firstApprove);
		expect(await within(inbox).findByText(/En attente \(2\)/i)).toBeInTheDocument();
	});

	it("creates a new intention and a new project from the hierarchy modals", async () => {
		render(<App />);
		await waitReady();

		// Create new intention
		fireEvent.click(screen.getByRole("button", { name: "Nouvelle intention" }));
		const intentDialog = screen.getByRole("dialog", { name: "Nouvelle intention" });
		fireEvent.change(within(intentDialog).getByLabelText(/Référence/i), {
			target: { value: "#1999" },
		});
		fireEvent.change(within(intentDialog).getByLabelText(/Titre de l'intention/i), {
			target: { value: "Export HDR 60fps" },
		});
		fireEvent.click(within(intentDialog).getByRole("button", { name: /Créer l'intention/i }));

		expect(await screen.findByText(/Intention active · #1999/i)).toBeInTheDocument();
		expect(window.location.pathname).toBe("/p/openscreen/intents/%231999");

		// Register new project
		fireEvent.click(screen.getByRole("button", { name: "Nouveau projet" }));
		const projDialog = screen.getByRole("dialog", { name: "Enregistrer un projet" });
		fireEvent.change(within(projDialog).getByLabelText(/Identifiant/i), {
			target: { value: "refract" },
		});
		fireEvent.change(within(projDialog).getByLabelText(/Nom d'affichage/i), {
			target: { value: "Refract" },
		});
		fireEvent.change(within(projDialog).getByLabelText(/Dépôt GitHub/i), {
			target: { value: "example-org/refract" },
		});
		fireEvent.click(within(projDialog).getByRole("button", { name: /Enregistrer le projet/i }));

		await waitFor(() => {
			expect(window.location.pathname).toBe("/p/refract/workflow");
		});
	});

	it("renders Runners & machines de dev with leases, VNC links, and bootstrap modal", async () => {
		render(<App />);
		await waitReady();
		fireEvent.click(screen.getByRole("link", { name: /Runners & machines de dev/i }));
		expect(window.location.pathname).toBe("/p/openscreen/runners");

		expect(screen.getByText("Mac Cloud")).toBeInTheDocument();
		expect(screen.getByText("Vivo Linux")).toBeInTheDocument();
		expect(screen.getByText("Windows QA VM")).toBeInTheDocument();
		expect(screen.getAllByText(/Ouvrir l'écran \(VNC\)/i).length).toBeGreaterThanOrEqual(2);

		// Release an active lease
		const releaseBtns = screen.getAllByRole("button", { name: "Release" });
		const beforeCount = releaseBtns.length;
		const firstRelease = releaseBtns[0];
		expect(firstRelease).toBeDefined();
		if (firstRelease) fireEvent.click(firstRelease);
		await waitFor(() => {
			expect(screen.getAllByRole("button", { name: "Release" }).length).toBe(beforeCount - 1);
		});

		// Open "Ajouter un runner" modal and generate 1-line root command
		fireEvent.click(screen.getByRole("button", { name: /\+ Ajouter un runner/i }));
		const dialog = screen.getByRole("dialog", { name: "Ajouter un runner" });
		fireEvent.click(within(dialog).getByRole("button", { name: /Générer la commande root/i }));
		const cmd = await within(dialog).findByTestId("bootstrap-command");
		expect(cmd.textContent).toContain("macos-qa.sh");
		expect(cmd.textContent).toContain("sudo bash");
	});

	it("renders Quality Control tabs and synchronizes 3-OS video playback + lightbox", async () => {
		render(<App />);
		await waitReady();
		const nav = screen.getByRole("navigation", { name: "Les 4 piliers" });

		// Refract tab
		fireEvent.click(within(nav).getByRole("link", { name: "Refract" }));
		expect(window.location.pathname).toBe("/p/openscreen/quality/refract");
		expect(screen.getByText(/États de parité \(Refract\)/i)).toBeInTheDocument();
		expect(screen.getByText(/monotone-timecode/i)).toBeInTheDocument();

		// E2E tab and jump to defect timestamp
		fireEvent.click(within(nav).getByRole("link", { name: "Tests E2E computer-use" }));
		expect(window.location.pathname).toBe("/p/openscreen/quality/e2e");
		expect(screen.getByText(/Satisfaction : 96\/100/i)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /Voir à 00:02\.8/i }));
		expect(window.location.pathname).toBe("/p/openscreen/quality/evidence/bundle-scrubbing");

		// Now in Dossier de preuve (3-OS Side-by-Side Evidence Viewer)
		const macVideo = screen.getByLabelText("Vidéo preuve macOS Cloud") as HTMLVideoElement;
		const linuxVideo = screen.getByLabelText("Vidéo preuve Linux") as HTMLVideoElement;
		const winVideo = screen.getByLabelText("Vidéo preuve Windows") as HTMLVideoElement;

		const macPlay = vi.spyOn(macVideo, "play").mockResolvedValue();
		const linuxPlay = vi.spyOn(linuxVideo, "play").mockResolvedValue();
		const winPlay = vi.spyOn(winVideo, "play").mockResolvedValue();

		// Synchronized master Play
		fireEvent.click(screen.getByRole("button", { name: /Lire les 3 OS/i }));
		expect(macPlay).toHaveBeenCalledTimes(1);
		expect(linuxPlay).toHaveBeenCalledTimes(1);
		expect(winPlay).toHaveBeenCalledTimes(1);

		// Synchronized scrub
		const scrubSlider = screen.getByRole("slider", {
			name: /Position temporelle synchronisée des 3 OS/i,
		});
		fireEvent.change(scrubSlider, { target: { value: "1.9" } });
		expect(macVideo.currentTime).toBeCloseTo(1.9, 1);
		expect(linuxVideo.currentTime).toBeCloseTo(1.9, 1);
		expect(winVideo.currentTime).toBeCloseTo(1.9, 1);

		// Clickable PNG screenshot opens fullscreen lightbox
		const shotBtn = screen.getByRole("button", { name: /macOS Cloud - Début scrub/i });
		fireEvent.click(shotBtn);
		expect(screen.getByRole("dialog", { name: "Capture plein écran" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Fermer" }));
	});

	it("renders screenshot-only live 3-OS evidence bundles without crashing on missing video or OS", async () => {
		window.history.replaceState(null, "", "/p/openscreen/quality/evidence");
		const liveOverview: DashboardOverview = {
			mode: "live",
			project: {
				id: "openscreen",
				name: "OpenScreen",
				repo: "example-org/openscreen",
				defaultBranch: "main",
			},
			projects: [
				{
					id: "openscreen",
					name: "OpenScreen",
					repo: "example-org/openscreen",
					defaultBranch: "main",
				},
			],
			features: [],
			cards: [],
			runners: [],
			refract: {
				runId: "aucun-run",
				commitSha: "",
				executedAt: "2026-12-23T15:00:00Z",
				states: [],
				invariants: [],
				contracts: {
					totalContracts: 0,
					cleanContracts: 0,
					brokenContracts: 0,
					diffCoreSummary: "",
					changedFiles: [],
				},
			},
			e2eRuns: [],
			evidenceBundles: [
				{
					id: "ev:v2.6.0-rc.1:desktop-smoke",
					sourceBundleIds: ["b-mac-1", "b-win-1"],
					scenarioId: "desktop-smoke",
					title: "Live 3-OS Desktop Smoke",
					featureRef: "",
					releaseTag: "v2.6.0-rc.1",
					createdAt: "2026-12-23T15:00:00Z",
					platforms: {
						macos: {
							platform: "macos",
							runnerName: "Mac Cloud",
							osLabel: "e2e-computer-use",
							hasEvidence: true,
							binarySha256: "a".repeat(64),
							expectedSha256: "a".repeat(64),
							sha256Verified: true,
							videoUrl: "",
							contactSheetUrl: "",
							screenshots: [
								{
									id: "s1",
									label: "Desktop macOS",
									url: "/api/v1/evidence/media/evidence/openscreen/b-mac-1/mac.png",
									timestampSec: 0,
								},
							],
							metrics: {
								codec: "PNG",
								resolution: "1920x1080",
								fps: 0,
								durationSec: 0.4,
								ssimAvg: 1,
								ssimMin: 1,
								maxFrozenFrameRun: 0,
								decodeExitCode: 0,
								monotonicTimecode: true,
								cpuPeakPct: 0,
								ramPeakMb: 0,
							},
						},
						linux: {
							platform: "linux",
							runnerName: "Non exécuté",
							osLabel: "En attente de preuve",
							hasEvidence: false,
							binarySha256: "",
							expectedSha256: "",
							sha256Verified: false,
							videoUrl: "",
							contactSheetUrl: "",
							screenshots: [],
							metrics: {
								codec: "—",
								resolution: "—",
								fps: 0,
								durationSec: 0,
								ssimAvg: 0,
								ssimMin: 0,
								maxFrozenFrameRun: 0,
								decodeExitCode: 0,
								monotonicTimecode: true,
								cpuPeakPct: 0,
								ramPeakMb: 0,
							},
						},
						windows: {
							platform: "windows",
							runnerName: "Windows QA VM",
							osLabel: "e2e-computer-use",
							hasEvidence: true,
							binarySha256: "b".repeat(64),
							expectedSha256: "b".repeat(64),
							sha256Verified: true,
							videoUrl: "",
							contactSheetUrl: "",
							screenshots: [
								{
									id: "s2",
									label: "Desktop Windows",
									url: "/api/v1/evidence/media/evidence/openscreen/b-win-1/win.png",
									timestampSec: 0,
								},
							],
							metrics: {
								codec: "PNG",
								resolution: "1920x1080",
								fps: 0,
								durationSec: 1.3,
								ssimAvg: 1,
								ssimMin: 1,
								maxFrozenFrameRun: 0,
								decodeExitCode: 0,
								monotonicTimecode: true,
								cpuPeakPct: 0,
								ramPeakMb: 0,
							},
						},
					},
				},
			],
			releases: [],
			activeReleaseTag: "",
			fetchedAt: "2026-12-23T15:00:00Z",
		};

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify(liveOverview), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					}),
			),
		);

		render(<App />);
		expect(await screen.findByText(/Preuves R2 3-OS/i)).toBeInTheDocument();
		expect(screen.getByText(/Aucune preuve soumise sur Linux/i)).toBeInTheDocument();
		const macShot = screen.getByRole("button", { name: /macOS Cloud - Desktop macOS/i });
		fireEvent.click(macShot);
		expect(screen.getByRole("dialog", { name: "Capture plein écran" })).toBeInTheDocument();
	});

	it("renders RC & Promotion matrix, filters, waiver workflow, Promote button, and RC cut modal", async () => {
		render(<App />);
		await waitReady();
		fireEvent.click(screen.getByRole("link", { name: /RC & promotion/i }));
		expect(window.location.pathname).toBe("/p/openscreen/releases/v2.6.0-rc.2");

		// Initial rc.2 verdict is NEEDS_OWNER_DECISION
		expect(
			screen.getByRole("status", { name: /Verdict RC : NEEDS_OWNER_DECISION/i }),
		).toBeInTheDocument();
		expect(screen.getByText(/Issue Qualification GitHub #418/i)).toBeInTheDocument();

		// Switching to rc.1 shows BLOCKED_CUT_NEXT_RC
		const releaseSelect = screen.getByLabelText(/Release Candidate/i);
		fireEvent.change(releaseSelect, { target: { value: "v2.6.0-rc.1" } });
		expect(window.location.pathname).toBe("/p/openscreen/releases/v2.6.0-rc.1");
		expect(
			screen.getByRole("status", { name: /Verdict RC : BLOCKED_CUT_NEXT_RC/i }),
		).toBeInTheDocument();

		// Switch back to rc.2 and grant waiver on P1 Linux FAIL cell
		fireEvent.change(releaseSelect, { target: { value: "v2.6.0-rc.2" } });
		fireEvent.click(screen.getByRole("button", { name: "P1" }));
		const failCell = screen.getByRole("button", { name: /Décalage curseur \+6px/i });
		fireEvent.click(failCell);

		const drawer = screen.getByRole("dialog", {
			name: /Preuve wayland-hidpi-150 sur Linux/i,
		});
		fireEvent.click(within(drawer).getByRole("button", { name: /Accorder un waiver \(P1\)/i }));

		const waiverDialog = screen.getByRole("dialog", { name: "Accorder un waiver" });
		fireEvent.change(within(waiverDialog).getByLabelText(/Justification du waiver/i), {
			target: { value: "Validé pour v2.6.0, correctif planifié v2.6.1" },
		});
		fireEvent.click(within(waiverDialog).getByRole("button", { name: "Confirmer le waiver" }));

		// Verdict flips deterministically to PROMOTE_READY and reveals Promote CTA!
		expect(
			await screen.findByRole("status", { name: /Verdict RC : PROMOTE_READY/i }),
		).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Promouvoir sur GitHub/i })).toHaveAttribute(
			"href",
			"https://github.com/example-org/openscreen/actions/workflows/promote.yml",
		);

		// Open "+ Couper une RC" modal and cut v2.6.0-rc.3
		fireEvent.click(screen.getByRole("button", { name: /\+ Couper une RC/i }));
		const cutDialog = screen.getByRole("dialog", { name: "Couper une Release Candidate" });
		expect(within(cutDialog).getByLabelText(/Tag RC/i)).toHaveValue("v2.6.0-rc.3");
		fireEvent.click(within(cutDialog).getByRole("button", { name: /Initialiser la RC/i }));
		expect(
			await within(cutDialog).findByText(/Campagne v2\.6\.0-rc\.3 prête/i),
		).toBeInTheDocument();
	});

	it("does not mutate state or fake success when live-mode HTTP 403/500 occurs, and enforces ISO-8601 waiver expiry", async () => {
		const liveData = { ...buildDemoOverview("openscreen", "v2.6.0-rc.2"), mode: "live" as const };
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/v1/dashboard/overview")) {
				return new Response(JSON.stringify(liveData), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.includes("/api/v1/cards/") && init?.method === "POST") {
				return new Response(JSON.stringify({ error: "FR-091 forbidden" }), {
					status: 403,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.includes("/waivers") && init?.method === "POST") {
				return new Response(JSON.stringify({ error: "DB error" }), {
					status: 500,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("Not Found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		render(<App />);
		await waitFor(() => {
			expect(screen.getByText("Cloud Live")).toBeInTheDocument();
		});

		// Live 403 on card approval must NOT approve card
		const inbox = screen.getByRole("complementary", { name: "Human Decision Inbox" });
		const approveButtons = within(inbox).getAllByRole("button", { name: "Approuver" });
		const firstApprove = approveButtons[0];
		expect(firstApprove).toBeDefined();
		if (firstApprove) fireEvent.click(firstApprove);

		expect(await screen.findByText(/Erreur lors de la réponse : HTTP 403/i)).toBeInTheDocument();
		expect(within(inbox).getByText(/En attente \(3\)/i)).toBeInTheDocument();

		// Live 500 on waiver must NOT grant waiver, and date input converts to ISO-8601 datetime
		fireEvent.click(screen.getByRole("link", { name: /RC & promotion/i }));
		fireEvent.click(screen.getByRole("button", { name: "P1" }));
		fireEvent.click(screen.getByRole("button", { name: /Décalage curseur \+6px/i }));
		const drawer = screen.getByRole("dialog", {
			name: /Preuve wayland-hidpi-150 sur Linux/i,
		});
		fireEvent.click(within(drawer).getByRole("button", { name: /Accorder un waiver \(P1\)/i }));

		const waiverDialog = screen.getByRole("dialog", { name: "Accorder un waiver" });
		fireEvent.change(within(waiverDialog).getByLabelText(/Justification du waiver/i), {
			target: { value: "Test live error" },
		});
		fireEvent.change(within(waiverDialog).getByLabelText(/Date d'expiration ISO/i), {
			target: { value: "2027-01-15" },
		});
		fireEvent.click(within(waiverDialog).getByRole("button", { name: "Confirmer le waiver" }));

		expect(await screen.findByText(/Waiver refusé : HTTP 500/i)).toBeInTheDocument();
		expect(
			screen.getByRole("status", { name: /Verdict RC : NEEDS_OWNER_DECISION/i }),
		).toBeInTheDocument();

		const waiverCall = fetchMock.mock.calls.find(([u]) => String(u).includes("/waivers"));
		expect(waiverCall).toBeDefined();
		const sentBody = JSON.parse(String(waiverCall?.[1]?.body)) as { expiresAt?: string };
		expect(sentBody.expiresAt).toBe("2027-01-15T23:59:59Z");
	});

	it("renders Plugins & Règles page with GitHub App 1-click setup, workflowMode switch, and Merge Switch", async () => {
		render(<App />);
		await waitReady();

		const nav = screen.getByRole("navigation", { name: "Les 4 piliers" });
		fireEvent.click(within(nav).getByRole("link", { name: /Plugins & Règles/i }));
		expect(window.location.pathname).toBe("/p/openscreen/plugins");

		expect(screen.getByText(/Plugin GitHub \(GitHub App\)/i)).toBeInTheDocument();
		expect(
			screen.getByRole("link", { name: /Créer la GitHub App \(1 clic\)/i }),
		).toBeInTheDocument();
		expect(screen.getByText(/GitLab Issues & MRs/i)).toBeInTheDocument();
		expect(screen.getByText(/Jira \/ Linear/i)).toBeInTheDocument();

		// GitHub org & repo catalog picker renders installed org and allows activating a repo
		expect(await screen.findByText(/Organisations & dépôts GitHub autorisés/i)).toBeInTheDocument();
		expect(await screen.findByText("example-org/cloud-portal")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /\+ Activer dans Rusuban/i }));
		expect(await screen.findByText(/activé dans Rusuban/i)).toBeInTheDocument();

		// Switch workflowMode to Release Train and toggle Merge Switch
		fireEvent.click(screen.getByRole("button", { name: /Release Train/i }));
		fireEvent.click(screen.getByRole("button", { name: /Armer les merges serveur/i }));
		expect(await screen.findByText(/Merges ARMÉS/i)).toBeInTheDocument();

		// Notifications & Alertes panel is integrated inside Plugins & Règles
		expect(screen.getByText(/Notifications & Alertes/i)).toBeInTheDocument();
		const channelsSection = screen.getByRole("region", { name: "Canaux configurés" });
		expect(await within(channelsSection).findByText("Discord #rusuban-alerts")).toBeInTheDocument();
	});

	it("renders STALLED run badges cleanly and cancels a stalled run in Workflow and Runners views", async () => {
		render(<App />);
		await waitReady();

		// Demo overview includes a STALLED run attached to FEAT-412
		const stalledBadges = screen.getAllByText("STALLED");
		expect(stalledBadges.length).toBeGreaterThanOrEqual(1);
		expect(stalledBadges[0]).toHaveClass("tag", "stalled");

		const cancelBtn = screen.getByRole("button", {
			name: "Annuler le run run-win-stalled-902",
		});
		fireEvent.click(cancelBtn);

		expect(await screen.findByText(/Run run-win-stalled-902 annulé/i)).toBeInTheDocument();
		await waitFor(() => {
			expect(
				screen.queryByRole("button", { name: "Annuler le run run-win-stalled-902" }),
			).not.toBeInTheDocument();
		});
		expect(screen.getByText("Annulé")).toBeInTheDocument();
	});

	it("calls POST /api/v1/runs/:runId/cancel and refreshes state in live mode from Runners view", async () => {
		let cancelled = false;
		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/v1/dashboard/overview")) {
				const base = buildDemoOverview("openscreen", "v2.6.0-rc.2");
				const liveData: DashboardOverview = {
					...base,
					mode: "live",
					runs: (base.runs ?? []).map((r) =>
						cancelled && r.id === "run-win-stalled-902" ? { ...r, status: "cancelled" } : r,
					),
				};
				return new Response(JSON.stringify(liveData), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/api/v1/runs/run-win-stalled-902/cancel") && init?.method === "POST") {
				cancelled = true;
				return new Response(
					JSON.stringify({
						ok: true,
						run: {
							id: "run-win-stalled-902",
							projectId: "openscreen",
							featureRef: "FEAT-412",
							runnerId: "win-qa-vm-01",
							engine: "e2e-computer-use",
							title: "E2E WGC — Capture & rapid-seek Windows QA VM",
							status: "cancelled",
							durationSec: 492,
							startedAt: "2026-12-23T09:59:10Z",
							finishedAt: "2026-12-27T10:55:00Z",
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response("Not Found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		render(<App />);
		await waitFor(() => {
			expect(screen.getByText("Cloud Live")).toBeInTheDocument();
		});

		fireEvent.click(screen.getByRole("link", { name: /Runners & machines de dev/i }));
		expect(screen.getByText("STALLED")).toHaveClass("tag", "stalled");

		fireEvent.click(screen.getByRole("button", { name: "Annuler le run run-win-stalled-902" }));

		await waitFor(() => {
			expect(
				screen.queryByRole("button", { name: "Annuler le run run-win-stalled-902" }),
			).not.toBeInTheDocument();
		});

		const cancelCall = fetchMock.mock.calls.find(([u]) =>
			String(u).endsWith("/api/v1/runs/run-win-stalled-902/cancel"),
		);
		expect(cancelCall).toBeDefined();
		expect(cancelCall?.[1]?.method).toBe("POST");
	});
});
