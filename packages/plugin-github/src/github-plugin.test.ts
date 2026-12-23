import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GitHubHostPlugin } from "./client.js";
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
		expect(manifest.default_events).toContain("pull_request");
		expect(manifest.default_events).toContain("check_suite");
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
});
