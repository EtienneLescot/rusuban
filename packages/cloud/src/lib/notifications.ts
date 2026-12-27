import { z } from "zod";
import { signHmacSha256Hex } from "./crypto.js";

export const NOTIFICATION_CHANNEL_KINDS = ["discord", "ntfy", "slack", "webhook"] as const;
export const NotificationChannelKindSchema = z.enum(NOTIFICATION_CHANNEL_KINDS);
export type NotificationChannelKind = z.infer<typeof NotificationChannelKindSchema>;

export const NOTIFICATION_EVENT_TYPES = [
	"run.completed",
	"run.failed",
	"run.stalled",
	"runner.dropped",
	"rc.gate_changed",
	"decision.required",
] as const;
export const NotificationEventTypeSchema = z.enum(NOTIFICATION_EVENT_TYPES);
export type NotificationEventType = z.infer<typeof NotificationEventTypeSchema>;

export const NOTIFICATION_DISPATCH_TIMEOUT_MS = 5_000;
export const MAX_NOTIFICATION_DELIVERIES_PER_PROJECT = 50;

export interface NotificationChannelRecord {
	id: string;
	projectId: string;
	name: string;
	kind: NotificationChannelKind;
	url: string;
	secretHeader?: string;
	events: NotificationEventType[];
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface PublicNotificationChannel {
	id: string;
	projectId: string;
	name: string;
	kind: NotificationChannelKind;
	maskedUrl: string;
	hasSecretHeader: boolean;
	events: NotificationEventType[];
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface NotificationDeliveryRecord {
	id: string;
	projectId: string;
	channelId: string;
	channelName: string;
	channelKind: NotificationChannelKind;
	eventType: NotificationEventType;
	title: string;
	status: "sent" | "failed";
	httpStatus?: number;
	error?: string;
	deliveredAt: string;
}

export interface NotificationEvent {
	id: string;
	eventType: NotificationEventType;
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

export const CreateNotificationChannelSchema = z.object({
	name: z.string().trim().min(1).max(120),
	kind: NotificationChannelKindSchema,
	url: z.string().trim().min(1).max(2048),
	secretHeader: z.string().trim().min(1).max(1024).optional(),
	events: z.array(NotificationEventTypeSchema).min(1),
	enabled: z.boolean().default(true),
});
export type CreateNotificationChannelInput = z.infer<typeof CreateNotificationChannelSchema>;

export const UpdateNotificationChannelSchema = z.object({
	name: z.string().trim().min(1).max(120).optional(),
	kind: NotificationChannelKindSchema.optional(),
	url: z.string().trim().min(1).max(2048).optional(),
	secretHeader: z.string().trim().max(1024).nullable().optional(),
	events: z.array(NotificationEventTypeSchema).min(1).optional(),
	enabled: z.boolean().optional(),
});
export type UpdateNotificationChannelInput = z.infer<typeof UpdateNotificationChannelSchema>;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^\d+$/.test(part)) return null;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		nums.push(n);
	}
	return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
	const [a, b] = octets;
	// 0.0.0.0/8 (unspecified / "this" network)
	if (a === 0) return true;
	// 127.0.0.0/8 (loopback)
	if (a === 127) return true;
	// 10.0.0.0/8 (RFC1918)
	if (a === 10) return true;
	// 169.254.0.0/16 (link-local & cloud metadata)
	if (a === 169 && b === 254) return true;
	// 172.16.0.0/12 (RFC1918: 172.16.0.0 - 172.31.255.255)
	if (a === 172 && b >= 16 && b <= 31) return true;
	// 192.168.0.0/16 (RFC1918)
	if (a === 192 && b === 168) return true;
	// 100.64.0.0/10 (CGNAT)
	if (a === 100 && b >= 64 && b <= 127) return true;
	// 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
	if (a >= 224) return true;
	return false;
}

function parseIpv6Groups(rawHost: string): number[] | null {
	const host = rawHost.toLowerCase();
	if (!host.includes(":")) return null;
	const zoneStripped = host.split("%")[0] ?? host;

	// Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
	let normalized = zoneStripped;
	const lastColon = normalized.lastIndexOf(":");
	const tail = normalized.slice(lastColon + 1);
	if (tail.includes(".")) {
		const ipv4 = parseIpv4Octets(tail);
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
	}

	const halves = normalized.split("::");
	if (halves.length > 2) return null;

	const parseHalf = (segment: string): number[] | null => {
		if (!segment) return [];
		const tokens = segment.split(":");
		const groups: number[] = [];
		for (const token of tokens) {
			if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
			groups.push(Number.parseInt(token, 16));
		}
		return groups;
	};

	if (halves.length === 1) {
		const groups = parseHalf(halves[0] ?? "");
		return groups && groups.length === 8 ? groups : null;
	}

	const left = parseHalf(halves[0] ?? "");
	const right = parseHalf(halves[1] ?? "");
	if (!left || !right) return null;
	const missing = 8 - (left.length + right.length);
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(groups: number[]): boolean {
	if (groups.length !== 8) return true;
	const g0 = groups[0] ?? 0;
	const g5 = groups[5] ?? 0;
	const g6 = groups[6] ?? 0;
	const g7 = groups[7] ?? 0;

	// :: (unspecified) and ::1 (loopback)
	const firstSevenZero = groups.slice(0, 7).every((g) => g === 0);
	if (firstSevenZero && (g7 === 0 || g7 === 1)) return true;

	// IPv4-mapped IPv6 ::ffff:a.b.c.d (::ffff:0:0/96)
	const firstFiveZero = groups.slice(0, 5).every((g) => g === 0);
	if (firstFiveZero && g5 === 0xffff) {
		const mapped: [number, number, number, number] = [
			(g6 >> 8) & 0xff,
			g6 & 0xff,
			(g7 >> 8) & 0xff,
			g7 & 0xff,
		];
		if (isBlockedIpv4(mapped)) return true;
	}

	// fc00::/7 (unique local addresses: fc00:: - fdff::)
	if ((g0 & 0xfe00) === 0xfc00) return true;

	// fe80::/10 (link-local: fe80:: - febf::)
	if ((g0 & 0xffc0) === 0xfe80) return true;

	// ff00::/8 (multicast)
	if ((g0 & 0xff00) === 0xff00) return true;

	return false;
}

/**
 * Strict SSRF-safe validator for outbound notification webhook URLs.
 * Only permits public HTTPS targets; rejects plain HTTP, embedded credentials,
 * loopback, localhost, `.local`, RFC1918 private networks, link-local / cloud metadata,
 * unspecified addresses, and private/link-local IPv6 ranges.
 */
export function validateNotificationWebhookUrl(
	rawUrl: string,
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return { ok: false, error: "Notification webhook URL is required" };
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Invalid notification webhook URL" };
	}

	if (parsed.protocol !== "https:") {
		return { ok: false, error: "Notification webhook URL must use https://" };
	}

	if (parsed.username || parsed.password) {
		return { ok: false, error: "Notification webhook URL must not contain embedded credentials" };
	}

	const rawHostname = parsed.hostname.toLowerCase();
	if (!rawHostname) {
		return { ok: false, error: "Notification webhook URL must include a hostname" };
	}

	// IPv6 literal (WHATWG URL wraps IPv6 hostnames in brackets)
	if (rawHostname.startsWith("[") && rawHostname.endsWith("]")) {
		const inner = rawHostname.slice(1, -1);
		const groups = parseIpv6Groups(inner);
		if (!groups || isBlockedIpv6(groups)) {
			return {
				ok: false,
				error: `Notification webhook URL targets a blocked IPv6 address (${rawHostname})`,
			};
		}
		return { ok: true, normalizedUrl: parsed.toString() };
	}

	const host = rawHostname.replace(/\.+$/, "");
	if (!host) {
		return { ok: false, error: "Notification webhook URL must include a valid hostname" };
	}

	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return {
			ok: false,
			error: `Notification webhook URL targets a blocked local hostname (${host})`,
		};
	}

	const ipv4 = parseIpv4Octets(host);
	if (ipv4) {
		if (isBlockedIpv4(ipv4)) {
			return {
				ok: false,
				error: `Notification webhook URL targets a blocked IPv4 address (${host})`,
			};
		}
		return { ok: true, normalizedUrl: parsed.toString() };
	}

	// Block bare IPv6 without brackets just in case
	if (host.includes(":")) {
		return { ok: false, error: `Notification webhook URL targets an invalid host (${host})` };
	}

	// Reject single-label intranet hosts (e.g. "metadata", "redis")
	if (!host.includes(".")) {
		return {
			ok: false,
			error: `Notification webhook URL must use a public fully-qualified domain (${host})`,
		};
	}

	return { ok: true, normalizedUrl: parsed.toString() };
}

/**
 * Masks webhook secret path tokens and strips query/hash components so read APIs and MCP
 * responses never leak raw webhook URLs or embedded secret tokens.
 */
export function maskNotificationWebhookUrl(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return "https://****";
	}
	const segments = parsed.pathname.split("/").filter(Boolean);
	if (segments.length === 0) {
		return `${parsed.origin}/`;
	}

	// Discord: /api/webhooks/<id>/<token> -> /api/webhooks/****
	if (
		segments.length >= 3 &&
		segments[0]?.toLowerCase() === "api" &&
		segments[1]?.toLowerCase() === "webhooks"
	) {
		return `${parsed.origin}/api/webhooks/****`;
	}

	// Slack: /services/T.../B.../SECRET -> /services/****
	if (segments.length >= 2 && segments[0]?.toLowerCase() === "services") {
		return `${parsed.origin}/services/****`;
	}

	// Single-segment paths (e.g. ntfy topics like https://ntfy.sh/<secret-topic>)
	if (segments.length === 1) {
		return `${parsed.origin}/****`;
	}

	// Generic webhook: keep a short non-secret prefix segment if plausible, redact everything after
	const first = segments[0] ?? "";
	if (first.length > 16 || /[^a-zA-Z0-9_-]/.test(first)) {
		return `${parsed.origin}/****`;
	}
	return `${parsed.origin}/${first}/****`;
}

export function toPublicNotificationChannel(
	channel: NotificationChannelRecord,
): PublicNotificationChannel {
	return {
		id: channel.id,
		projectId: channel.projectId,
		name: channel.name,
		kind: channel.kind,
		maskedUrl: maskNotificationWebhookUrl(channel.url),
		hasSecretHeader: Boolean(channel.secretHeader),
		events: channel.events,
		enabled: channel.enabled,
		createdAt: channel.createdAt,
		updatedAt: channel.updatedAt,
	};
}

function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

function resolveDiscordEmbedColor(eventType: NotificationEventType): number {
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

function resolveNtfyPriority(eventType: NotificationEventType): "high" | "default" {
	switch (eventType) {
		case "run.stalled":
		case "run.failed":
		case "decision.required":
			return "high";
		default:
			return "default";
	}
}

function resolveNtfyTags(eventType: NotificationEventType): string {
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
	channel: Pick<NotificationChannelRecord, "kind" | "secretHeader">,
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
 * Enforces SSRF validation and a strict 5s AbortSignal timeout.
 */
export async function dispatchNotificationToChannel(
	channel: Pick<NotificationChannelRecord, "kind" | "url" | "secretHeader">,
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
