import {
	base64UrlDecodeBytes,
	base64UrlDecodeText,
	base64UrlEncode,
	fromHex,
	signHmacSha256Hex,
	timingSafeEqualStrings,
} from "../lib/crypto.js";
import type { AuthPrincipal, CloudEnv, McpRole } from "../types/env.js";

const VALID_ROLES = new Set<McpRole>(["discovery", "dev", "qa-critic", "release", "owner"]);
const textEncoder = new TextEncoder();

export interface AccessJwk extends JsonWebKey {
	kid?: string;
	alg?: string;
}

export interface AccessJwksResponse {
	keys: AccessJwk[];
}

export type JwksFetcher = (teamDomain: string) => Promise<AccessJwksResponse>;

const defaultJwksFetcher: JwksFetcher = async (teamDomain: string) => {
	const url = `https://${teamDomain}/cdn-cgi/access/certs`;
	const res = await fetch(url, {
		cf: { cacheTtl: 300, cacheEverything: true },
	} as RequestInit);
	if (!res.ok) {
		throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
	}
	return (await res.json()) as AccessJwksResponse;
};

function getJwtFromRequest(request: Request): string | null {
	const header = request.headers.get("Cf-Access-Jwt-Assertion");
	if (header?.trim()) {
		return header.trim();
	}
	const cookie = request.headers.get("Cookie");
	if (!cookie) {
		return null;
	}
	for (const part of cookie.split(";")) {
		const idx = part.indexOf("=");
		if (idx === -1) continue;
		const name = part.slice(0, idx).trim();
		if (name === "CF_Authorization") {
			return decodeURIComponent(part.slice(idx + 1).trim());
		}
	}
	return null;
}

interface JwtHeader {
	alg?: string;
	kid?: string;
}

interface JwtPayload {
	aud?: string | string[];
	iss?: string;
	sub?: string;
	email?: string;
	exp?: number;
	nbf?: number;
	iat?: number;
}

function getAlgorithmParams(alg: string): {
	importAlg: Parameters<SubtleCrypto["importKey"]>[2];
	verifyAlg: Parameters<SubtleCrypto["verify"]>[0];
} | null {
	if (alg === "RS256") {
		return {
			importAlg: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			verifyAlg: { name: "RSASSA-PKCS1-v1_5" },
		};
	}
	if (alg === "ES256") {
		return {
			importAlg: { name: "ECDSA", namedCurve: "P-256" },
			verifyAlg: { name: "ECDSA", hash: "SHA-256" },
		};
	}
	return null;
}

export async function verifyCfAccessJwt(
	token: string,
	env: Pick<CloudEnv, "CF_ACCESS_AUD" | "CF_ACCESS_TEAM_DOMAIN">,
	jwksFetcher: JwksFetcher = defaultJwksFetcher,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<AuthPrincipal | null> {
	if (!env.CF_ACCESS_AUD || !env.CF_ACCESS_TEAM_DOMAIN) {
		return null;
	}
	const segments = token.split(".");
	if (segments.length !== 3) {
		return null;
	}
	const [headerB64, payloadB64, sigB64] = segments;
	if (!headerB64 || !payloadB64 || !sigB64) {
		return null;
	}

	let header: JwtHeader;
	let payload: JwtPayload;
	let signature: Uint8Array;
	try {
		header = JSON.parse(base64UrlDecodeText(headerB64)) as JwtHeader;
		payload = JSON.parse(base64UrlDecodeText(payloadB64)) as JwtPayload;
		signature = base64UrlDecodeBytes(sigB64);
	} catch {
		return null;
	}

	if (!header.alg) {
		return null;
	}
	const algParams = getAlgorithmParams(header.alg);
	if (!algParams) {
		return null;
	}

	// Validate claims before/after signature check
	if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
		return null;
	}
	if (typeof payload.nbf === "number" && payload.nbf > nowSec) {
		return null;
	}
	const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
	if (!audList.includes(env.CF_ACCESS_AUD)) {
		return null;
	}
	const expectedIss = `https://${env.CF_ACCESS_TEAM_DOMAIN}`;
	if (payload.iss !== expectedIss) {
		return null;
	}

	let jwks: AccessJwksResponse;
	try {
		jwks = await jwksFetcher(env.CF_ACCESS_TEAM_DOMAIN);
	} catch {
		return null;
	}

	const candidates = header.kid ? jwks.keys.filter((k) => k.kid === header.kid) : jwks.keys;

	const signedBytes = textEncoder.encode(`${headerB64}.${payloadB64}`);
	for (const jwk of candidates) {
		try {
			const key = await crypto.subtle.importKey("jwk", jwk, algParams.importAlg, false, ["verify"]);
			const valid = await crypto.subtle.verify(algParams.verifyAlg, key, signature, signedBytes);
			if (valid) {
				const actor = payload.email || payload.sub || "access-user";
				return {
					actor,
					email: payload.email,
					authType: "cf-access-jwt",
					role: "owner",
				};
			}
		} catch {
			// Try next key in JWKS
		}
	}

	return null;
}

export async function verifyCfServiceToken(
	request: Request,
	env: Pick<CloudEnv, "CF_ACCESS_CLIENT_ID" | "CF_ACCESS_CLIENT_SECRET">,
): Promise<AuthPrincipal | null> {
	const clientId = request.headers.get("CF-Access-Client-Id");
	const clientSecret = request.headers.get("CF-Access-Client-Secret");
	if (!clientId || !clientSecret || !env.CF_ACCESS_CLIENT_ID || !env.CF_ACCESS_CLIENT_SECRET) {
		return null;
	}
	const [idOk, secretOk] = await Promise.all([
		timingSafeEqualStrings(clientId, env.CF_ACCESS_CLIENT_ID),
		timingSafeEqualStrings(clientSecret, env.CF_ACCESS_CLIENT_SECRET),
	]);
	if (!idOk || !secretOk) {
		return null;
	}
	return {
		actor: `service:${clientId}`,
		authType: "cf-access-service-token",
		role: "owner",
	};
}

/**
 * Authenticates human-only dashboard & approval routes via Cloudflare Access JWT
 * or Service Token. Allows explicit local dev bypass ONLY when `DEV_ALLOW_UNAUTHENTICATED === "1"`
 * and `ENVIRONMENT !== "production"`.
 */
export async function authenticateHumanRequest(
	request: Request,
	env: CloudEnv,
	jwksFetcher?: JwksFetcher,
): Promise<AuthPrincipal | null> {
	const jwt = getJwtFromRequest(request);
	if (jwt) {
		const principal = await verifyCfAccessJwt(jwt, env, jwksFetcher);
		if (principal) {
			return principal;
		}
	}

	const servicePrincipal = await verifyCfServiceToken(request, env);
	if (servicePrincipal) {
		return servicePrincipal;
	}

	if (env.DEV_ALLOW_UNAUTHENTICATED === "1" && env.ENVIRONMENT !== "production") {
		return {
			actor: request.headers.get("X-Dev-User") || "owner@local",
			email: request.headers.get("X-Dev-User") || "owner@local",
			authType: "dev-local",
			role: "owner",
		};
	}

	return null;
}

export async function authenticateCiRequest(
	request: Request,
	env: CloudEnv,
	jwksFetcher?: JwksFetcher,
): Promise<boolean> {
	const auth = request.headers.get("Authorization");
	if (auth?.startsWith("Bearer ") && env.CI_AUTH_TOKEN) {
		const token = auth.slice("Bearer ".length).trim();
		if (await timingSafeEqualStrings(token, env.CI_AUTH_TOKEN)) {
			return true;
		}
	}
	const service = await verifyCfServiceToken(request, env);
	if (service !== null) {
		return true;
	}
	// Cloudflare Access verifies Service Tokens at the edge, strips CF-Access-Client-Secret
	// before forwarding to the origin, and injects a signed Cf-Access-Jwt-Assertion.
	const jwt = getJwtFromRequest(request);
	if (jwt) {
		const principal = await verifyCfAccessJwt(jwt, env, jwksFetcher);
		if (principal) {
			return true;
		}
	}
	return false;
}

export async function authenticateHumanOrCiRequest(
	request: Request,
	env: CloudEnv,
	jwksFetcher?: JwksFetcher,
): Promise<AuthPrincipal | null> {
	const human = await authenticateHumanRequest(request, env, jwksFetcher);
	if (human) {
		return human;
	}
	if (await authenticateCiRequest(request, env)) {
		return {
			actor: "ci-runner",
			authType: "ci-bearer",
			role: "release",
		};
	}
	return null;
}

export interface SignedMcpClaims {
	sub: string;
	role: McpRole;
	projectId?: string;
	exp: number;
}

export async function signMcpToken(secret: string, claims: SignedMcpClaims): Promise<string> {
	const payloadB64 = base64UrlEncode(JSON.stringify(claims));
	const sigHex = await signHmacSha256Hex(secret, `mcp.v1.${payloadB64}`);
	const sigBytes = fromHex(sigHex);
	if (!sigBytes) {
		throw new Error("Failed to sign MCP token");
	}
	return `rsb_mcp_${payloadB64}.${base64UrlEncode(sigBytes)}`;
}

export async function verifyMcpToken(
	secret: string,
	token: string,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<SignedMcpClaims | null> {
	if (!token.startsWith("rsb_mcp_")) {
		return null;
	}
	const raw = token.slice("rsb_mcp_".length);
	const parts = raw.split(".");
	if (parts.length !== 2) {
		return null;
	}
	const [payloadB64, sigB64] = parts;
	if (!payloadB64 || !sigB64) {
		return null;
	}
	const expectedHex = await signHmacSha256Hex(secret, `mcp.v1.${payloadB64}`);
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
		const parsed = JSON.parse(base64UrlDecodeText(payloadB64)) as Partial<SignedMcpClaims>;
		if (
			typeof parsed.sub !== "string" ||
			typeof parsed.role !== "string" ||
			!VALID_ROLES.has(parsed.role as McpRole) ||
			typeof parsed.exp !== "number" ||
			parsed.exp <= nowSec
		) {
			return null;
		}
		return parsed as SignedMcpClaims;
	} catch {
		return null;
	}
}

export async function authenticateMcpRequest(
	request: Request,
	env: CloudEnv,
	jwksFetcher?: JwksFetcher,
): Promise<AuthPrincipal | null> {
	const auth = request.headers.get("Authorization");
	if (auth?.startsWith("Bearer ")) {
		const token = auth.slice("Bearer ".length).trim();
		if (env.MCP_AUTH_SECRET) {
			const claims = await verifyMcpToken(env.MCP_AUTH_SECRET, token);
			if (claims) {
				return {
					actor: claims.sub,
					authType: "mcp-token",
					role: claims.role,
					projectId: claims.projectId,
				};
			}
		}
	}

	const human = await authenticateHumanRequest(request, env, jwksFetcher);
	if (human) {
		const requestedRole = request.headers.get("X-Rusuban-Role");
		if (requestedRole && VALID_ROLES.has(requestedRole as McpRole)) {
			return { ...human, role: requestedRole as McpRole };
		}
		return human;
	}

	return null;
}
