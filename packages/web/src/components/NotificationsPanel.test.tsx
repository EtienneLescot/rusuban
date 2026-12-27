import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationDeliveryRecord, PublicNotificationChannel } from "../types/factory";
import { NotificationsPanel } from "./NotificationsPanel";

describe("NotificationsPanel", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("renders demo channels with masked URLs, event pills, and recent deliveries table", async () => {
		render(<NotificationsPanel projectId="openscreen" projectName="OpenScreen" demoMode />);

		const channelsSection = screen.getByRole("region", { name: "Canaux configurés" });
		expect(await within(channelsSection).findByText("Discord #rusuban-alerts")).toBeInTheDocument();
		expect(
			within(channelsSection).getByText("https://discord.com/api/webhooks/129483/••••k9Qx"),
		).toBeInTheDocument();
		expect(within(channelsSection).getByText("ntfy.sh Mobile Push")).toBeInTheDocument();
		expect(within(channelsSection).getByText("https://ntfy.sh/••••-ops")).toBeInTheDocument();
		expect(within(channelsSection).getByText("Auth configurée")).toBeInTheDocument();

		const table = screen.getByRole("table", { name: "Historique des envois récents" });
		expect(within(table).getByText("HTTP 204 OK")).toBeInTheDocument();
		expect(within(table).getByText(/HTTP 429 · Rate limited/i)).toBeInTheDocument();
	});

	it("validates HTTPS URL, creates a channel via REST API, and renders maskedUrl", async () => {
		const initialChannels: PublicNotificationChannel[] = [];
		const initialDeliveries: NotificationDeliveryRecord[] = [];
		const createdChannel: PublicNotificationChannel = {
			id: "ch-slack-1",
			projectId: "openscreen",
			name: "Slack #release-ops",
			kind: "slack",
			maskedUrl: "https://hooks.slack.com/services/T000/B000/••••9999",
			hasSecret: true,
			events: ["run.completed", "run.failed", "run.stalled", "runner.dropped", "decision.required"],
			enabled: true,
			createdAt: "2026-12-27T10:00:00Z",
			updatedAt: "2026-12-27T10:00:00Z",
		};

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/notifications/channels") && (!init?.method || init.method === "GET")) {
				return new Response(JSON.stringify({ channels: initialChannels }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/notifications/deliveries")) {
				return new Response(JSON.stringify({ deliveries: initialDeliveries }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/notifications/channels") && init?.method === "POST") {
				return new Response(JSON.stringify({ channel: createdChannel }), {
					status: 201,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("Not Found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		const onNotify = vi.fn();
		render(
			<NotificationsPanel
				projectId="openscreen"
				projectName="OpenScreen"
				demoMode={false}
				onNotify={onNotify}
			/>,
		);

		expect(await screen.findByText(/Aucun canal de notification configuré/i)).toBeInTheDocument();

		// Reject non-HTTPS URL client-side
		fireEvent.change(screen.getByLabelText("Nom du canal"), {
			target: { value: "Slack #release-ops" },
		});
		fireEvent.change(screen.getByLabelText("Type de canal"), {
			target: { value: "slack" },
		});
		fireEvent.change(screen.getByLabelText("URL du webhook (HTTPS)"), {
			target: { value: "http://hooks.slack.com/services/insecure" },
		});
		fireEvent.click(screen.getByRole("button", { name: /\+ Ajouter le canal/i }));
		expect(
			screen.getByText(/L'URL du webhook doit utiliser le protocole HTTPS/i),
		).toBeInTheDocument();
		expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);

		// Enter valid HTTPS URL, secret header, and toggle event filter chips
		fireEvent.change(screen.getByLabelText("URL du webhook (HTTPS)"), {
			target: { value: "https://hooks.slack.com/services/T000/B000/SECRET9999" },
		});
		fireEvent.change(screen.getByLabelText("En-tête Secret / Auth (optionnel)"), {
			target: { value: "Bearer top-secret-token" },
		});
		fireEvent.click(screen.getByRole("button", { name: "run.completed" }));
		fireEvent.click(screen.getByRole("button", { name: "rc.gate_changed" }));
		fireEvent.click(screen.getByRole("button", { name: /\+ Ajouter le canal/i }));

		expect(await screen.findByText("Slack #release-ops")).toBeInTheDocument();
		expect(
			screen.getByText("https://hooks.slack.com/services/T000/B000/••••9999"),
		).toBeInTheDocument();
		expect(screen.queryByText(/SECRET9999/)).not.toBeInTheDocument();
		expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("Slack #release-ops"));

		const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
		expect(postCall?.[0]).toBe("/api/v1/projects/openscreen/notifications/channels");
		const sentBody = JSON.parse(String(postCall?.[1]?.body)) as {
			name: string;
			kind: string;
			url: string;
			secretHeader?: string;
			events: string[];
			enabled?: boolean;
		};
		expect(sentBody).toMatchObject({
			name: "Slack #release-ops",
			kind: "slack",
			url: "https://hooks.slack.com/services/T000/B000/SECRET9999",
			secretHeader: "Bearer top-secret-token",
			enabled: true,
		});
		expect(sentBody.events).toContain("run.completed");
		expect(sentBody.events).not.toContain("rc.gate_changed");
	});

	it("triggers Test ping, renders inline HTTP 200 OK / error result, and toggles + deletes channel", async () => {
		const channel: PublicNotificationChannel = {
			id: "ch-1",
			projectId: "openscreen",
			name: "Discord #qa",
			kind: "discord",
			maskedUrl: "https://discord.com/api/webhooks/777/••••abcd",
			hasSecret: false,
			events: ["run.stalled", "run.failed"],
			enabled: true,
			createdAt: "2026-12-27T09:00:00Z",
			updatedAt: "2026-12-27T09:00:00Z",
		};
		let testAttempt = 0;

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/notifications/channels") && (!init?.method || init.method === "GET")) {
				return new Response(JSON.stringify({ channels: [channel] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/notifications/deliveries")) {
				return new Response(JSON.stringify({ deliveries: [] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/notifications/channels/ch-1/test") && init?.method === "POST") {
				testAttempt += 1;
				const delivery: NotificationDeliveryRecord =
					testAttempt === 1
						? {
								id: "del-test-1",
								projectId: "openscreen",
								channelId: "ch-1",
								channelName: "Discord #qa",
								kind: "discord",
								eventType: "run.completed",
								title: "Test ping",
								status: "sent",
								httpStatus: 200,
								createdAt: "2026-12-27T10:15:00Z",
							}
						: {
								id: "del-test-2",
								projectId: "openscreen",
								channelId: "ch-1",
								channelName: "Discord #qa",
								kind: "discord",
								eventType: "run.completed",
								title: "Test ping",
								status: "failed",
								httpStatus: 502,
								error: "Upstream Bad Gateway",
								createdAt: "2026-12-27T10:16:00Z",
							};
				return new Response(JSON.stringify({ delivery }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.endsWith("/notifications/channels/ch-1") && init?.method === "PATCH") {
				const patch = JSON.parse(String(init.body)) as { enabled?: boolean };
				return new Response(
					JSON.stringify({
						channel: { ...channel, enabled: patch.enabled ?? channel.enabled },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url.endsWith("/notifications/channels/ch-1") && init?.method === "DELETE") {
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response("Not Found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		render(<NotificationsPanel projectId="openscreen" projectName="OpenScreen" demoMode={false} />);

		expect(await screen.findByText("Discord #qa")).toBeInTheDocument();

		// 1. Trigger Test ping -> HTTP 200 OK inline + recent deliveries updated
		fireEvent.click(screen.getByRole("button", { name: "Tester Discord #qa" }));
		expect(await screen.findByText("Ping de test livré avec succès.")).toBeInTheDocument();
		const table = screen.getByRole("table", { name: "Historique des envois récents" });
		expect(within(table).getByText("HTTP 200 OK")).toBeInTheDocument();

		// 2. Trigger second Test ping -> HTTP 502 error rendered inline
		fireEvent.click(screen.getByRole("button", { name: "Tester Discord #qa" }));
		expect(await screen.findByText("Échec HTTP 502")).toBeInTheDocument();
		expect(screen.getByText("Upstream Bad Gateway")).toBeInTheDocument();

		// 3. Toggle channel off via switch (PATCH)
		const toggleSwitch = screen.getByRole("switch", {
			name: "Activer ou mettre en pause Discord #qa",
		});
		expect(toggleSwitch).toHaveAttribute("aria-checked", "true");
		fireEvent.click(toggleSwitch);
		await waitFor(() => {
			expect(toggleSwitch).toHaveAttribute("aria-checked", "false");
		});
		expect(within(toggleSwitch).getByText("Pause")).toBeInTheDocument();

		// 4. Delete channel (DELETE) — removed from channels list while historical deliveries remain
		const channelsSection = screen.getByRole("region", { name: "Canaux configurés" });
		fireEvent.click(within(channelsSection).getByRole("button", { name: "Supprimer Discord #qa" }));
		await waitFor(() => {
			expect(within(channelsSection).queryByText("Discord #qa")).not.toBeInTheDocument();
		});
	});
});
