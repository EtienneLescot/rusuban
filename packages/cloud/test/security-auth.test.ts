import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApiApp } from "../src/api/app.js";
import { createCloudWorker } from "../src/index.js";
import {
	base64UrlEncode,
	signHmacSha256Hex,
	timingSafeEqualStrings,
	verifyGitHubWebhookSignature,
} from "../src/lib/crypto.js";
import { verifyCfAccessJwt } from "../src/middleware/auth.js";
import type { CloudEnv } from "../src/types/env.js";

const cloudEnv = env as unknown as CloudEnv;

async function createTestRsaJwt(claims: Record<string, unknown>, kid = "kid-1") {
	const keyPair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const publicJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & {
		kid?: string;
		alg?: string;
	};
	publicJwk.kid = kid;
	publicJwk.alg = "RS256";

	const headerB64 = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
	const payloadB64 = base64UrlEncode(JSON.stringify(claims));
	const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
	const sig = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keyPair.privateKey, data);
	const jwt = `${headerB64}.${payloadB64}.${base64UrlEncode(new Uint8Array(sig))}`;
	return { jwt, jwks: { keys: [publicJwk] } };
}

describe("Security, Web Crypto, and Auth Middleware", () => {
	it("timingSafeEqualStrings compares strings in constant time without length short-circuit", async () => {
		expect(await timingSafeEqualStrings("secret-token-123", "secret-token-123")).toBe(true);
		expect(await timingSafeEqualStrings("secret-token-123", "secret-token-124")).toBe(false);
		expect(await timingSafeEqualStrings("short", "much-longer-token")).toBe(false);
	});

	it("verifies GitHub HMAC-SHA256 webhook signatures and rejects tampered payloads", async () => {
		const secret = cloudEnv.GITHUB_WEBHOOK_SECRET ?? "";
		const bodyText = JSON.stringify({
			action: "completed",
			repository: { name: "demo-app" },
		});
		const bodyBytes = new TextEncoder().encode(bodyText);
		const mac = await signHmacSha256Hex(secret, bodyBytes);

		expect(await verifyGitHubWebhookSignature(secret, bodyBytes, `sha256=${mac}`)).toBe(true);
		expect(await verifyGitHubWebhookSignature(secret, bodyBytes, "sha256=deadbeef")).toBe(false);
		expect(await verifyGitHubWebhookSignature(secret, bodyBytes, null)).toBe(false);

		const app = createApiApp();
		const badRes = await app.fetch(
			new Request("https://cloud.example.test/api/v1/webhooks/github", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "workflow_run",
					"X-Hub-Signature-256": `sha256=${"0".repeat(64)}`,
				},
				body: bodyText,
			}),
			cloudEnv,
		);
		expect(badRes.status).toBe(401);

		const okRes = await app.fetch(
			new Request("https://cloud.example.test/api/v1/webhooks/github", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-GitHub-Event": "workflow_run",
					"X-GitHub-Delivery": "deliv-1",
					"X-Hub-Signature-256": `sha256=${mac}`,
				},
				body: bodyText,
			}),
			cloudEnv,
		);
		expect(okRes.status).toBe(200);
		expect(await okRes.json()).toMatchObject({ ok: true, event: "workflow_run" });
	});

	it("verifies Cloudflare Access RS256 JWTs and rejects expired or wrong-audience tokens", async () => {
		const now = Math.floor(Date.now() / 1000);
		const { jwt, jwks } = await createTestRsaJwt({
			aud: [cloudEnv.CF_ACCESS_AUD],
			iss: `https://${cloudEnv.CF_ACCESS_TEAM_DOMAIN}`,
			email: "owner@example.test",
			sub: "user-owner",
			exp: now + 300,
			nbf: now - 10,
		});

		const verified = await verifyCfAccessJwt(jwt, cloudEnv, async () => jwks, now);
		expect(verified).toMatchObject({
			actor: "owner@example.test",
			authType: "cf-access-jwt",
			role: "owner",
		});

		// Expired JWT rejected
		expect(await verifyCfAccessJwt(jwt, cloudEnv, async () => jwks, now + 600)).toBeNull();

		// Missing iss claim rejected
		const { jwt: noIssJwt, jwks: noIssJwks } = await createTestRsaJwt({
			aud: [cloudEnv.CF_ACCESS_AUD],
			email: "owner@example.test",
			exp: now + 300,
		});
		expect(await verifyCfAccessJwt(noIssJwt, cloudEnv, async () => noIssJwks, now)).toBeNull();

		// Wrong audience rejected
		const { jwt: wrongAudJwt, jwks: wrongAudJwks } = await createTestRsaJwt({
			aud: ["other-aud"],
			iss: `https://${cloudEnv.CF_ACCESS_TEAM_DOMAIN}`,
			email: "owner@example.test",
			exp: now + 300,
		});
		expect(
			await verifyCfAccessJwt(wrongAudJwt, cloudEnv, async () => wrongAudJwks, now),
		).toBeNull();
	});

	it("blocks unauthenticated calls to human-only routes and accepts valid Access JWT / Service Token", async () => {
		const now = Math.floor(Date.now() / 1000);
		const { jwt, jwks } = await createTestRsaJwt({
			aud: [cloudEnv.CF_ACCESS_AUD],
			iss: `https://${cloudEnv.CF_ACCESS_TEAM_DOMAIN}`,
			email: "owner@example.test",
			exp: now + 300,
		});

		const app = createApiApp({ jwksFetcher: async () => jwks });

		// Unauthenticated POST /api/v1/cards/:id/answer -> 401
		const unauth = await app.fetch(
			new Request("https://cloud.example.test/api/v1/cards/card_1/answer", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ decision: "approve" }),
			}),
			cloudEnv,
		);
		expect(unauth.status).toBe(401);

		// Service Token accepted on enroll-tokens
		const svcRes = await app.fetch(
			new Request("https://cloud.example.test/api/v1/fleet/enroll-tokens", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"CF-Access-Client-Id": cloudEnv.CF_ACCESS_CLIENT_ID ?? "",
					"CF-Access-Client-Secret": cloudEnv.CF_ACCESS_CLIENT_SECRET ?? "",
				},
				body: JSON.stringify({ os: "macos", trust: "dedicated-qa", name: "mac-mini-1" }),
			}),
			cloudEnv,
		);
		expect(svcRes.status).toBe(201);
		const enrollJson = (await svcRes.json()) as { token: string; command: string };
		expect(enrollJson.token).toMatch(/^rsb_enr_macos_/);
		expect(enrollJson.command).toContain(enrollJson.token);

		// Access JWT accepted on dashboard overview AND on CI routes (Cloudflare Access strips
		// CF-Access-Client-Secret at the edge and forwards Cf-Access-Jwt-Assertion to the origin)
		const jwtRes = await app.fetch(
			new Request("https://cloud.example.test/api/v1/dashboard/overview?project=demo-app", {
				headers: { "Cf-Access-Jwt-Assertion": jwt },
			}),
			cloudEnv,
		);
		expect(jwtRes.status).toBe(200);

		const ciJwtRes = await app.fetch(
			new Request("https://cloud.example.test/api/v1/projects/demo-app/evidence/upload-urls", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Cf-Access-Jwt-Assertion": jwt,
				},
				body: JSON.stringify({
					bundleId: "bnd-jwt-test",
					files: [{ filename: "screen.png", contentType: "image/png" }],
				}),
			}),
			cloudEnv,
		);
		expect(ciJwtRes.status).toBe(200);

		// Sensitive media, gate, and run SSE/WS endpoints reject unauthenticated requests with 401
		const unauthMedia = await app.fetch(
			new Request("https://cloud.example.test/api/v1/evidence/media/evidence/x.mp4"),
			cloudEnv,
		);
		expect(unauthMedia.status).toBe(401);

		const unauthGate = await app.fetch(
			new Request("https://cloud.example.test/api/v1/projects/demo-app/releases/v1/gate"),
			cloudEnv,
		);
		expect(unauthGate.status).toBe(401);

		const unauthRunEvents = await app.fetch(
			new Request("https://cloud.example.test/api/v1/runs/run-1/events"),
			cloudEnv,
		);
		expect(unauthRunEvents.status).toBe(401);

		// /ws/runner rejects plain HTTP requests with 426 (never leaks fleet metadata)
		const worker = createCloudWorker({ jwksFetcher: async () => jwks });
		const plainWsReq = await worker.fetch?.(
			new Request("https://cloud.example.test/ws/runner"),
			cloudEnv,
			{} as ExecutionContext,
		);
		expect(plainWsReq?.status).toBe(426);
		const plainWsBody = (await plainWsReq?.json()) as { error?: string; runners?: unknown };
		expect(plainWsBody.runners).toBeUndefined();
		expect(plainWsBody.error).toMatch(/WebSocket upgrade required/i);
	});
});
