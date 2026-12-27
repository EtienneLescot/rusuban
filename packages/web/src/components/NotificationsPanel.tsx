import { useCallback, useEffect, useState } from "react";
import {
	createNotificationChannel,
	deleteNotificationChannel,
	listNotificationChannels,
	listNotificationDeliveries,
	testNotificationChannel,
	updateNotificationChannel,
} from "../api/client";
import { NOTIFICATION_EVENT_KINDS } from "../data/demoFixtures";
import type {
	NotificationChannelKind,
	NotificationDeliveryRecord,
	NotificationEventKind,
	PublicNotificationChannel,
} from "../types/factory";

export interface NotificationsPanelProps {
	projectId: string;
	projectName: string;
	demoMode: boolean;
	onNotify?: (message: string, kind?: "ok" | "error") => void;
}

const CHANNEL_KIND_META: Record<
	NotificationChannelKind,
	{
		label: string;
		badgeClass: string;
		urlPlaceholder: string;
		secretPlaceholder: string;
	}
> = {
	discord: {
		label: "Discord",
		badgeClass: "blue",
		urlPlaceholder: "https://discord.com/api/webhooks/...",
		secretPlaceholder: "Optionnel (non requis par Discord)",
	},
	ntfy: {
		label: "ntfy.sh",
		badgeClass: "green",
		urlPlaceholder: "https://ntfy.sh/mon-topic-rusuban",
		secretPlaceholder: "Bearer tk_... (optionnel)",
	},
	slack: {
		label: "Slack",
		badgeClass: "vermilion",
		urlPlaceholder: "https://hooks.slack.com/services/...",
		secretPlaceholder: "Optionnel (Incoming Webhook Slack)",
	},
	webhook: {
		label: "Webhook HTTPS",
		badgeClass: "amber",
		urlPlaceholder: "https://api.example.com/webhooks/rusuban",
		secretPlaceholder: "Bearer ... ou secret d'en-tête (optionnel)",
	},
};

const EVENT_HINTS: Record<NotificationEventKind, string> = {
	"run.completed": "Run terminé avec succès",
	"run.failed": "Échec d'un run",
	"run.stalled": "Run bloqué (heartbeat perdu)",
	"runner.dropped": "Runner déconnecté de la flotte",
	"rc.gate_changed": "Verdict RC modifié",
	"decision.required": "Nouvelle carte dans la Human Decision Inbox",
};

const DEFAULT_EVENTS: NotificationEventKind[] = [
	"run.failed",
	"run.stalled",
	"runner.dropped",
	"rc.gate_changed",
	"decision.required",
];

function formatDeliveryTime(raw: string): string {
	if (!raw) return "—";
	const ms = Date.parse(raw);
	if (Number.isNaN(ms)) return raw;
	return new Date(ms).toLocaleString("fr-FR", {
		day: "2-digit",
		month: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function isValidHttpsUrl(raw: string): boolean {
	try {
		const parsed = new URL(raw.trim());
		return parsed.protocol === "https:";
	} catch {
		return false;
	}
}

export function NotificationsPanel({
	projectId,
	projectName,
	demoMode,
	onNotify,
}: NotificationsPanelProps) {
	const [channels, setChannels] = useState<PublicNotificationChannel[]>([]);
	const [deliveries, setDeliveries] = useState<NotificationDeliveryRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);

	// Form state
	const [name, setName] = useState("");
	const [kind, setKind] = useState<NotificationChannelKind>("discord");
	const [url, setUrl] = useState("");
	const [secretHeader, setSecretHeader] = useState("");
	const [selectedEvents, setSelectedEvents] = useState<NotificationEventKind[]>(DEFAULT_EVENTS);
	const [formError, setFormError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	// Per-channel busy & inline test feedback state
	const [togglingId, setTogglingId] = useState<string | null>(null);
	const [testingId, setTestingId] = useState<string | null>(null);
	const [deletingId, setDeletingId] = useState<string | null>(null);
	const [testResults, setTestResults] = useState<Record<string, NotificationDeliveryRecord>>({});

	const loadData = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const [chList, delList] = await Promise.all([
				listNotificationChannels(projectId, demoMode),
				listNotificationDeliveries(projectId, demoMode),
			]);
			setChannels(chList);
			setDeliveries(delList);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Erreur de chargement";
			setLoadError(msg);
		} finally {
			setLoading(false);
		}
	}, [projectId, demoMode]);

	useEffect(() => {
		setTestResults({});
		void loadData();
	}, [loadData]);

	function toggleEventSelection(eventKind: NotificationEventKind) {
		setFormError(null);
		setSelectedEvents((prev) =>
			prev.includes(eventKind) ? prev.filter((e) => e !== eventKind) : [...prev, eventKind],
		);
	}

	async function handleCreate(e: React.FormEvent) {
		e.preventDefault();
		const trimmedName = name.trim();
		const trimmedUrl = url.trim();
		if (!trimmedName) {
			setFormError("Indique un nom pour ce canal de notification.");
			return;
		}
		if (!isValidHttpsUrl(trimmedUrl)) {
			setFormError("L'URL du webhook doit utiliser le protocole HTTPS (https://...).");
			return;
		}
		if (selectedEvents.length === 0) {
			setFormError("Sélectionne au moins un événement à notifier.");
			return;
		}

		setFormError(null);
		setSubmitting(true);
		try {
			const created = await createNotificationChannel(
				projectId,
				{
					name: trimmedName,
					kind,
					url: trimmedUrl,
					events: selectedEvents,
					enabled: true,
					secretHeader: secretHeader.trim() || undefined,
				},
				demoMode,
			);
			setChannels((prev) => [created, ...prev]);
			setName("");
			setUrl("");
			setSecretHeader("");
			onNotify?.(`Canal « ${created.name} » ajouté pour ${projectName}.`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la création";
			setFormError(msg);
			onNotify?.(`Impossible d'ajouter le canal : ${msg}`, "error");
		} finally {
			setSubmitting(false);
		}
	}

	async function handleToggleEnabled(channel: PublicNotificationChannel) {
		setTogglingId(channel.id);
		try {
			const updated = await updateNotificationChannel(
				projectId,
				channel.id,
				{ enabled: !channel.enabled },
				demoMode,
				channel,
			);
			setChannels((prev) => prev.map((c) => (c.id === channel.id ? updated : c)));
			onNotify?.(
				updated.enabled
					? `Canal « ${updated.name} » activé.`
					: `Canal « ${updated.name} » mis en pause.`,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la mise à jour";
			onNotify?.(`Impossible de modifier « ${channel.name} » : ${msg}`, "error");
		} finally {
			setTogglingId(null);
		}
	}

	async function handleTest(channel: PublicNotificationChannel) {
		setTestingId(channel.id);
		try {
			const delivery = await testNotificationChannel(projectId, channel.id, demoMode, {
				name: channel.name,
				kind: channel.kind,
			});
			setTestResults((prev) => ({ ...prev, [channel.id]: delivery }));
			setDeliveries((prev) => [delivery, ...prev.filter((d) => d.id !== delivery.id)]);
			if (delivery.status === "sent") {
				onNotify?.(
					`Ping de test envoyé vers « ${channel.name} » (HTTP ${delivery.httpStatus ?? 200}).`,
				);
			} else {
				onNotify?.(
					`Échec du test vers « ${channel.name} » : ${delivery.error ?? `HTTP ${delivery.httpStatus ?? "?"}`}`,
					"error",
				);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec du ping de test";
			const failedRecord: NotificationDeliveryRecord = {
				id: `err_${Date.now()}`,
				projectId,
				channelId: channel.id,
				channelName: channel.name,
				kind: channel.kind,
				eventType: "test",
				title: "Ping de test Rusuban Cloud",
				status: "failed",
				error: msg,
				createdAt: new Date().toISOString(),
			};
			setTestResults((prev) => ({ ...prev, [channel.id]: failedRecord }));
			onNotify?.(`Test de notification échoué : ${msg}`, "error");
		} finally {
			setTestingId(null);
		}
	}

	async function handleDelete(channel: PublicNotificationChannel) {
		setDeletingId(channel.id);
		try {
			await deleteNotificationChannel(projectId, channel.id, demoMode);
			setChannels((prev) => prev.filter((c) => c.id !== channel.id));
			setTestResults((prev) => {
				const next = { ...prev };
				delete next[channel.id];
				return next;
			});
			onNotify?.(`Canal « ${channel.name} » supprimé.`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Échec de la suppression";
			onNotify?.(`Impossible de supprimer « ${channel.name} » : ${msg}`, "error");
		} finally {
			setDeletingId(null);
		}
	}

	const activeCount = channels.filter((c) => c.enabled).length;
	const kindMeta = CHANNEL_KIND_META[kind];

	return (
		<section className="card-panel notify-panel" aria-label="Notifications et alertes">
			<div className="notify-head">
				<div>
					<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
						<h3 style={{ margin: 0, fontSize: 15.5, color: "var(--text-hi)" }}>
							Notifications &amp; Alertes
						</h3>
						<span className="tag blue">Discord · ntfy.sh · Slack · Webhook HTTPS</span>
					</div>
					<span style={{ fontSize: 12, color: "var(--text-3)" }}>
						Reçois les alertes temps réel de Rusuban Cloud pour{" "}
						<strong style={{ color: "var(--text-1)" }}>{projectName}</strong> (runs bloqués, échecs,
						déconnexions runner, verdicts RC et décisions humaines).
					</span>
				</div>
				<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
					<span className={`tag ${activeCount > 0 ? "green" : ""}`}>
						{activeCount}/{channels.length} actif(s)
					</span>
					<button
						type="button"
						className="btn btn-sm"
						disabled={loading}
						onClick={() => void loadData()}
					>
						{loading ? "Chargement..." : "↻ Rafraîchir"}
					</button>
				</div>
			</div>

			{loadError && (
				<div className="gate-reason-box fail" role="alert">
					<strong>Erreur de chargement des notifications</strong>
					<span>{loadError}</span>
				</div>
			)}

			<form className="notify-form" onSubmit={handleCreate} noValidate>
				<div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-hi)" }}>
					Ajouter un canal de notification
				</div>

				<div className="notify-form-grid">
					<div className="field">
						<label htmlFor="notify-channel-name">Nom du canal</label>
						<input
							id="notify-channel-name"
							type="text"
							required
							placeholder="ex: Discord #ops-alerts"
							value={name}
							onChange={(e) => {
								setFormError(null);
								setName(e.target.value);
							}}
						/>
					</div>

					<div className="field">
						<label htmlFor="notify-channel-kind">Type de canal</label>
						<select
							id="notify-channel-kind"
							value={kind}
							onChange={(e) => setKind(e.target.value as NotificationChannelKind)}
						>
							<option value="discord">Discord</option>
							<option value="ntfy">ntfy.sh</option>
							<option value="slack">Slack</option>
							<option value="webhook">Webhook HTTPS</option>
						</select>
					</div>

					<div className="field">
						<label htmlFor="notify-channel-url">URL du webhook (HTTPS)</label>
						<input
							id="notify-channel-url"
							type="url"
							required
							placeholder={kindMeta.urlPlaceholder}
							value={url}
							onChange={(e) => {
								setFormError(null);
								setUrl(e.target.value);
							}}
						/>
						<span className="notify-field-hint">
							HTTPS obligatoire — l&apos;URL est masquée côté serveur après enregistrement.
						</span>
					</div>

					<div className="field">
						<label htmlFor="notify-channel-secret">En-tête Secret / Auth (optionnel)</label>
						<input
							id="notify-channel-secret"
							type="password"
							autoComplete="new-password"
							placeholder={kindMeta.secretPlaceholder}
							value={secretHeader}
							onChange={(e) => setSecretHeader(e.target.value)}
						/>
						<span className="notify-field-hint">
							Envoyé comme en-tête d&apos;authentification. Jamais réaffiché en clair.
						</span>
					</div>
				</div>

				<fieldset className="fieldset-reset notify-events-fieldset" aria-label="Événements abonnés">
					<legend className="notify-events-legend">Événements déclencheurs</legend>
					<div className="chip-row">
						{NOTIFICATION_EVENT_KINDS.map((eventKind) => {
							const active = selectedEvents.includes(eventKind);
							return (
								<button
									key={eventKind}
									type="button"
									className="chip mono"
									aria-pressed={active}
									title={EVENT_HINTS[eventKind]}
									onClick={() => toggleEventSelection(eventKind)}
								>
									{eventKind}
								</button>
							);
						})}
					</div>
				</fieldset>

				{formError && (
					<div className="gate-reason-box fail" role="alert">
						<span>{formError}</span>
					</div>
				)}

				<div className="notify-form-foot">
					<span className="notify-field-hint">
						{selectedEvents.length} événement(s) sélectionné(s)
					</span>
					<button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
						{submitting ? "Ajout..." : "+ Ajouter le canal"}
					</button>
				</div>
			</form>

			<section className="notify-subsection" aria-label="Canaux configurés">
				<div className="notify-subsection-head">
					<h4>Canaux configurés ({channels.length})</h4>
				</div>

				{channels.length === 0 ? (
					<div className="notify-empty">
						Aucun canal de notification configuré pour {projectName}. Ajoute un webhook Discord,
						ntfy.sh, Slack ou HTTPS ci-dessus.
					</div>
				) : (
					<div className="notify-channel-list">
						{channels.map((channel) => {
							const meta = CHANNEL_KIND_META[channel.kind] ?? CHANNEL_KIND_META.webhook;
							const testDelivery = testResults[channel.id];
							return (
								<article
									key={channel.id}
									className={`notify-channel-card ${channel.enabled ? "" : "disabled"}`}
								>
									<div className="notify-channel-top">
										<div className="notify-channel-info">
											<div className="notify-channel-title-row">
												<strong style={{ color: "var(--text-hi)", fontSize: 13.5 }}>
													{channel.name}
												</strong>
												<span className={`tag ${meta.badgeClass}`}>{meta.label}</span>
												{channel.hasSecret && <span className="tag mono">Auth configurée</span>}
											</div>
											<code className="mono notify-masked-url">{channel.maskedUrl}</code>
											<div className="notify-events-pills">
												{channel.events.map((ev) => (
													<span
														key={ev}
														className={`tag mono ${ev === "run.stalled" ? "stalled" : ""}`}
														title={EVENT_HINTS[ev]}
													>
														{ev}
													</span>
												))}
											</div>
										</div>

										<div className="notify-channel-actions">
											<button
												type="button"
												role="switch"
												aria-checked={channel.enabled}
												aria-label={`Activer ou mettre en pause ${channel.name}`}
												className="notify-switch"
												disabled={togglingId === channel.id}
												onClick={() => void handleToggleEnabled(channel)}
											>
												<span className="notify-switch-track" aria-hidden="true">
													<span className="notify-switch-thumb" />
												</span>
												<span>{channel.enabled ? "Actif" : "Pause"}</span>
											</button>

											<button
												type="button"
												className="btn btn-sm"
												disabled={testingId === channel.id}
												aria-label={`Tester ${channel.name}`}
												onClick={() => void handleTest(channel)}
											>
												{testingId === channel.id ? "Envoi..." : "Test"}
											</button>

											<button
												type="button"
												className="btn btn-reject btn-sm"
												disabled={deletingId === channel.id}
												aria-label={`Supprimer ${channel.name}`}
												onClick={() => void handleDelete(channel)}
											>
												{deletingId === channel.id ? "..." : "Supprimer"}
											</button>
										</div>
									</div>

									{testDelivery && (
										<div
											className={`notify-test-result ${testDelivery.status}`}
											role="status"
											aria-live="polite"
										>
											<span
												className={`tag mono ${testDelivery.status === "sent" ? "green" : "red"}`}
											>
												{testDelivery.status === "sent"
													? `HTTP ${testDelivery.httpStatus ?? 200} OK`
													: `Échec${testDelivery.httpStatus ? ` HTTP ${testDelivery.httpStatus}` : ""}`}
											</span>
											<span>
												{testDelivery.status === "sent"
													? "Ping de test livré avec succès."
													: (testDelivery.error ?? "Erreur lors de l'envoi du ping de test.")}
											</span>
										</div>
									)}
								</article>
							);
						})}
					</div>
				)}
			</section>

			<div className="notify-subsection">
				<div className="notify-subsection-head">
					<h4>Envois récents ({deliveries.length})</h4>
				</div>

				{deliveries.length === 0 ? (
					<div className="notify-empty">Aucun envoi de notification enregistré pour le moment.</div>
				) : (
					<div className="notify-deliveries-table-wrap">
						<table className="notify-deliveries-table" aria-label="Historique des envois récents">
							<thead>
								<tr>
									<th>Horodatage</th>
									<th>Canal</th>
									<th>Événement</th>
									<th>Statut</th>
									<th>HTTP / Erreur</th>
								</tr>
							</thead>
							<tbody>
								{deliveries.slice(0, 15).map((del) => {
									const kindInfo = CHANNEL_KIND_META[del.kind] ?? CHANNEL_KIND_META.webhook;
									return (
										<tr key={del.id}>
											<td data-label="Horodatage" className="mono" title={del.createdAt}>
												{formatDeliveryTime(del.createdAt)}
											</td>
											<td data-label="Canal">
												<span className="notify-delivery-channel">
													<strong>{del.channelName}</strong>
													<span className={`tag ${kindInfo.badgeClass}`}>{kindInfo.label}</span>
												</span>
											</td>
											<td data-label="Événement">
												<span
													className={`tag mono ${del.eventType === "run.stalled" ? "stalled" : ""}`}
												>
													{del.eventType}
												</span>
											</td>
											<td data-label="Statut">
												<span className={`tag ${del.status === "sent" ? "green" : "red"}`}>
													{del.status === "sent" ? "SENT" : "FAILED"}
												</span>
											</td>
											<td data-label="HTTP / Erreur" className="mono notify-delivery-detail">
												{del.status === "sent"
													? `HTTP ${del.httpStatus ?? 200} OK`
													: [
															del.httpStatus ? `HTTP ${del.httpStatus}` : null,
															del.error ?? "Erreur de livraison",
														]
															.filter(Boolean)
															.join(" · ")}
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
				)}
			</div>
		</section>
	);
}
