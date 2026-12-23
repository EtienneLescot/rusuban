import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { buildDemoOverview } from "./data/demoFixtures";

describe("@rusuban/web Dashboard", () => {
	beforeEach(() => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Offline demo test mode")));
	});

	async function waitReady() {
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Actualiser" })).toBeEnabled();
		});
	}

	it("renders the 4-pillar sidebar navigation and OpenScreen demo project", async () => {
		render(<App />);
		await waitReady();

		const nav = screen.getByRole("navigation", { name: "Les 4 piliers" });
		expect(within(nav).getByRole("button", { name: /Workflow/i })).toBeInTheDocument();
		expect(
			within(nav).getByRole("button", { name: /Runners & machines de dev/i }),
		).toBeInTheDocument();
		expect(within(nav).getByRole("button", { name: /Contrôle qualité/i })).toBeInTheDocument();
		expect(within(nav).getByRole("button", { name: /Refract/i })).toBeInTheDocument();
		expect(
			within(nav).getByRole("button", { name: /Tests E2E computer-use/i }),
		).toBeInTheDocument();
		expect(within(nav).getByRole("button", { name: /Dossier de preuve/i })).toBeInTheDocument();
		expect(within(nav).getByRole("button", { name: /RC & promotion/i })).toBeInTheDocument();
		expect(screen.getByText("Mode Démo")).toBeInTheDocument();
		expect(screen.getByDisplayValue(/OpenScreen/i)).toBeInTheDocument();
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
		fireEvent.click(screen.getByRole("button", { name: /Tier 0 \(1\)/i }));
		expect(screen.getByText(/Correctif index seek WebM sous Linux/i)).toBeInTheDocument();
		expect(
			screen.queryByText(/Timeline Scrubbing 60fps & Compositor Sync/i),
		).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /Tous \(/i }));

		// Human Decision Inbox approval
		const inbox = screen.getByRole("complementary", { name: "Human Decision Inbox" });
		expect(within(inbox).getByText(/En attente \(3\)/i)).toBeInTheDocument();
		const approveButtons = within(inbox).getAllByRole("button", { name: "Approuver" });
		const firstApprove = approveButtons[0];
		expect(firstApprove).toBeDefined();
		if (firstApprove) fireEvent.click(firstApprove);
		expect(await within(inbox).findByText(/En attente \(2\)/i)).toBeInTheDocument();
	});

	it("renders Runners & machines de dev with leases, VNC links, and bootstrap modal", async () => {
		render(<App />);
		await waitReady();
		fireEvent.click(screen.getByRole("button", { name: /Runners & machines de dev/i }));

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
		fireEvent.click(within(nav).getByRole("button", { name: "Refract" }));
		expect(screen.getByText(/États de parité \(Refract\)/i)).toBeInTheDocument();
		expect(screen.getByText(/monotone-timecode/i)).toBeInTheDocument();

		// E2E tab and jump to defect timestamp
		fireEvent.click(within(nav).getByRole("button", { name: "Tests E2E computer-use" }));
		expect(screen.getByText(/Satisfaction : 96\/100/i)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /Voir à 00:02\.8/i }));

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

	it("renders RC & Promotion matrix, filters, and P1/P2 waiver workflow updating verdict", async () => {
		render(<App />);
		await waitReady();
		fireEvent.click(screen.getByRole("button", { name: /RC & promotion/i }));

		// Initial rc.2 verdict is NEEDS_OWNER_DECISION
		expect(
			screen.getByRole("status", { name: /Verdict RC : NEEDS_OWNER_DECISION/i }),
		).toBeInTheDocument();
		expect(screen.getByText(/Issue Qualification GitHub #418/i)).toBeInTheDocument();

		// Switching to rc.1 shows BLOCKED_CUT_NEXT_RC
		const releaseSelect = screen.getByLabelText(/Release Candidate/i);
		fireEvent.change(releaseSelect, { target: { value: "v2.6.0-rc.1" } });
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

		// Verdict flips deterministically to PROMOTE_READY!
		expect(
			await screen.findByRole("status", { name: /Verdict RC : PROMOTE_READY/i }),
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
		fireEvent.click(screen.getByRole("button", { name: /RC & promotion/i }));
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
});
