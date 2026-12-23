const textEncoder = new TextEncoder();

function base64UrlEncodeBytes(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeJson(obj: unknown): string {
	return base64UrlEncodeBytes(textEncoder.encode(JSON.stringify(obj)));
}

function decodeBase64(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

function encodeDerLength(len: number): Uint8Array {
	if (len < 128) return new Uint8Array([len]);
	const octets: number[] = [];
	let rem = len;
	while (rem > 0) {
		octets.unshift(rem & 0xff);
		rem >>= 8;
	}
	return new Uint8Array([0x80 | octets.length, ...octets]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
	const total = chunks.reduce((s, c) => s + c.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.length;
	}
	return out;
}

/**
 * Wraps a raw PKCS#1 RSAPrivateKey DER payload into a PKCS#8 PrivateKeyInfo DER envelope
 * so Web Crypto `crypto.subtle.importKey("pkcs8", ...)` accepts GitHub App RSA private keys
 * natively on Cloudflare Workers and Node.js without external libraries.
 */
export function wrapPkcs1ToPkcs8(pkcs1Der: Uint8Array): Uint8Array {
	// Version ::= INTEGER 0
	const version = new Uint8Array([0x02, 0x01, 0x00]);
	// AlgorithmIdentifier ::= SEQUENCE { OID rsaEncryption (1.2.840.113549.1.1.1), NULL }
	const algId = new Uint8Array([
		0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
	]);
	// PrivateKey ::= OCTET STRING (pkcs1Der)
	const privateKeyOctet = concatBytes(
		new Uint8Array([0x04]),
		encodeDerLength(pkcs1Der.length),
		pkcs1Der,
	);
	const body = concatBytes(version, algId, privateKeyOctet);
	return concatBytes(new Uint8Array([0x30]), encodeDerLength(body.length), body);
}

/**
 * Parses either PKCS#1 (`BEGIN RSA PRIVATE KEY`) or PKCS#8 (`BEGIN PRIVATE KEY`) PEM
 * (also accepting `\n`-escaped single-line Worker secrets) into a PKCS#8 DER buffer.
 */
export function pemToPkcs8Der(rawPem: string): Uint8Array {
	const normalized = rawPem.replace(/\\n/g, "\n").trim();
	const isPkcs1 = normalized.includes("BEGIN RSA PRIVATE KEY");
	const b64 = normalized
		.replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
		.replace(/-----END [A-Z0-9 ]+-----/g, "")
		.replace(/\s+/g, "");
	if (!b64) {
		throw new Error("Empty GitHub App private key PEM");
	}
	const der = decodeBase64(b64);
	return isPkcs1 ? wrapPkcs1ToPkcs8(der) : der;
}

/**
 * Signs a short-lived RS256 GitHub App JWT (valid up to 9 minutes, backdated 60s for clock skew).
 */
export async function createGitHubAppJwt(
	appId: string,
	privateKeyPem: string,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
	const pkcs8 = pemToPkcs8Der(privateKeyPem);
	const keyBuf = new Uint8Array(pkcs8).buffer;
	const key = await crypto.subtle.importKey(
		"pkcs8",
		keyBuf,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
	const header = base64UrlEncodeJson({ alg: "RS256", typ: "JWT" });
	const payload = base64UrlEncodeJson({
		iat: nowSec - 60,
		exp: nowSec + 540,
		iss: String(appId).trim(),
	});
	const signingInput = `${header}.${payload}`;
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, textEncoder.encode(signingInput));
	return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

export interface GitHubInstallationInfo {
	id: number;
	accountLogin: string;
	accountType: string;
	appSlug?: string;
	repositorySelection: "all" | "selected";
	htmlUrl: string;
	avatarUrl?: string;
}

export interface GitHubAccessibleRepo {
	id: number;
	name: string;
	fullName: string;
	owner: string;
	defaultBranch: string;
	private: boolean;
	description: string;
	htmlUrl: string;
	archived: boolean;
	installationId: number;
}

export interface GitHubInstallationCatalog extends GitHubInstallationInfo {
	repositories: GitHubAccessibleRepo[];
	error?: string;
}

export interface GitHubAuthConfig {
	appId?: string;
	privateKeyPem?: string;
	/** Optional fallback personal/fine-grained token when GitHub App secrets are not configured. */
	token?: string;
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
}

interface CachedInstallationToken {
	token: string;
	installationId: number;
	expiresAtMs: number;
}

export class GitHubAuthManager {
	private readonly apiBase: string;
	private readonly fetchFn: typeof fetch;
	private readonly cache = new Map<string, CachedInstallationToken>();

	constructor(private readonly config: GitHubAuthConfig) {
		this.apiBase = (config.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
		this.fetchFn = config.fetchImpl ?? ((input, init) => fetch(input, init));
	}

	get mode(): "github-app" | "token" | "unconfigured" {
		if (this.config.appId?.trim() && this.config.privateKeyPem?.trim()) {
			return "github-app";
		}
		if (this.config.token?.trim()) {
			return "token";
		}
		return "unconfigured";
	}

	async getAppJwt(): Promise<string> {
		if (!this.config.appId?.trim() || !this.config.privateKeyPem?.trim()) {
			throw new Error(
				"GitHub App credentials (GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY) not configured",
			);
		}
		return createGitHubAppJwt(this.config.appId, this.config.privateKeyPem);
	}

	async listInstallations(): Promise<GitHubInstallationInfo[]> {
		if (this.mode !== "github-app") return [];
		const jwt = await this.getAppJwt();
		const res = await this.fetchFn(`${this.apiBase}/app/installations?per_page=100`, {
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${jwt}`,
				"User-Agent": "rusuban-cloud",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		});
		if (!res.ok) {
			throw new Error(`GitHub list installations failed (${res.status})`);
		}
		const items = (await res.json()) as Array<{
			id: number;
			app_slug?: string;
			repository_selection?: string;
			html_url?: string;
			account?: { login?: string; type?: string; avatar_url?: string };
		}>;
		return items.map((i) => {
			const accountLogin = i.account?.login ?? "unknown";
			const accountType = i.account?.type ?? "User";
			const fallbackUrl =
				accountType === "Organization"
					? `https://github.com/organizations/${encodeURIComponent(accountLogin)}/settings/installations/${i.id}`
					: `https://github.com/settings/installations/${i.id}`;
			return {
				id: i.id,
				accountLogin,
				accountType,
				appSlug: i.app_slug,
				repositorySelection: i.repository_selection === "all" ? "all" : "selected",
				htmlUrl: i.html_url || fallbackUrl,
				avatarUrl: i.account?.avatar_url,
			};
		});
	}

	async listInstallationRepositories(installationId: number): Promise<GitHubAccessibleRepo[]> {
		if (this.mode !== "github-app") return [];
		const jwt = await this.getAppJwt();
		const tokRes = await this.fetchFn(
			`${this.apiBase}/app/installations/${installationId}/access_tokens`,
			{
				method: "POST",
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${jwt}`,
					"User-Agent": "rusuban-cloud",
					"X-GitHub-Api-Version": "2022-11-28",
				},
			},
		);
		if (!tokRes.ok) {
			throw new Error(
				`Failed to mint GitHub installation token for #${installationId} (${tokRes.status})`,
			);
		}
		const tokData = (await tokRes.json()) as { token: string };
		const repos: GitHubAccessibleRepo[] = [];
		for (let page = 1; page <= 5; page += 1) {
			const res = await this.fetchFn(
				`${this.apiBase}/installation/repositories?per_page=100&page=${page}`,
				{
					headers: {
						Accept: "application/vnd.github+json",
						Authorization: `Bearer ${tokData.token}`,
						"User-Agent": "rusuban-cloud",
						"X-GitHub-Api-Version": "2022-11-28",
					},
				},
			);
			if (!res.ok) {
				throw new Error(
					`GitHub list installation repositories failed for #${installationId} (${res.status})`,
				);
			}
			const data = (await res.json()) as {
				total_count?: number;
				repositories?: Array<{
					id: number;
					name: string;
					full_name: string;
					owner?: { login?: string };
					default_branch?: string;
					private?: boolean;
					description?: string | null;
					html_url?: string;
					archived?: boolean;
				}>;
			};
			const batch = data.repositories ?? [];
			for (const r of batch) {
				repos.push({
					id: r.id,
					name: r.name,
					fullName: r.full_name,
					owner: r.owner?.login ?? r.full_name.split("/")[0] ?? "",
					defaultBranch: r.default_branch || "main",
					private: Boolean(r.private),
					description: r.description ?? "",
					htmlUrl: r.html_url || `https://github.com/${r.full_name}`,
					archived: Boolean(r.archived),
					installationId,
				});
			}
			if (batch.length < 100 || (data.total_count && repos.length >= data.total_count)) {
				break;
			}
		}
		return repos.sort((a, b) => a.fullName.localeCompare(b.fullName));
	}

	async listCatalog(allowedOwners: string[] = []): Promise<GitHubInstallationCatalog[]> {
		if (this.mode !== "github-app") return [];
		const allowSet = new Set(allowedOwners.map((o) => o.trim().toLowerCase()).filter(Boolean));
		const allInstallations = await this.listInstallations();
		const installations =
			allowSet.size > 0
				? allInstallations.filter((i) => allowSet.has(i.accountLogin.toLowerCase()))
				: allInstallations;

		return Promise.all(
			installations.map(async (inst) => {
				try {
					const repositories = await this.listInstallationRepositories(inst.id);
					return { ...inst, repositories };
				} catch (err) {
					return {
						...inst,
						repositories: [],
						error: err instanceof Error ? err.message : String(err),
					};
				}
			}),
		);
	}

	/**
	 * Resolves a repo-scoped bearer token:
	 * - With GitHub App: exchanges App JWT for the repo's installation access token (cached 55 min).
	 * - With fallback token: returns the configured token directly.
	 */
	async getTokenForRepo(
		repo: string,
	): Promise<{ token: string; authMode: "github-app" | "token" }> {
		if (this.mode === "github-app") {
			const key = repo.toLowerCase();
			const cached = this.cache.get(key);
			if (cached && cached.expiresAtMs - Date.now() > 5 * 60_000) {
				return { token: cached.token, authMode: "github-app" };
			}
			const jwt = await this.getAppJwt();
			const instRes = await this.fetchFn(`${this.apiBase}/repos/${repo}/installation`, {
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${jwt}`,
					"User-Agent": "rusuban-cloud",
					"X-GitHub-Api-Version": "2022-11-28",
				},
			});
			if (!instRes.ok) {
				const errTxt = await instRes.text().catch(() => "");
				throw new Error(
					`GitHub App is not installed on "${repo}" (HTTP ${instRes.status}${errTxt ? `: ${errTxt.slice(0, 160)}` : ""})`,
				);
			}
			const inst = (await instRes.json()) as { id: number };
			const tokRes = await this.fetchFn(
				`${this.apiBase}/app/installations/${inst.id}/access_tokens`,
				{
					method: "POST",
					headers: {
						Accept: "application/vnd.github+json",
						Authorization: `Bearer ${jwt}`,
						"User-Agent": "rusuban-cloud",
						"X-GitHub-Api-Version": "2022-11-28",
					},
				},
			);
			if (!tokRes.ok) {
				throw new Error(`Failed to mint GitHub installation token (${tokRes.status})`);
			}
			const tokData = (await tokRes.json()) as { token: string; expires_at: string };
			this.cache.set(key, {
				token: tokData.token,
				installationId: inst.id,
				expiresAtMs: Date.parse(tokData.expires_at) || Date.now() + 55 * 60_000,
			});
			return { token: tokData.token, authMode: "github-app" };
		}

		if (this.mode === "token" && this.config.token) {
			return { token: this.config.token.trim(), authMode: "token" };
		}

		throw new Error(
			"GitHub authentication not configured: install the Rusuban GitHub App (GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY) or set GITHUB_TOKEN",
		);
	}
}
