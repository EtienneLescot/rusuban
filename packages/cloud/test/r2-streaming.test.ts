import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createApiApp } from "../src/api/app.js";
import { signUploadToken } from "../src/lib/crypto.js";
import { parseRangeHeader, resolveByteRange } from "../src/lib/r2-streaming.js";
import type { CloudEnv } from "../src/types/env.js";

const cloudEnv = env as unknown as CloudEnv;

describe("R2 Streaming Uploads and HTTP Range Playback", () => {
	it("parses and resolves HTTP Range headers accurately", () => {
		expect(parseRangeHeader(null)).toEqual({ kind: "none" });
		expect(parseRangeHeader("items=0-5")).toEqual({ kind: "invalid" });
		expect(parseRangeHeader("bytes=0-1,2-3")).toEqual({ kind: "invalid" });

		const r1 = parseRangeHeader("bytes=0-9");
		expect(resolveByteRange(r1, 26)).toEqual({ offset: 0, length: 10, start: 0, end: 9 });

		const r2 = parseRangeHeader("bytes=20-");
		expect(resolveByteRange(r2, 26)).toEqual({ offset: 20, length: 6, start: 20, end: 25 });

		const r3 = parseRangeHeader("bytes=-4");
		expect(resolveByteRange(r3, 26)).toEqual({ offset: 22, length: 4, start: 22, end: 25 });

		const rOut = parseRangeHeader("bytes=100-200");
		expect(resolveByteRange(rOut, 26)).toBeNull();
	});

	it("streams evidence upload directly into R2 and serves 206 Partial Content Range requests", async () => {
		const app = createApiApp();
		const secret = cloudEnv.MCP_AUTH_SECRET ?? "";
		const key = "evidence/demo-app/bundle_range_1/timeline.mp4";
		const payload = "0123456789ABCDEFGHIJKLMNOP"; // 26 bytes

		const token = await signUploadToken(secret, {
			key,
			contentType: "video/mp4",
			projectId: "demo-app",
			bundleId: "bundle_range_1",
			maxBytes: 1024,
			exp: Math.floor(Date.now() / 1000) + 300,
		});

		// Reject tampered token
		const badUpload = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/upload/${token}tampered`, {
				method: "PUT",
				body: payload,
			}),
			cloudEnv,
		);
		expect(badUpload.status).toBe(401);

		// Reject oversized upload (> maxBytes)
		const smallToken = await signUploadToken(secret, {
			key,
			contentType: "video/mp4",
			projectId: "demo-app",
			bundleId: "bundle_range_1",
			maxBytes: 5,
			exp: Math.floor(Date.now() / 1000) + 300,
		});
		const tooBig = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/upload/${smallToken}`, {
				method: "PUT",
				headers: { "Content-Length": String(payload.length) },
				body: payload,
			}),
			cloudEnv,
		);
		expect(tooBig.status).toBe(413);

		// Fail closed (500) when no upload signing secret is configured in production
		const noSecretEnv = {
			...cloudEnv,
			MCP_AUTH_SECRET: undefined,
			CI_AUTH_TOKEN: undefined,
			ENVIRONMENT: "production",
			DEV_ALLOW_UNAUTHENTICATED: undefined,
		} as unknown as CloudEnv;
		const noSecretRes = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/upload/${token}`, {
				method: "PUT",
				body: payload,
			}),
			noSecretEnv,
		);
		expect(noSecretRes.status).toBe(500);

		// Valid streaming upload (untrusted Content-Type: text/html overridden by signed claims.contentType)
		const uploadRes = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/upload/${token}`, {
				method: "PUT",
				headers: { "Content-Type": "text/html" },
				body: payload,
			}),
			cloudEnv,
		);
		expect(uploadRes.status).toBe(201);
		const uploadJson = (await uploadRes.json()) as { ok: boolean; key: string; size: number };
		expect(uploadJson).toMatchObject({ ok: true, key, size: 26 });

		// Valid streaming upload WITH explicit Content-Length -> FixedLengthStream zero-buffer path
		const fixedKey = "evidence/demo-app/bundle_range_1/fixed.mp4";
		const fixedToken = await signUploadToken(secret, {
			key: fixedKey,
			contentType: "video/mp4",
			projectId: "demo-app",
			bundleId: "bundle_range_1",
			maxBytes: 1024,
			exp: Math.floor(Date.now() / 1000) + 300,
		});
		const fixedUpload = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/upload/${fixedToken}`, {
				method: "PUT",
				headers: {
					"Content-Type": "video/mp4",
					"Content-Length": String(payload.length),
				},
				body: payload,
			}),
			cloudEnv,
		);
		expect(fixedUpload.status).toBe(201);
		expect(await fixedUpload.json()).toMatchObject({ ok: true, key: fixedKey, size: 26 });

		const authHeaders = {
			Authorization: `Bearer ${cloudEnv.CI_AUTH_TOKEN ?? ""}`,
		};

		// Unauthenticated media access rejected with 401
		const unauthMedia = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/media/${key}`),
			cloudEnv,
		);
		expect(unauthMedia.status).toBe(401);

		// Reject path traversal on media download
		const traversal = await app.fetch(
			new Request("https://cloud.example.test/api/v1/evidence/media/..%2Fsecret.mp4", {
				headers: authHeaders,
			}),
			cloudEnv,
		);
		expect(traversal.status).toBe(400);

		// Full GET 200 (Content-Type reflects signed claims.contentType = video/mp4, not text/html)
		const fullRes = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/media/${key}`, {
				headers: authHeaders,
			}),
			cloudEnv,
		);
		expect(fullRes.status).toBe(200);
		expect(fullRes.headers.get("Accept-Ranges")).toBe("bytes");
		expect(fullRes.headers.get("Content-Type")).toBe("video/mp4");
		expect(await fullRes.text()).toBe(payload);

		// Partial GET 206 (first 10 bytes)
		const part1 = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/media/${key}`, {
				headers: { ...authHeaders, Range: "bytes=0-9" },
			}),
			cloudEnv,
		);
		expect(part1.status).toBe(206);
		expect(part1.headers.get("Content-Range")).toBe("bytes 0-9/26");
		expect(part1.headers.get("Content-Length")).toBe("10");
		expect(await part1.text()).toBe("0123456789");

		// Suffix Range GET 206 (last 6 bytes)
		const partSuffix = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/media/${key}`, {
				headers: { ...authHeaders, Range: "bytes=-6" },
			}),
			cloudEnv,
		);
		expect(partSuffix.status).toBe(206);
		expect(partSuffix.headers.get("Content-Range")).toBe("bytes 20-25/26");
		expect(await partSuffix.text()).toBe("KLMNOP");

		// Out of bounds Range -> 416
		const oob = await app.fetch(
			new Request(`https://cloud.example.test/api/v1/evidence/media/${key}`, {
				headers: { ...authHeaders, Range: "bytes=50-100" },
			}),
			cloudEnv,
		);
		expect(oob.status).toBe(416);
		expect(oob.headers.get("Content-Range")).toBe("bytes */26");
	});
});
