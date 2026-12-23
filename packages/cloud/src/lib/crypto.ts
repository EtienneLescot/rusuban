const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
	const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let out = "";
	for (const b of arr) {
		out += b.toString(16).padStart(2, "0");
	}
	return out;
}

export function fromHex(hex: string): Uint8Array | null {
	if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
		return null;
	}
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

export function base64UrlEncode(input: Uint8Array | string): string {
	const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecodeBytes(input: string): Uint8Array {
	const padded = input
		.replace(/-/g, "+")
		.replace(/_/g, "/")
		.padEnd(Math.ceil(input.length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

export function base64UrlDecodeText(input: string): string {
	return textDecoder.decode(base64UrlDecodeBytes(input));
}

export async function sha256Hex(value: string | ArrayBuffer | Uint8Array): Promise<string> {
	const data = typeof value === "string" ? textEncoder.encode(value) : value;
	const digest = await crypto.subtle.digest("SHA-256", data);
	return toHex(digest);
}

/**
 * Constant-time string comparison via SHA-256 normalization + Web Crypto timingSafeEqual.
 * Never short-circuits on length mismatch.
 */
export async function timingSafeEqualStrings(provided: string, expected: string): Promise<boolean> {
	const [providedHash, expectedHash] = await Promise.all([
		crypto.subtle.digest("SHA-256", textEncoder.encode(provided)),
		crypto.subtle.digest("SHA-256", textEncoder.encode(expected)),
	]);
	return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

export function generateSecureToken(prefix: string, byteLength = 24): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return `${prefix}_${base64UrlEncode(bytes)}`;
}

async function importHmacKey(secret: string, usages: Array<"sign" | "verify">): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		textEncoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		usages,
	);
}

export async function signHmacSha256Hex(
	secret: string,
	payload: Uint8Array | string,
): Promise<string> {
	const key = await importHmacKey(secret, ["sign"]);
	const bytes = typeof payload === "string" ? textEncoder.encode(payload) : payload;
	const sig = await crypto.subtle.sign("HMAC", key, bytes);
	return toHex(sig);
}

/**
 * Verifies GitHub's `X-Hub-Signature-256: sha256=<hex>` header against raw body bytes.
 */
export async function verifyGitHubWebhookSignature(
	secret: string,
	rawBody: ArrayBuffer | Uint8Array,
	signatureHeader: string | null | undefined,
): Promise<boolean> {
	if (!secret || !signatureHeader?.startsWith("sha256=")) {
		return false;
	}
	const providedHex = signatureHeader.slice("sha256=".length).trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(providedHex)) {
		return false;
	}
	const expectedHex = await signHmacSha256Hex(secret, new Uint8Array(rawBody));
	return timingSafeEqualStrings(providedHex, expectedHex);
}

export interface SignedUploadClaims {
	key: string;
	contentType: string;
	projectId: string;
	bundleId: string;
	maxBytes: number;
	exp: number;
}

/**
 * Resolves the HMAC secret used to sign/verify R2 streaming upload tokens.
 * Fails closed (`null`) when no secret is configured in production.
 */
export function resolveUploadSigningSecret(env: {
	MCP_AUTH_SECRET?: string;
	CI_AUTH_TOKEN?: string;
	ENVIRONMENT?: string;
	DEV_ALLOW_UNAUTHENTICATED?: string;
}): string | null {
	if (env.MCP_AUTH_SECRET) return env.MCP_AUTH_SECRET;
	if (env.CI_AUTH_TOKEN) return env.CI_AUTH_TOKEN;
	if (env.ENVIRONMENT !== "production" && env.DEV_ALLOW_UNAUTHENTICATED === "1") {
		return "dev-upload-secret";
	}
	return null;
}

export async function signUploadToken(secret: string, claims: SignedUploadClaims): Promise<string> {
	const payloadB64 = base64UrlEncode(JSON.stringify(claims));
	const sigHex = await signHmacSha256Hex(secret, `upload.v1.${payloadB64}`);
	const sigBytes = fromHex(sigHex);
	if (!sigBytes) {
		throw new Error("Failed to encode HMAC signature");
	}
	return `${payloadB64}.${base64UrlEncode(sigBytes)}`;
}

export async function verifyUploadToken(
	secret: string,
	token: string,
	nowMs = Date.now(),
): Promise<SignedUploadClaims | null> {
	const parts = token.split(".");
	if (parts.length !== 2) {
		return null;
	}
	const [payloadB64, sigB64] = parts;
	if (!payloadB64 || !sigB64) {
		return null;
	}
	const expectedHex = await signHmacSha256Hex(secret, `upload.v1.${payloadB64}`);
	let providedBytes: Uint8Array;
	try {
		providedBytes = base64UrlDecodeBytes(sigB64);
	} catch {
		return null;
	}
	const expectedBytes = fromHex(expectedHex);
	if (!expectedBytes || providedBytes.byteLength !== expectedBytes.byteLength) {
		return null;
	}
	if (!crypto.subtle.timingSafeEqual(providedBytes, expectedBytes)) {
		return null;
	}
	try {
		const parsed = JSON.parse(base64UrlDecodeText(payloadB64)) as Partial<SignedUploadClaims>;
		if (
			typeof parsed.key !== "string" ||
			typeof parsed.contentType !== "string" ||
			typeof parsed.projectId !== "string" ||
			typeof parsed.bundleId !== "string" ||
			typeof parsed.maxBytes !== "number" ||
			typeof parsed.exp !== "number"
		) {
			return null;
		}
		if (parsed.exp <= Math.floor(nowMs / 1000)) {
			return null;
		}
		return parsed as SignedUploadClaims;
	} catch {
		return null;
	}
}
