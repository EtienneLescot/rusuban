import { z } from "zod";
import { IsoDateTimeSchema } from "./common.js";

export const NOTIFICATION_CHANNEL_KINDS = ["discord", "ntfy", "slack", "webhook"] as const;
export const NotificationChannelKindSchema = z.enum(NOTIFICATION_CHANNEL_KINDS);
export type NotificationChannelKind = z.infer<typeof NotificationChannelKindSchema>;

export const NOTIFICATION_EVENT_KINDS = [
	"run.completed",
	"run.failed",
	"run.stalled",
	"runner.dropped",
	"rc.gate_changed",
	"decision.required",
] as const;
export const NotificationEventKindSchema = z.enum(NOTIFICATION_EVENT_KINDS);
export type NotificationEventKind = z.infer<typeof NotificationEventKindSchema>;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!match) return null;
	const a = Number.parseInt(match[1] ?? "", 10);
	const b = Number.parseInt(match[2] ?? "", 10);
	const c = Number.parseInt(match[3] ?? "", 10);
	const d = Number.parseInt(match[4] ?? "", 10);
	if (a > 255 || b > 255 || c > 255 || d > 255) return null;
	return [a, b, c, d];
}

function getBlockedIpv4Reason(octets: [number, number, number, number]): string | null {
	const [a, b] = octets;
	if (a === 0) return "unspecified IPv4 address (0.0.0.0/8) is not allowed";
	if (a === 127) return "loopback IPv4 address (127.0.0.0/8) is not allowed";
	if (a === 10) return "private IPv4 address (10.0.0.0/8) is not allowed";
	if (a === 100 && b >= 64 && b <= 127) {
		return "carrier-grade NAT IPv4 address (100.64.0.0/10) is not allowed";
	}
	if (a === 169 && b === 254) return "link-local IPv4 address (169.254.0.0/16) is not allowed";
	if (a === 172 && b >= 16 && b <= 31) return "private IPv4 address (172.16.0.0/12) is not allowed";
	if (a === 192 && b === 168) return "private IPv4 address (192.168.0.0/16) is not allowed";
	if (a >= 224) return "multicast or reserved IPv4 address (224.0.0.0/4+) is not allowed";
	return null;
}

function parseIpv6Groups(raw: string): number[] | null {
	const zoneIdx = raw.indexOf("%");
	const cleaned = (zoneIdx === -1 ? raw : raw.slice(0, zoneIdx)).toLowerCase();
	if (!cleaned) return null;

	let normalized = cleaned;
	const lastColon = cleaned.lastIndexOf(":");
	if (lastColon !== -1 && cleaned.slice(lastColon + 1).includes(".")) {
		const ipv4 = parseIpv4Octets(cleaned.slice(lastColon + 1));
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${cleaned.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const parts = normalized.split("::");
	if (parts.length > 2) return null;

	const parseSide = (part: string): number[] | null => {
		if (!part) return [];
		const items = part.split(":");
		const out: number[] = [];
		for (const item of items) {
			if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
			out.push(Number.parseInt(item, 16));
		}
		return out;
	};

	if (parts.length === 1) {
		const groups = parseSide(parts[0] ?? "");
		return groups && groups.length === 8 ? groups : null;
	}

	const left = parseSide(parts[0] ?? "");
	const right = parseSide(parts[1] ?? "");
	if (!left || !right) return null;
	const missing = 8 - (left.length + right.length);
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function getBlockedIpv6Reason(groups: number[]): string | null {
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
	const firstSixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;

	if (firstSixZero && g6 === 0 && g7 === 0) {
		return "unspecified IPv6 address (::) is not allowed";
	}
	if (firstSixZero && g6 === 0 && g7 === 1) {
		return "loopback IPv6 address (::1) is not allowed";
	}
	// IPv4-mapped IPv6 (::ffff:0:0/96)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
		return "IPv4-mapped IPv6 address (::ffff:0:0/96) is not allowed";
	}
	// Deprecated IPv4-compatible IPv6 (::/96)
	if (firstSixZero) {
		return "IPv4-compatible IPv6 address (::/96) is not allowed";
	}
	// Unique local IPv6 (fc00::/7)
	if ((g0 & 0xfe00) === 0xfc00) {
		return "private IPv6 address (fc00::/7) is not allowed";
	}
	// Link-local IPv6 (fe80::/10)
	if ((g0 & 0xffc0) === 0xfe80) {
		return "link-local IPv6 address (fe80::/10) is not allowed";
	}
	// Multicast IPv6 (ff00::/8)
	if ((g0 & 0xff00) === 0xff00) {
		return "multicast IPv6 address (ff00::/8) is not allowed";
	}
	// Well-known NAT64 prefix (64:ff9b::/96) targeting blocked IPv4
	if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		const embedded: [number, number, number, number] = [
			(g6 >> 8) & 0xff,
			g6 & 0xff,
			(g7 >> 8) & 0xff,
			g7 & 0xff,
		];
		const ipv4Reason = getBlockedIpv4Reason(embedded);
		if (ipv4Reason) return `NAT64 ${ipv4Reason}`;
	}
	return null;
}

/**
 * Validates an outbound notification webhook URL against SSRF and insecure-scheme risks:
 * - Requires `https:` only (blocks `http:`, `file:`, `javascript:`, etc.)
 * - Rejects embedded userinfo credentials (`https://user:pass@...`)
 * - Blocks loopback, private (RFC1918), CGNAT (100.64.0.0/10), link-local / cloud metadata,
 *   multicast/reserved, `.local`, `.internal`, single-label intranet hosts, unspecified,
 *   and private / link-local / IPv4-mapped IPv6 hosts
 */
export function validateNotificationWebhookUrl(
	rawUrl: string,
): { ok: true; url: URL; normalizedUrl: string } | { ok: false; error: string } {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		return { ok: false, error: "Notification webhook URL must not be empty." };
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Invalid notification webhook URL." };
	}

	if (parsed.protocol !== "https:") {
		return {
			ok: false,
			error: `Notification webhook URL must use https: (received "${parsed.protocol}").`,
		};
	}

	if (parsed.username || parsed.password) {
		return {
			ok: false,
			error: "Notification webhook URL must not contain embedded credentials.",
		};
	}

	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost) {
		return { ok: false, error: "Notification webhook URL must include a hostname." };
	}

	const host = rawHost.endsWith(".") ? rawHost.replace(/\.+$/, "") : rawHost;
	if (!host) {
		return { ok: false, error: "Notification webhook URL must include a valid hostname." };
	}

	if (host === "localhost" || host.endsWith(".localhost")) {
		return { ok: false, error: `Blocked loopback hostname "${host}".` };
	}
	if (host === "local" || host.endsWith(".local")) {
		return { ok: false, error: `Blocked local network hostname "${host}".` };
	}
	if (host === "internal" || host.endsWith(".internal")) {
		return { ok: false, error: `Blocked internal hostname "${host}".` };
	}

	if (host.startsWith("[") && host.endsWith("]")) {
		const groups = parseIpv6Groups(host.slice(1, -1));
		if (!groups) {
			return { ok: false, error: `Invalid IPv6 host "${host}".` };
		}
		const blockedReason = getBlockedIpv6Reason(groups);
		if (blockedReason) {
			return { ok: false, error: `Blocked host "${host}": ${blockedReason}.` };
		}
		return { ok: true, url: parsed, normalizedUrl: parsed.toString() };
	}

	const ipv4 = parseIpv4Octets(host);
	if (ipv4) {
		const blockedReason = getBlockedIpv4Reason(ipv4);
		if (blockedReason) {
			return { ok: false, error: `Blocked host "${host}": ${blockedReason}.` };
		}
		return { ok: true, url: parsed, normalizedUrl: parsed.toString() };
	}

	if (host.includes(":")) {
		return { ok: false, error: `Invalid host "${host}".` };
	}

	// Reject single-label intranet hostnames (e.g. "metadata", "redis")
	if (!host.includes(".")) {
		return {
			ok: false,
			error: `Notification webhook URL must use a public fully-qualified domain ("${host}").`,
		};
	}

	return { ok: true, url: parsed, normalizedUrl: parsed.toString() };
}

/**
 * Masks a notification webhook URL for safe display in Rusuban Cloud read APIs and UIs.
 * Preserves scheme + host + non-secret path prefix while redacting tokens, secret topics,
 * query strings, fragments, and embedded credentials.
 *
 * Examples:
 * - `https://discord.com/api/webhooks/123456/secret-token` -> `https://discord.com/api/webhooks/123456/***`
 * - `https://hooks.slack.com/services/T000/B000/secret` -> `https://hooks.slack.com/services/***`
 * - `https://hooks.example.com/webhooks/tok_secret?key=1` -> `https://hooks.example.com/webhooks/***`
 * - `https://ntfy.sh/my-secret-topic` -> `https://ntfy.sh/***`
 */
export function maskNotificationWebhookUrl(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		return "***";
	}

	const origin = `${parsed.protocol}//${parsed.host}`;
	const segments = parsed.pathname.split("/").filter(Boolean);

	if (segments.length === 0) {
		return parsed.search || parsed.hash ? `${origin}/***` : `${origin}/`;
	}

	// Discord webhook shape: /api/webhooks/<id>/<token>
	if (segments.length >= 4 && segments[0] === "api" && segments[1] === "webhooks") {
		return `${origin}/api/webhooks/${segments[2]}/***`;
	}
	// Versioned Discord webhook shape: /api/v10/webhooks/<id>/<token>
	if (
		segments.length >= 5 &&
		segments[0] === "api" &&
		/^v\d+$/.test(segments[1] ?? "") &&
		segments[2] === "webhooks"
	) {
		return `${origin}/api/${segments[1]}/webhooks/${segments[3]}/***`;
	}

	if (segments.length >= 2) {
		return `${origin}/${segments[0]}/***`;
	}

	// Single-segment URLs: if secret is in query/hash keep path segment and mask query;
	// otherwise mask the single path segment (e.g. ntfy secret topic).
	if (parsed.search || parsed.hash) {
		return `${origin}/${segments[0]}?***`;
	}
	return `${origin}/***`;
}

export const NotificationWebhookUrlSchema = z
	.string()
	.trim()
	.min(1, "Notification webhook URL is required")
	.max(2048, "Notification webhook URL must not exceed 2048 characters")
	.superRefine((rawUrl, ctx) => {
		const check = validateNotificationWebhookUrl(rawUrl);
		if (!check.ok) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: check.error,
			});
		}
	});

export const NotificationChannelConfigSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	name: z.string().trim().min(1).max(120),
	kind: NotificationChannelKindSchema,
	url: NotificationWebhookUrlSchema,
	events: z.array(NotificationEventKindSchema).default([...NOTIFICATION_EVENT_KINDS]),
	enabled: z.boolean().default(true),
	secretHeader: z.string().min(1).max(1024).optional(),
	createdAt: IsoDateTimeSchema,
	updatedAt: IsoDateTimeSchema,
});
export type NotificationChannelConfig = z.infer<typeof NotificationChannelConfigSchema>;

export const PublicNotificationChannelSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	name: z.string().min(1),
	kind: NotificationChannelKindSchema,
	maskedUrl: z.string().min(1),
	events: z.array(NotificationEventKindSchema),
	enabled: z.boolean(),
	hasSecret: z.boolean(),
	createdAt: IsoDateTimeSchema,
	updatedAt: IsoDateTimeSchema,
});
export type PublicNotificationChannel = z.infer<typeof PublicNotificationChannelSchema>;

export function toPublicNotificationChannel(
	channel: NotificationChannelConfig,
): PublicNotificationChannel {
	return {
		id: channel.id,
		projectId: channel.projectId,
		name: channel.name,
		kind: channel.kind,
		maskedUrl: maskNotificationWebhookUrl(channel.url),
		events: [...channel.events],
		enabled: channel.enabled,
		hasSecret: Boolean(channel.secretHeader && channel.secretHeader.trim().length > 0),
		createdAt: channel.createdAt,
		updatedAt: channel.updatedAt,
	};
}

export const CreateNotificationChannelInputSchema = z.object({
	projectId: z.string().min(1).optional(),
	name: z.string().trim().min(1).max(120),
	kind: NotificationChannelKindSchema,
	url: NotificationWebhookUrlSchema,
	events: z
		.array(NotificationEventKindSchema)
		.min(1)
		.default([...NOTIFICATION_EVENT_KINDS]),
	enabled: z.boolean().default(true),
	secretHeader: z.string().trim().min(1).max(1024).optional(),
});
export type CreateNotificationChannelInput = z.infer<typeof CreateNotificationChannelInputSchema>;

export const UpdateNotificationChannelInputSchema = z.object({
	name: z.string().trim().min(1).max(120).optional(),
	kind: NotificationChannelKindSchema.optional(),
	url: NotificationWebhookUrlSchema.optional(),
	events: z.array(NotificationEventKindSchema).min(1).optional(),
	enabled: z.boolean().optional(),
	secretHeader: z.string().trim().max(1024).nullable().optional(),
});
export type UpdateNotificationChannelInput = z.infer<typeof UpdateNotificationChannelInputSchema>;

export const NotificationDeliveryStatusSchema = z.enum(["sent", "failed"]);
export type NotificationDeliveryStatus = z.infer<typeof NotificationDeliveryStatusSchema>;

export const NotificationDeliveryRecordSchema = z.object({
	id: z.string().min(1),
	projectId: z.string().min(1),
	channelId: z.string().min(1),
	channelName: z.string().min(1),
	kind: NotificationChannelKindSchema,
	eventType: NotificationEventKindSchema,
	title: z.string().min(1),
	status: NotificationDeliveryStatusSchema,
	httpStatus: z.number().int().min(100).max(599).optional(),
	error: z.string().optional(),
	createdAt: IsoDateTimeSchema,
});
export type NotificationDeliveryRecord = z.infer<typeof NotificationDeliveryRecordSchema>;

export const RunStallPolicySchema = z.object({
	stallTimeoutSec: z.number().int().min(30).max(3600).default(300),
	autoCancelOnStall: z.boolean().default(true),
	maxAutoRetries: z.number().int().min(0).max(3).default(1),
});
export type RunStallPolicy = z.infer<typeof RunStallPolicySchema>;

export const DEFAULT_RUN_STALL_POLICY: RunStallPolicy = RunStallPolicySchema.parse({});
