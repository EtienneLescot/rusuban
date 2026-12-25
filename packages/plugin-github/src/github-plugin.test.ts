import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	extractPlatformSha256FromAssets,
	GitHubHostPlugin,
	isPureVersionBumpPatch,
} from "./client.js";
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

	it("parses Refract parity.config.json, states requiredControls, and sequence actions/assertions", async () => {
		const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
		const files: Record<string, unknown> = {
			"parity.config.json": {
				name: "Demo",
				platforms: { macos: { lang: "swift", root: "native/macos" } },
				ssot: {
					states: "parity/states.json",
					sequences: "parity/sequences.json",
					contracts: "parity/contracts.json",
					rubric: "parity/rubric.json",
					invariants: "parity/invariants.yaml",
				},
			},
			"parity/states.json": {
				states: [
					{
						id: "HUD-01",
						group: "HUD",
						surface: "HUD Overlay",
						priority: "P0",
						gate: "smoke-core",
						watchPaths: ["crates/app/**"],
						preconditions: {},
						requiredControls: [
							{ id: "hud.record", cardinality: 1, labels: { en: "Record button" } },
							{ id: "hud.orient", cardinality: 1, labels: { en: "Orientation toggle" } },
						],
						visibilityRules: [],
						platformExceptions: [{ platform: "linux", reason: "Wayland portal" }],
						rubric: ["hud-parity"],
					},
					{
						id: "HUD-02",
						group: "HUD",
						surface: "HUD Overlay",
						priority: "P1",
						preconditions: {},
						requiredControls: [{ id: "hud.lang", labels: { en: "Language popover" } }],
						visibilityRules: [],
						platformExceptions: [],
					},
				],
			},
			"parity/sequences.json": {
				sequences: [
					{
						id: "J3",
						group: "Timeline",
						surface: "Timeline Empty Scrub",
						priority: "P0",
						gate: "release-blocker",
						watchPaths: ["crates/core/**"],
						platforms: ["macos", "windows", "linux"],
						actions: [
							{
								id: "scrub-ruler",
								type: "drag",
								description: "Drag on ruler",
								expect: "Playhead tracks",
							},
						],
						assertions: {
							minDurationSec: 2,
							maxFrozenFrameRun: 1,
							requireMonotonicTimecode: true,
							requireAudioTrack: true,
						},
					},
				],
			},
		};

		const plugin = new GitHubHostPlugin({
			token: "ghp_test",
			fetchImpl: async (input) => {
				const url = String(input);
				const match = /\/contents\/(.+?)\?ref=/.exec(url);
				const key = match?.[1] ? decodeURIComponent(match[1]) : "";
				if (key && files[key]) {
					return new Response(JSON.stringify({ content: b64(files[key]) }), { status: 200 });
				}
				return new Response("Not Found", { status: 404 });
			},
		});

		const catalog = await plugin.readParityCatalog("example-org/sample-app", "feat/v3");
		expect(catalog).toHaveLength(3);
		expect(catalog[0]).toMatchObject({
			id: "HUD-01",
			title: "HUD Overlay — Record button",
			priority: "P0",
			gate: "smoke-core",
			mode: "static",
			rubric: ["hud-parity"],
			platformExceptions: [{ platform: "linux", reason: "Wayland portal" }],
		});
		expect(catalog[0]?.checks).toHaveLength(2);
		expect(catalog[1]?.title).toBe("HUD Overlay — Language popover");
		expect(catalog[2]).toMatchObject({
			id: "J3",
			title: "Timeline Empty Scrub",
			mode: "animated-sequence",
			gate: "release-blocker",
		});
		expect(catalog[2]?.checks?.map((c) => c.kind)).toEqual([
			"action",
			"assertion",
			"assertion",
			"assertion",
			"assertion",
		]);
	});

	it("filters pure same-series RC version-bump patches while keeping dependency and code diffs", async () => {
		const prevTag = "0.0.0-native.3.0.0.rc.7";
		const nextTag = "0.0.0-native.3.0.0.rc.8";

		const pureCargoToml = `@@ -1,4 +1,4 @@
 [workspace.package]
-version = "3.0.0-rc.7"
+version = "3.0.0-rc.8"
 edition = "2024"`;
		expect(isPureVersionBumpPatch(pureCargoToml, prevTag, nextTag)).toBe(true);

		const pureWorkflow = `@@ -10,4 +10,4 @@
 inputs:
   tag:
-    default: "0.0.0-native.3.0.0.rc.7"
+    default: "0.0.0-native.3.0.0.rc.8"`;
		expect(isPureVersionBumpPatch(pureWorkflow, prevTag, nextTag)).toBe(true);

		const depBumpCargoLock = `@@ -40,4 +40,4 @@
 name = "tokio"
-version = "1.40.0"
+version = "1.41.0"`;
		expect(isPureVersionBumpPatch(depBumpCargoLock, prevTag, nextTag)).toBe(false);

		const mixedCodeEdit = `@@ -1,5 +1,6 @@
-version = "3.0.0-rc.7"
+version = "3.0.0-rc.8"
+extra = true`;
		expect(isPureVersionBumpPatch(mixedCodeEdit, prevTag, nextTag)).toBe(false);

		// Cross-series transitions are never ignored
		expect(
			isPureVersionBumpPatch(
				`@@ -1 +1 @@\n-version = "2.5.0-rc.4"\n+version = "3.0.0-rc.1"`,
				"v2.5.0-rc.4",
				"v3.0.0-rc.1",
			),
		).toBe(false);

		const plugin = new GitHubHostPlugin({
			token: "ghp_test_token",
			fetchImpl: async () =>
				new Response(
					JSON.stringify({
						files: [
							{ filename: "crates/Cargo.toml", status: "modified", patch: pureCargoToml },
							{
								filename: ".github/workflows/release-native.yml",
								status: "modified",
								patch: pureWorkflow,
							},
							{ filename: "crates/Cargo.lock", status: "modified", patch: depBumpCargoLock },
							{ filename: "native/macos/Sources/Hud.swift", status: "modified", patch: undefined },
						],
					}),
					{ status: 200 },
				),
		});

		const changed = await plugin.compareCommitsChangedFiles(
			"getopenscreen/openscreen",
			"abc111",
			"def222",
			{ prevTag, nextTag },
		);
		expect(changed).toEqual(["crates/Cargo.lock", "native/macos/Sources/Hud.swift"]);
	});

	it("ignores non-terminal CI webhooks and draft releases when computing shouldSyncRepo", () => {
		const plugin = new GitHubHostPlugin({ token: "ghp_test_token" });
		const repo = { full_name: "getopenscreen/openscreen" };

		expect(
			plugin.parseWebhookEvent("check_run", {
				action: "in_progress",
				repository: repo,
				check_run: { head_sha: "abc", conclusion: null },
			}).shouldSyncRepo,
		).toBe(false);
		expect(
			plugin.parseWebhookEvent("workflow_run", {
				action: "queued",
				repository: repo,
				workflow_run: { head_branch: "main", head_sha: "abc", conclusion: null },
			}).shouldSyncRepo,
		).toBe(false);
		expect(
			plugin.parseWebhookEvent("workflow_run", {
				action: "completed",
				repository: repo,
				workflow_run: { head_branch: "main", head_sha: "abc", conclusion: "success" },
			}).shouldSyncRepo,
		).toBe(true);
		expect(
			plugin.parseWebhookEvent("status", {
				repository: repo,
				sha: "abc",
				state: "pending",
			}).shouldSyncRepo,
		).toBe(false);
		expect(
			plugin.parseWebhookEvent("release", {
				action: "created",
				repository: repo,
				release: { tag_name: "v3.0.0-rc.8" },
			}).shouldSyncRepo,
		).toBe(false);
		expect(
			plugin.parseWebhookEvent("release", {
				action: "published",
				repository: repo,
				release: { tag_name: "v3.0.0-rc.8" },
			}).shouldSyncRepo,
		).toBe(true);
	});
});
