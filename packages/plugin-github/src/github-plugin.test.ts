import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { extractPlatformSha256FromAssets, GitHubHostPlugin } from "./client.js";
import { createGitHubAppJwt } from "./jwt.js";
import { buildGitHubAppManifest } from "./manifest.js";

describe("@rusuban/plugin-github", () => {
	it("signs valid RS256 GitHub App JWTs from both PKCS#1 (RSA PRIVATE KEY) and PKCS#8 PEMs", async () => {
		const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const pkcs1Pem = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
		const pkcs8Pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		expect(pkcs1Pem).toContain("BEGIN RSA PRIVATE KEY");
		expect(pkcs8Pem).toContain("BEGIN PRIVATE KEY");

		const jwt1 = await createGitHubAppJwt("123456", pkcs1Pem, 1_700_000_000);
		const jwt8 = await createGitHubAppJwt("123456", pkcs8Pem, 1_700_000_000);
		expect(jwt1.split(".")).toHaveLength(3);
		expect(jwt8.split(".")).toHaveLength(3);
		expect(jwt1).toBe(jwt8);
	});

	it("builds a complete 1-click GitHub App Manifest pointing at /api/v1/webhooks/github", () => {
		const manifest = buildGitHubAppManifest({
			origin: "https://cloud.example.com/",
			appName: "Rusuban Cloud Test",
		});
		expect(manifest.hook_attributes.url).toBe("https://cloud.example.com/api/v1/webhooks/github");
		expect(manifest.redirect_url).toBe("https://cloud.example.com/api/v1/plugins/github/callback");
		expect(manifest.default_permissions.pull_requests).toBe("write");
		expect(manifest.default_permissions.actions).toBe("write");
		expect(manifest.public).toBe(true);
		expect(manifest.default_events).toContain("pull_request");
		expect(manifest.default_events).toContain("check_suite");
	});

	it("lists installed organizations and repositories while respecting allowedOwners filter", async () => {
		const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const pkcs8Pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/app/installations?per_page=100")) {
				return new Response(
					JSON.stringify([
						{
							id: 101,
							app_slug: "rusuban-cloud",
							repository_selection: "selected",
							account: { login: "org-alpha", type: "Organization" },
						},
						{
							id: 202,
							app_slug: "rusuban-cloud",
							repository_selection: "selected",
							account: { login: "org-blocked", type: "Organization" },
						},
					]),
					{ status: 200 },
				);
			}
			if (url.endsWith("/app/installations/101/access_tokens")) {
				return new Response(
					JSON.stringify({ token: "ghs_inst_101", expires_at: "2030-01-01T00:00:00Z" }),
					{ status: 201 },
				);
			}
			if (url.includes("/installation/repositories?per_page=100&page=1")) {
				return new Response(
					JSON.stringify({
						total_count: 2,
						repositories: [
							{
								id: 1,
								name: "desktop-app",
								full_name: "org-alpha/desktop-app",
								owner: { login: "org-alpha" },
								default_branch: "main",
								private: false,
								description: "Desktop app",
								html_url: "https://github.com/org-alpha/desktop-app",
							},
							{
								id: 2,
								name: "web-portal",
								full_name: "org-alpha/web-portal",
								owner: { login: "org-alpha" },
								default_branch: "main",
								private: true,
								description: "Web portal",
								html_url: "https://github.com/org-alpha/web-portal",
							},
						],
					}),
					{ status: 200 },
				);
			}
			return new Response("Not found", { status: 404 });
		});

		const plugin = new GitHubHostPlugin({
			appId: "999001",
			privateKeyPem: pkcs8Pem,
			fetchImpl: fetchMock as unknown as typeof fetch,
		});

		const catalog = await plugin.auth.listCatalog(["org-alpha"]);
		expect(catalog).toHaveLength(1);
		expect(catalog[0]?.accountLogin).toBe("org-alpha");
		expect(catalog[0]?.repositories.map((r) => r.fullName)).toEqual([
			"org-alpha/desktop-app",
			"org-alpha/web-portal",
		]);
	});

	it("reads .rusuban/rules/*.md and locks.json from default branch and parses webhooks", async () => {
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/contents?ref=main")) {
				return new Response(
					JSON.stringify([{ name: ".rusuban", type: "dir", sha: "tree-abc", path: ".rusuban" }]),
					{ status: 200 },
				);
			}
			if (url.endsWith("/contents/.rusuban?ref=main")) {
				return new Response(
					JSON.stringify([
						{ name: "rules", type: "dir", sha: "rules-1", path: ".rusuban/rules" },
						{ name: "locks.json", type: "file", sha: "locks-1", path: ".rusuban/locks.json" },
					]),
					{ status: 200 },
				);
			}
			if (url.endsWith("/contents/.rusuban/rules?ref=main")) {
				return new Response(
					JSON.stringify([
						{ name: "01-autonomy.md", type: "file", path: ".rusuban/rules/01-autonomy.md" },
					]),
					{ status: 200 },
				);
			}
			if (url.includes("01-autonomy.md")) {
				return new Response(
					JSON.stringify({ content: Buffer.from("# Autonomy\nBugs auto.").toString("base64") }),
					{ status: 200 },
				);
			}
			if (url.includes("locks.json")) {
				return new Response(
					JSON.stringify({
						content: Buffer.from(JSON.stringify({ mergeMethod: "rebase", maxLines: 300 })).toString(
							"base64",
						),
					}),
					{ status: 200 },
				);
			}
			return new Response("Not found", { status: 404 });
		});

		const plugin = new GitHubHostPlugin({
			token: "ghp_test_token",
			fetchImpl: fetchMock as unknown as typeof fetch,
		});

		const rules = await plugin.readRulesFromDefaultBranch("example-org/sample-app", "main");
		expect(rules.observeOnly).toBe(false);
		expect(rules.treeSha).toBe("tree-abc");
		expect(rules.files).toEqual([{ name: "01-autonomy.md", text: "# Autonomy\nBugs auto." }]);
		expect(rules.locks?.mergeMethod).toBe("rebase");

		const cached = await plugin.readRulesFromDefaultBranch("example-org/sample-app", "main", rules);
		expect(cached.treeSha).toBe("tree-abc");

		const parsed = plugin.parseWebhookEvent("pull_request", {
			action: "synchronize",
			repository: { full_name: "example-org/sample-app" },
			pull_request: { number: 42, head: { ref: "feat/x", sha: "deadbeef" } },
		});
		expect(parsed).toMatchObject({
			provider: "github",
			repo: "example-org/sample-app",
			itemKind: "pr",
			itemNumber: 42,
			headSha: "deadbeef",
			shouldSyncRepo: true,
		});
	});

	it("extracts 3-OS installer SHA-256 digests and ignores checksum sidecars", () => {
		const macSha = "a".repeat(64);
		const winSha = "b".repeat(64);
		const linSha = "c".repeat(64);
		const sidecarSha = "d".repeat(64);
		const out = extractPlatformSha256FromAssets([
			{ name: "App-macOS-native.dmg.sha256", size: 90, sha256: sidecarSha, downloadUrl: "" },
			{ name: "App-macOS-native.dmg", size: 1000, sha256: macSha, downloadUrl: "" },
			{ name: "App.Setup.3.0.0-rc.7-x64.exe", size: 2000, sha256: winSha, downloadUrl: "" },
			{ name: "App-Linux-3.0.0-rc.7-x86_64.AppImage", size: 3000, sha256: linSha, downloadUrl: "" },
			{ name: "latest-v3.json", size: 500, sha256: sidecarSha, downloadUrl: "" },
		]);
		expect(out).toEqual({ macos: macSha, windows: winSha, linux: linSha });
	});
});
