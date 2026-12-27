import { describe, expect, it } from "vitest";
import {
	CreateNotificationChannelInputSchema,
	DEFAULT_RUN_STALL_POLICY,
	maskNotificationWebhookUrl,
	NOTIFICATION_CHANNEL_KINDS,
	NOTIFICATION_EVENT_KINDS,
	NotificationChannelConfigSchema,
	NotificationChannelKindSchema,
	NotificationDeliveryRecordSchema,
	NotificationEventKindSchema,
	PublicNotificationChannelSchema,
	RunStallPolicySchema,
	toPublicNotificationChannel,
	UpdateNotificationChannelInputSchema,
	validateNotificationWebhookUrl,
} from "./index.js";

const NOW = "2026-12-27T10:00:00Z";

describe("Notifications Protocol & SSRF URL Validation", () => {
	it("exposes expected channel kinds and event kinds", () => {
		expect(NOTIFICATION_CHANNEL_KINDS).toEqual(["discord", "ntfy", "slack", "webhook"]);
		expect(NOTIFICATION_EVENT_KINDS).toEqual([
			"run.completed",
			"run.failed",
			"run.stalled",
			"runner.dropped",
			"rc.gate_changed",
			"decision.required",
		]);
		expect(NotificationChannelKindSchema.parse("discord")).toBe("discord");
		expect(NotificationEventKindSchema.parse("run.stalled")).toBe("run.stalled");
	});

	it("accepts public HTTPS webhook URLs and rejects insecure schemes", () => {
		for (const valid of [
			"https://discord.com/api/webhooks/123456789/secret-token",
			"https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXX",
			"https://ntfy.sh/rusuban-cloud-alerts",
			"https://notify.example.com:8443/webhooks/rusuban",
			"https://93.184.216.34/webhook",
			"https://172.15.0.1/webhook",
			"https://172.32.0.1/webhook",
			"https://192.169.1.1/webhook",
			"https://[2606:4700:4700::1111]/webhook",
		]) {
			const res = validateNotificationWebhookUrl(valid);
			expect(res.ok, `Expected ${valid} to be allowed`).toBe(true);
		}

		for (const invalid of [
			"",
			"   ",
			"not-a-url",
			"http://discord.com/api/webhooks/123/secret",
			"http://hooks.slack.com/services/T/B/X",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"data:text/plain;base64,SGVsbG8=",
			"ftp://example.com/hook",
			"wss://example.com/hook",
		]) {
			const res = validateNotificationWebhookUrl(invalid);
			expect(res.ok, `Expected ${invalid} to be rejected`).toBe(false);
		}
	});

	it("blocks loopback, private, link-local, .local, unspecified, and IPv4-mapped IPv6 hosts", () => {
		const blockedUrls = [
			"https://localhost/hook",
			"https://localhost:8443/hook",
			"https://LOCALHOST./hook",
			"https://api.localhost/hook",
			"https://mac-studio.local/hook",
			"https://printer.local./hook",
			"https://local/hook",
			"https://internal/hook",
			"https://metadata.google.internal/hook",
			"https://redis/hook",
			"https://metadata/hook",
			"https://user:pass@example.com/hook",
			"https://token@example.com/hook",
			"https://0.0.0.0/hook",
			"https://0.1.2.3/hook",
			"https://127.0.0.1/hook",
			"https://127.1/hook",
			"https://127.255.255.254/hook",
			"https://2130706433/hook", // decimal 127.0.0.1
			"https://0x7f000001/hook", // hex 127.0.0.1
			"https://10.0.0.1/hook",
			"https://10.255.255.255/hook",
			"https://100.64.0.1/hook", // CGNAT 100.64.0.0/10
			"https://100.127.255.254/hook",
			"https://169.254.169.254/latest/meta-data/",
			"https://169.254.0.1/hook",
			"https://172.16.0.1/hook",
			"https://172.24.10.20/hook",
			"https://172.31.255.255/hook",
			"https://192.168.0.1/hook",
			"https://192.168.255.254/hook",
			"https://224.0.0.1/hook", // multicast
			"https://240.0.0.1/hook", // reserved
			"https://255.255.255.255/hook", // broadcast
			"https://[::]/hook",
			"https://[::1]/hook",
			"https://[0:0:0:0:0:0:0:1]/hook",
			"https://[fc00::1]/hook",
			"https://[fd12:3456:789a::1]/hook",
			"https://[fe80::1]/hook",
			"https://[febf::1234]/hook",
			"https://[ff02::1]/hook",
			"https://[::ffff:127.0.0.1]/hook",
			"https://[::ffff:10.0.0.1]/hook",
			"https://[::ffff:169.254.169.254]/hook",
			"https://[::ffff:172.16.0.1]/hook",
			"https://[::ffff:192.168.1.1]/hook",
			"https://[::ffff:7f00:1]/hook",
			"https://[0:0:0:0:0:ffff:127.0.0.1]/hook",
			"https://[::ffff:8.8.8.8]/hook",
			"https://[64:ff9b::127.0.0.1]/hook",
			"https://[64:ff9b::100.64.0.1]/hook",
			"https://[::127.0.0.1]/hook",
		];

		for (const url of blockedUrls) {
			const res = validateNotificationWebhookUrl(url);
			expect(res.ok, `Expected SSRF target ${url} to be blocked`).toBe(false);
		}
	});

	it("masks webhook URLs while redacting tokens, secret topics, query params, and userinfo", () => {
		expect(
			maskNotificationWebhookUrl("https://discord.com/api/webhooks/123456/SuperSecretTokenXYZ"),
		).toBe("https://discord.com/api/webhooks/123456/***");

		expect(
			maskNotificationWebhookUrl("https://discord.com/api/v10/webhooks/123456/SuperSecretTokenXYZ"),
		).toBe("https://discord.com/api/v10/webhooks/123456/***");

		expect(
			maskNotificationWebhookUrl(
				"https://hooks.slack.com/services/T00000000/B00000000/SecretToken123",
			),
		).toBe("https://hooks.slack.com/services/***");

		expect(
			maskNotificationWebhookUrl("https://hooks.example.com/webhooks/secret-tok?apiKey=999#frag"),
		).toBe("https://hooks.example.com/webhooks/***");

		expect(
			maskNotificationWebhookUrl("https://user:superpass@hooks.example.com/webhooks/secret-tok"),
		).toBe("https://hooks.example.com/webhooks/***");

		expect(maskNotificationWebhookUrl("https://ntfy.sh/my-secret-topic-9a8b7c")).toBe(
			"https://ntfy.sh/***",
		);

		expect(maskNotificationWebhookUrl("https://hooks.example.com/notify?token=secret")).toBe(
			"https://hooks.example.com/notify?***",
		);

		expect(maskNotificationWebhookUrl("not a url")).toBe("***");
	});

	it("validates channel configs, public masking projection, create/update inputs, and delivery records", () => {
		const created = CreateNotificationChannelInputSchema.parse({
			name: "  Discord Ops  ",
			kind: "discord",
			url: "https://discord.com/api/webhooks/123456/secret-token",
			events: ["run.failed", "run.stalled", "decision.required"],
			secretHeader: "Bearer top-secret",
		});
		expect(created.name).toBe("Discord Ops");
		expect(created.enabled).toBe(true);

		expect(
			CreateNotificationChannelInputSchema.safeParse({
				name: "Local SSRF",
				kind: "webhook",
				url: "https://127.0.0.1/hook",
				events: ["run.failed"],
			}).success,
		).toBe(false);

		expect(
			CreateNotificationChannelInputSchema.safeParse({
				name: "No events",
				kind: "ntfy",
				url: "https://ntfy.sh/alerts",
				events: [],
			}).success,
		).toBe(false);

		const config = NotificationChannelConfigSchema.parse({
			id: "ch-1",
			projectId: "proj-1",
			name: created.name,
			kind: created.kind,
			url: created.url,
			events: created.events,
			enabled: created.enabled,
			secretHeader: created.secretHeader,
			createdAt: NOW,
			updatedAt: NOW,
		});

		const pub = toPublicNotificationChannel(config);
		expect(PublicNotificationChannelSchema.parse(pub)).toEqual({
			id: "ch-1",
			projectId: "proj-1",
			name: "Discord Ops",
			kind: "discord",
			maskedUrl: "https://discord.com/api/webhooks/123456/***",
			events: ["run.failed", "run.stalled", "decision.required"],
			enabled: true,
			hasSecret: true,
			createdAt: NOW,
			updatedAt: NOW,
		});
		expect("url" in pub).toBe(false);
		expect("secretHeader" in pub).toBe(false);

		const updateClearSecret = UpdateNotificationChannelInputSchema.parse({
			enabled: false,
			secretHeader: null,
		});
		expect(updateClearSecret.enabled).toBe(false);
		expect(updateClearSecret.secretHeader).toBeNull();

		expect(
			UpdateNotificationChannelInputSchema.safeParse({
				url: "http://example.com/insecure",
			}).success,
		).toBe(false);

		const sentRecord = NotificationDeliveryRecordSchema.parse({
			id: "del-1",
			projectId: "proj-1",
			channelId: "ch-1",
			channelName: "Discord Ops",
			kind: "discord",
			eventType: "run.stalled",
			title: "Run run-42 stalled on Rusuban Cloud",
			status: "sent",
			httpStatus: 204,
			createdAt: NOW,
		});
		expect(sentRecord.status).toBe("sent");
		expect(sentRecord.httpStatus).toBe(204);

		const failedRecord = NotificationDeliveryRecordSchema.parse({
			id: "del-2",
			projectId: "proj-1",
			channelId: "ch-1",
			channelName: "Discord Ops",
			kind: "discord",
			eventType: "runner.dropped",
			title: "Runner mac-qa-1 disconnected",
			status: "failed",
			httpStatus: 500,
			error: "Upstream webhook returned HTTP 500",
			createdAt: NOW,
		});
		expect(failedRecord.status).toBe("failed");
	});

	it("enforces RunStallPolicySchema defaults and bounds", () => {
		expect(DEFAULT_RUN_STALL_POLICY).toEqual({
			stallTimeoutSec: 300,
			autoCancelOnStall: true,
			maxAutoRetries: 1,
		});

		expect(
			RunStallPolicySchema.parse({
				stallTimeoutSec: 30,
				autoCancelOnStall: false,
				maxAutoRetries: 0,
			}),
		).toEqual({
			stallTimeoutSec: 30,
			autoCancelOnStall: false,
			maxAutoRetries: 0,
		});

		expect(RunStallPolicySchema.parse({ stallTimeoutSec: 3600, maxAutoRetries: 3 })).toEqual({
			stallTimeoutSec: 3600,
			autoCancelOnStall: true,
			maxAutoRetries: 3,
		});

		expect(RunStallPolicySchema.safeParse({ stallTimeoutSec: 29 }).success).toBe(false);
		expect(RunStallPolicySchema.safeParse({ stallTimeoutSec: 3601 }).success).toBe(false);
		expect(RunStallPolicySchema.safeParse({ stallTimeoutSec: 60.5 }).success).toBe(false);
		expect(RunStallPolicySchema.safeParse({ maxAutoRetries: -1 }).success).toBe(false);
		expect(RunStallPolicySchema.safeParse({ maxAutoRetries: 4 }).success).toBe(false);
	});
});
