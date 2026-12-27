import {
	type CreateNotificationChannelInput,
	CreateNotificationChannelInputSchema,
	DEFAULT_RUN_STALL_POLICY,
	maskNotificationWebhookUrl,
	NOTIFICATION_CHANNEL_KINDS,
	NOTIFICATION_EVENT_KINDS,
	type NotificationChannelConfig,
	NotificationChannelConfigSchema,
	type NotificationChannelKind,
	NotificationChannelKindSchema,
	type NotificationDeliveryRecord,
	NotificationDeliveryRecordSchema,
	type NotificationDeliveryStatus,
	NotificationDeliveryStatusSchema,
	type NotificationEventKind,
	NotificationEventKindSchema,
	NotificationWebhookUrlSchema,
	type PublicNotificationChannel,
	PublicNotificationChannelSchema,
	type RunStallPolicy,
	RunStallPolicySchema,
	toPublicNotificationChannel,
	type UpdateNotificationChannelInput,
	UpdateNotificationChannelInputSchema,
	validateNotificationWebhookUrl,
} from "@rusuban/protocol";
import { signHmacSha256Hex } from "./crypto.js";

export {
	type CreateNotificationChannelInput,
	CreateNotificationChannelInputSchema,
	DEFAULT_RUN_STALL_POLICY,
	maskNotificationWebhookUrl,
	NOTIFICATION_CHANNEL_KINDS,
	NOTIFICATION_EVENT_KINDS,
	type NotificationChannelConfig,
	NotificationChannelConfigSchema,
	type NotificationChannelKind,
	NotificationChannelKindSchema,
	type NotificationDeliveryRecord,
	NotificationDeliveryRecordSchema,
	type NotificationDeliveryStatus,
	NotificationDeliveryStatusSchema,
	type NotificationEventKind,
	NotificationEventKindSchema,
	NotificationWebhookUrlSchema,
	type PublicNotificationChannel,
	PublicNotificationChannelSchema,
	type RunStallPolicy,
	RunStallPolicySchema,
	toPublicNotificationChannel,
	type UpdateNotificationChannelInput,
	UpdateNotificationChannelInputSchema,
	validateNotificationWebhookUrl,
};

// Backwards-compatible aliases pointing to the canonical `@rusuban/protocol` definitions
export const NOTIFICATION_EVENT_TYPES = NOTIFICATION_EVENT_KINDS;
export const NotificationEventTypeSchema = NotificationEventKindSchema;
export type NotificationEventType = NotificationEventKind;
export type NotificationChannelRecord = NotificationChannelConfig;
export const CreateNotificationChannelSchema = CreateNotificationChannelInputSchema;
export const UpdateNotificationChannelSchema = UpdateNotificationChannelInputSchema;

export const NOTIFICATION_DISPATCH_TIMEOUT_MS = 5_000;
export const MAX_NOTIFICATION_DELIVERIES_PER_PROJECT = 50;

export interface NotificationEvent {
	id: string;
	eventType: NotificationEventKind;
	projectId: string;
	title: string;
	summary: string;
	url?: string;
	payload?: Record<string, unknown>;
	timestamp: string;
}

export interface NotificationDispatchResult {
	ok: boolean;
	httpStatus?: number;
	error?: string;
}

function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

function resolveDiscordEmbedColor(eventType: NotificationEventKind): number {
	switch (eventType) {
		case "run.completed":
			return 0x22c55e; // green
		case "run.failed":
		case "run.stalled":
			return 0xef4444; // red
		case "runner.dropped":
		case "decision.required":
		case "rc.gate_changed":
			return 0xf59e0b; // amber
	}
}

function resolveNtfyPriority(eventType: NotificationEventKind): "high" | "default" {
	switch (eventType) {
		case "run.stalled":
		case "run.failed":
		case "decision.required":
			return "high";
		default:
			return "default";
	}
}

function resolveNtfyTags(eventType: NotificationEventKind): string {
	switch (eventType) {
		case "run.completed":
			return "white_check_mark,rusuban";
		case "run.failed":
			return "x,rusuban";
		case "run.stalled":
			return "warning,hourglass,rusuban";
		case "runner.dropped":
			return "electric_plug,warning,rusuban";
		case "rc.gate_changed":
			return "shield,rusuban";
		case "decision.required":
			return "bell,rusuban";
	}
}

function buildDiscordFields(
	event: NotificationEvent,
): Array<{ name: string; value: string; inline: boolean }> {
	const fields: Array<{ name: string; value: string; inline: boolean }> = [
		{ name: "Project", value: event.projectId, inline: true },
		{ name: "Event", value: event.eventType, inline: true },
	];
	const payload = event.payload ?? {};
	const preferredKeys = [
		"runId",
		"featureRef",
		"status",
		"runnerId",
		"tag",
		"verdict",
		"previousVerdict",
		"cardId",
	];
	for (const key of preferredKeys) {
		const val = payload[key];
		if (
			val !== undefined &&
			val !== null &&
			(typeof val === "string" || typeof val === "number" || typeof val === "boolean")
		) {
			const text = String(val).trim();
			if (text) {
				fields.push({ name: key, value: text.slice(0, 256), inline: true });
			}
		}
		if (fields.length >= 8) break;
	}
	return fields;
}

export async function buildNotificationRequestInit(
	channel: Pick<NotificationChannelConfig, "kind" | "secretHeader">,
	event: NotificationEvent,
): Promise<{ headers: Record<string, string>; body: string }> {
	if (channel.kind === "discord") {
		const embed: Record<string, unknown> = {
			title: event.title.slice(0, 256),
			description: event.summary.slice(0, 4096),
			color: resolveDiscordEmbedColor(event.eventType),
			fields: buildDiscordFields(event),
			timestamp: event.timestamp,
			footer: { text: "Rusuban Cloud" },
		};
		if (event.url) {
			embed.url = event.url;
		}
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"User-Agent": "Rusuban-Cloud/1.0",
		};
		if (channel.secretHeader) {
			headers.Authorization = sanitizeHeaderValue(channel.secretHeader);
		}
		return {
			headers,
			body: JSON.stringify({ embeds: [embed] }),
		};
	}

	if (channel.kind === "ntfy") {
		const headers: Record<string, string> = {
			"Content-Type": "text/plain; charset=utf-8",
			Title: sanitizeHeaderValue(event.title).slice(0, 250),
			Priority: resolveNtfyPriority(event.eventType),
			Tags: resolveNtfyTags(event.eventType),
		};
		if (event.url) {
			headers.Click = sanitizeHeaderValue(event.url);
		}
		if (channel.secretHeader) {
			headers.Authorization = sanitizeHeaderValue(channel.secretHeader);
		}
		return {
			headers,
			body: event.summary,
		};
	}

	if (channel.kind === "slack") {
		const sectionLines = [
			`*${event.title}*`,
			event.summary,
			event.url ? `<${event.url}|Open in Rusuban Cloud>` : "",
		].filter(Boolean);
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (channel.secretHeader) {
			headers.Authorization = sanitizeHeaderValue(channel.secretHeader);
		}
		return {
			headers,
			body: JSON.stringify({
				text: `${event.title} — ${event.summary}`,
				blocks: [
					{
						type: "section",
						text: {
							type: "mrkdwn",
							text: sectionLines.join("\n"),
						},
					},
					{
						type: "context",
						elements: [
							{
								type: "mrkdwn",
								text: `Rusuban Cloud · \`${event.projectId}\` · \`${event.eventType}\` · ${event.timestamp}`,
							},
						],
					},
				],
			}),
		};
	}

	// Generic signed JSON webhook
	const body = JSON.stringify({
		id: event.id,
		eventType: event.eventType,
		projectId: event.projectId,
		title: event.title,
		summary: event.summary,
		url: event.url ?? null,
		payload: event.payload ?? {},
		timestamp: event.timestamp,
	});
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-Rusuban-Event": event.eventType,
		"X-Rusuban-Delivery": event.id,
	};
	if (channel.secretHeader) {
		const sigHex = await signHmacSha256Hex(channel.secretHeader, body);
		headers["X-Rusuban-Signature"] = `sha256=${sigHex}`;
	}
	return { headers, body };
}

/**
 * Pure outbound notification dispatcher supporting Discord, ntfy, Slack, and signed Webhooks.
 * Enforces SSRF validation via `@rusuban/protocol` and a strict 5s AbortSignal timeout.
 */
export async function dispatchNotificationToChannel(
	channel: Pick<NotificationChannelConfig, "kind" | "url" | "secretHeader">,
	event: NotificationEvent,
	fetchImpl: typeof fetch = fetch,
): Promise<NotificationDispatchResult> {
	const validated = validateNotificationWebhookUrl(channel.url);
	if (!validated.ok) {
		return { ok: false, error: validated.error };
	}

	try {
		const { headers, body } = await buildNotificationRequestInit(channel, event);
		const response = await fetchImpl(validated.normalizedUrl, {
			method: "POST",
			headers,
			body,
			signal: AbortSignal.timeout(NOTIFICATION_DISPATCH_TIMEOUT_MS),
		});
		const httpStatus = response.status;
		try {
			await response.body?.cancel();
		} catch {
			// Ignore stream cancel errors on synthetic test responses
		}
		if (response.ok) {
			return { ok: true, httpStatus };
		}
		return {
			ok: false,
			httpStatus,
			error: `Remote endpoint returned HTTP ${httpStatus}`,
		};
	} catch (err) {
		const rawMsg = err instanceof Error ? err.message : "Notification dispatch failed";
		// Strip any accidental secret/URL reflection from runtime errors
		const safeMsg = rawMsg.includes(channel.url)
			? rawMsg.replaceAll(channel.url, maskNotificationWebhookUrl(channel.url))
			: rawMsg;
		return {
			ok: false,
			error: safeMsg.slice(0, 300),
		};
	}
}
