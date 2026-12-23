import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { CloudEnv } from "../src/types/env.js";

const cloudEnv = env as unknown as CloudEnv;
const SHA_RC = "d".repeat(64);

const INIT_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL, default_branch TEXT NOT NULL DEFAULT 'main', config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS features (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, ref TEXT NOT NULL, title TEXT NOT NULL, tier INTEGER NOT NULL CHECK (tier IN (0, 1, 2)), phase TEXT NOT NULL CHECK (phase IN ('discovery', 'mockup', 'spec', 'dev', 'ci', 'qa_critical', 'rc', 'delivered')), owner_agent TEXT NOT NULL, branch TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', gates_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, ref))`,
	`CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, feature_ref TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('brief', 'mockup', 'waiver', 'rule', 'spec')), title TEXT NOT NULL, context TEXT NOT NULL, author_agent TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'replaced')), options_json TEXT NOT NULL DEFAULT '[]', preview_meta TEXT, answer_decision TEXT CHECK (answer_decision IN ('approve', 'reject', 'custom')), answer_option_id TEXT, answer_note TEXT, answered_by TEXT, answered_at TEXT, created_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS runners (id TEXT PRIMARY KEY, name TEXT NOT NULL, os TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')), os_version TEXT NOT NULL DEFAULT '', arch TEXT NOT NULL, trust TEXT NOT NULL CHECK (trust IN ('dedicated-qa', 'ephemeral-vm', 'personal')), os_control TEXT NOT NULL CHECK (os_control IN ('root-daemon', 'standard')), status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'busy')), capabilities_json TEXT NOT NULL DEFAULT '[]', hardware TEXT NOT NULL DEFAULT '', tcc_ready INTEGER NOT NULL DEFAULT 0, token_hash TEXT NOT NULL, heartbeat_at TEXT NOT NULL, lease_json TEXT, vnc_url TEXT, created_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS enroll_tokens (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, os TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')), trust TEXT NOT NULL CHECK (trust IN ('dedicated-qa', 'ephemeral-vm', 'personal')), name TEXT, created_by TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, used_by_runner_id TEXT REFERENCES runners(id) ON DELETE SET NULL, created_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, feature_ref TEXT NOT NULL, runner_id TEXT REFERENCES runners(id) ON DELETE SET NULL, engine TEXT NOT NULL CHECK (engine IN ('acp', 'refract', 'e2e-computer-use', 'dev-probe', 'ci')), title TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'PASS', 'WARN', 'FAIL', 'cancelled')), satisfaction_score REAL, duration_sec REAL NOT NULL DEFAULT 0, summary_json TEXT NOT NULL DEFAULT '{}', started_at TEXT NOT NULL, finished_at TEXT)`,
	`CREATE TABLE IF NOT EXISTS holdout_scenarios (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, domain TEXT NOT NULL, title TEXT NOT NULL, priority TEXT NOT NULL CHECK (priority IN ('P0', 'P1', 'P2', 'P3')), gate TEXT NOT NULL CHECK (gate IN ('smoke-core', 'release-blocker', 'core', 'advisory')), mode TEXT NOT NULL CHECK (mode IN ('static', 'animated-sequence', 'measurement', 'human-only')), watch_paths_json TEXT NOT NULL DEFAULT '[]', platforms_json TEXT NOT NULL DEFAULT '[]', spec_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS evidence_bundles (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, scenario_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', feature_ref TEXT NOT NULL DEFAULT '', release_tag TEXT NOT NULL DEFAULT '', platform TEXT NOT NULL CHECK (platform IN ('macos', 'windows', 'linux')), runner_name TEXT NOT NULL DEFAULT '', engine TEXT NOT NULL CHECK (engine IN ('refract', 'e2e-computer-use', 'dev-probe', 'ci')), binary_sha256 TEXT NOT NULL, expected_sha256 TEXT NOT NULL DEFAULT '', sha256_verified INTEGER NOT NULL DEFAULT 0, artifacts_json TEXT NOT NULL DEFAULT '[]', mechanical_checks_json TEXT NOT NULL DEFAULT '[]', critical_review_json TEXT, created_at TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS rc_campaigns (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, tag TEXT NOT NULL, commit_sha TEXT NOT NULL, verdict TEXT NOT NULL CHECK (verdict IN ('PROMOTE_READY', 'BLOCKED_CUT_NEXT_RC', 'NEEDS_OWNER_DECISION')), blocking_reasons_json TEXT NOT NULL DEFAULT '[]', github_issue_number INTEGER, github_issue_url TEXT, expected_sha256_json TEXT NOT NULL DEFAULT '{}', counts_json TEXT NOT NULL DEFAULT '{}', matrix_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project_id, tag))`,
	`CREATE TABLE IF NOT EXISTS waivers (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, release_tag TEXT NOT NULL, scenario_id TEXT NOT NULL, platform TEXT NOT NULL CHECK (platform IN ('macos', 'windows', 'linux')), reason TEXT NOT NULL, granted_by TEXT NOT NULL, granted_at TEXT NOT NULL, expires_at TEXT)`,
	`CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, project_id TEXT, actor TEXT NOT NULL, actor_role TEXT NOT NULL, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)`,
];

describe("D1 Schema & End-to-End CI/Human REST API", () => {
	it("provisions all 11 D1 tables and runs CI + human waiver + card answer + audit log lifecycle", async () => {
		for (const sql of INIT_STATEMENTS) {
			await cloudEnv.DB.prepare(sql).run();
		}
		const tablesRes = await cloudEnv.DB.prepare(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
		).all<{ name: string }>();
		const tableNames = tablesRes.results.map((r) => r.name);
		expect(tableNames).toEqual(
			expect.arrayContaining([
				"projects",
				"features",
				"cards",
				"runners",
				"enroll_tokens",
				"runs",
				"holdout_scenarios",
				"evidence_bundles",
				"rc_campaigns",
				"waivers",
				"audit_log",
			]),
		);

		const proj = cloudEnv.PROJECT_DO.getByName("demo-app");
		await proj.initProject({
			id: "demo-app",
			name: "DemoApp",
			repo: "acme/demo-app",
		});
		await proj.upsertHoldoutScenario({
			id: "sc-p1-export",
			domain: "export",
			title: "Export audio sync",
			priority: "P1",
			gate: "core",
			mode: "animated-sequence",
			watchPaths: ["crates/**"],
			platforms: ["macos"],
		});

		const ciHeaders = {
			"Content-Type": "application/json",
			Authorization: `Bearer ${cloudEnv.CI_AUTH_TOKEN ?? ""}`,
		};
		const humanHeaders = {
			"Content-Type": "application/json",
			"CF-Access-Client-Id": cloudEnv.CF_ACCESS_CLIENT_ID ?? "",
			"CF-Access-Client-Secret": cloudEnv.CF_ACCESS_CLIENT_SECRET ?? "",
		};

		// 1. CI mints signed upload URLs and submits failing evidence
		const urlRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/evidence/upload-urls",
			{
				method: "POST",
				headers: ciHeaders,
				body: JSON.stringify({
					bundleId: "bundle-rest-1",
					files: [{ filename: "export.mp4", contentType: "video/mp4" }],
				}),
			},
		);
		expect(urlRes.status).toBe(200);
		const urlJson = (await urlRes.json()) as {
			uploads: Array<{ uploadUrl: string; r2Key: string }>;
		};
		expect(urlJson.uploads[0]?.r2Key).toBe("evidence/demo-app/bundle-rest-1/export.mp4");

		const evRes = await SELF.fetch("https://cloud.example.test/api/v1/projects/demo-app/evidence", {
			method: "POST",
			headers: ciHeaders,
			body: JSON.stringify({
				id: "bundle-rest-1",
				scenarioId: "sc-p1-export",
				title: "Export audio sync",
				releaseTag: "v2.6.0-rc.4",
				platform: "macos",
				engine: "refract",
				binarySha256: SHA_RC,
				expectedSha256: SHA_RC,
				passed: false,
				durationSec: 6.2,
			}),
		});
		expect(evRes.status).toBe(201);

		// 2. CI starts RC campaign -> BLOCKED_CUT_NEXT_RC
		const campRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/rc/campaigns",
			{
				method: "POST",
				headers: ciHeaders,
				body: JSON.stringify({
					tag: "v2.6.0-rc.4",
					commitSha: "abcdef12",
					expectedSha256: { macos: SHA_RC },
				}),
			},
		);
		expect(campRes.status).toBe(201);
		expect(await campRes.json()).toMatchObject({ verdict: "BLOCKED_CUT_NEXT_RC" });

		// 3. Human grants waiver on P1 core scenario -> PROMOTE_READY
		const waiverRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/releases/v2.6.0-rc.4/waivers",
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({
					scenarioId: "sc-p1-export",
					platform: "macos",
					reason: "Known non-blocking audio jitter in CI VM",
				}),
			},
		);
		expect(waiverRes.status).toBe(201);

		const gateRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/releases/v2.6.0-rc.4/gate",
			{ headers: humanHeaders },
		);
		expect(gateRes.status).toBe(200);
		expect(await gateRes.json()).toMatchObject({ verdict: "PROMOTE_READY" });

		// 3b. Reject invalid expiresAt (400) and P0 waiver attempts (400)
		await proj.upsertHoldoutScenario({
			id: "sc-p0-blocker",
			domain: "core",
			title: "Smoke launch",
			priority: "P0",
			gate: "smoke-core",
			mode: "static",
			watchPaths: ["src/**"],
			platforms: ["macos"],
		});
		const badExpiryRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/releases/v2.6.0-rc.4/waivers",
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({
					scenarioId: "sc-p1-export",
					platform: "macos",
					reason: "Test",
					expiresAt: "not-an-iso-date",
				}),
			},
		);
		expect(badExpiryRes.status).toBe(400);

		const p0WaiverRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/releases/v2.6.0-rc.4/waivers",
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({
					scenarioId: "sc-p0-blocker",
					platform: "macos",
					reason: "Try waiving P0",
				}),
			},
		);
		expect(p0WaiverRes.status).toBe(400);

		// 4. Human answers decision card + records audit log in D1
		const card = await proj.createDecisionCard({
			kind: "spec",
			featureRef: "#10",
			title: "Approve spec",
			context: "Spec ready",
			authorAgent: "discovery",
			options: [{ id: "ok", label: "Approve", effect: "Advance" }],
		});
		const ansRes = await SELF.fetch(
			`https://cloud.example.test/api/v1/cards/${card.id}/answer?project=demo-app`,
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({ decision: "approve", optionId: "ok", note: "Ship it" }),
			},
		);
		expect(ansRes.status).toBe(200);
		expect(await ansRes.json()).toMatchObject({
			ok: true,
			card: { status: "approved", answerNote: "Ship it" },
		});

		const auditRes = await cloudEnv.DB.prepare(
			"SELECT action, target_id FROM audit_log ORDER BY created_at DESC",
		).all<{ action: string; target_id: string }>();
		expect(auditRes.results.map((r) => r.action)).toEqual(
			expect.arrayContaining(["waiver.grant", "card.answer"]),
		);

		// 5. Project registration, intention creation, RC cut, and grouped 3-OS live overview
		const regRes = await SELF.fetch("https://cloud.example.test/api/v1/projects", {
			method: "POST",
			headers: humanHeaders,
			body: JSON.stringify({
				id: "demo-app",
				name: "DemoApp",
				repo: "acme/demo-app",
				defaultBranch: "main",
			}),
		});
		expect(regRes.status).toBe(201);

		const featRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/features",
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({
					ref: "#10",
					title: "Export audio sync",
					tier: 2,
					branch: "feat/audio-sync",
					summary: "Keep audio aligned across 3 OSes",
				}),
			},
		);
		expect(featRes.status).toBe(201);

		// Submit a 2nd platform screenshot bundle for the same scenario to verify 3-OS grouping
		const winShotRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/evidence",
			{
				method: "POST",
				headers: ciHeaders,
				body: JSON.stringify({
					id: "bundle-rest-win-1",
					scenarioId: "sc-p1-export",
					title: "Export audio sync",
					featureRef: "#10",
					releaseTag: "v2.6.0-rc.4",
					platform: "windows",
					runnerName: "win-qa",
					engine: "e2e-computer-use",
					binarySha256: SHA_RC,
					expectedSha256: SHA_RC,
					passed: true,
					durationSec: 1.5,
					artifacts: [
						{
							kind: "screenshot",
							label: "Desktop Windows",
							r2Key: "evidence/demo-app/bundle-rest-win-1/shot.png",
							mediaUrl: "/api/v1/evidence/media/evidence/demo-app/bundle-rest-win-1/shot.png",
						},
					],
				}),
			},
		);
		expect(winShotRes.status).toBe(201);

		const cutRes = await SELF.fetch("https://cloud.example.test/api/v1/projects/demo-app/rc/cut", {
			method: "POST",
			headers: humanHeaders,
			body: JSON.stringify({
				tag: "v2.6.0-rc.5",
				prevTag: "v2.6.0-rc.4",
				bump: "patch",
				dispatchWorkflow: false,
			}),
		});
		expect(cutRes.status).toBe(201);
		const cutJson = (await cutRes.json()) as {
			githubWorkflowUrl: string;
			promoteWorkflowUrl: string;
			campaign: { tag: string };
		};
		expect(cutJson.campaign.tag).toBe("v2.6.0-rc.5");
		expect(cutJson.githubWorkflowUrl).toBe(
			"https://github.com/acme/demo-app/actions/workflows/prerelease.yml",
		);
		expect(cutJson.promoteWorkflowUrl).toBe(
			"https://github.com/acme/demo-app/actions/workflows/promote.yml",
		);

		const overviewRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/dashboard/overview?project=demo-app&release=v2.6.0-rc.4",
			{ headers: humanHeaders },
		);
		expect(overviewRes.status).toBe(200);
		const ov = (await overviewRes.json()) as {
			projects: Array<{ id: string }>;
			features: Array<{ ref: string; gates: unknown[] }>;
			evidenceBundles: Array<{
				id: string;
				sourceBundleIds: string[];
				platforms: {
					macos: { hasEvidence: boolean };
					linux: { hasEvidence: boolean };
					windows: { hasEvidence: boolean; screenshots: Array<{ url: string }> };
				};
			}>;
			e2eRuns: Array<{ id: string; platform: string }>;
			refract: { states: Array<{ id: string }> };
		};
		expect(ov.projects.map((p) => p.id)).toContain("demo-app");
		expect(ov.features.some((f) => f.ref === "#10")).toBe(true);
		expect(ov.evidenceBundles).toHaveLength(1);
		expect(ov.evidenceBundles[0]?.platforms.macos.hasEvidence).toBe(true);
		expect(ov.evidenceBundles[0]?.platforms.windows.hasEvidence).toBe(true);
		expect(ov.evidenceBundles[0]?.platforms.linux.hasEvidence).toBe(false);
		expect(ov.evidenceBundles[0]?.platforms.windows.screenshots).toHaveLength(1);
		expect(ov.e2eRuns.some((r) => r.id === "bundle-rest-win-1")).toBe(true);
		expect(ov.refract.states.some((s) => s.id === "sc-p1-export")).toBe(true);

		// 6. Merge Switch (human-only FR-091) & local judgment.json import
		const switchRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/merge-switch",
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({ armed: true }),
			},
		);
		expect(switchRes.status).toBe(200);
		expect(await switchRes.json()).toMatchObject({ ok: true, mergeSwitch: { armed: true } });

		const importRes = await SELF.fetch(
			"https://cloud.example.test/api/v1/projects/demo-app/import-judgments",
			{
				method: "POST",
				headers: humanHeaders,
				body: JSON.stringify({
					items: {
						"acme/demo-app#42": {
							label: "Fix compositor frame drop",
							kind: "bug",
							owner: "agent",
							next: "Merges once proof passes",
							priority: "P0",
							pr: { head: SHA_RC, auto: true, why: "Small bug fix" },
						},
					},
				}),
			},
		);
		expect(importRes.status).toBe(200);
		expect(await importRes.json()).toMatchObject({ ok: true, importedItems: 1 });
	});
});
