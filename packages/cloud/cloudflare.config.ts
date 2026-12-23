import { bindings, defineConfig, exports } from "cf/config";

const customDomain = process.env.RUSUBAN_DOMAIN;
const zoneName = process.env.RUSUBAN_ZONE;

/**
 * Cloudflare Workers configuration for `@rusuban/cloud`.
 * Account ID, custom domain, and secrets are driven purely by environment variables / `cf secret`.
 * Static SPA assets built by `@rusuban/web` (`../web/dist`) are deployed via `cf deploy ../web/dist`.
 */
export default defineConfig({
	...(process.env.CLOUDFLARE_ACCOUNT_ID ? { accountId: process.env.CLOUDFLARE_ACCOUNT_ID } : {}),
	worker: {
		name: "rusuban-cloud",
		compatibilityDate: "2026-12-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "./src/index.ts",
		...(customDomain ? { domains: [customDomain] } : {}),
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/api/*", "/mcp", "/ws/*", "/openapi.json"],
		},
		exports: {
			FleetCoordinatorDO: exports.durableObject({ storage: "sqlite" }),
			ProjectDO: exports.durableObject({ storage: "sqlite" }),
			RunDO: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			FLEET_COORDINATOR: bindings.durableObject({
				worker: "rusuban-cloud",
				exportName: "FleetCoordinatorDO",
			}),
			PROJECT_DO: bindings.durableObject({
				worker: "rusuban-cloud",
				exportName: "ProjectDO",
			}),
			RUN_DO: bindings.durableObject({
				worker: "rusuban-cloud",
				exportName: "RunDO",
			}),
			DB: bindings.d1({ name: "rusuban-db" }),
			EVIDENCE_BUCKET: bindings.r2({ name: "rusuban-evidence" }),
			ASSETS: bindings.assets(),
			ENVIRONMENT: bindings.text("production"),
			RUSUBAN_DOMAIN: bindings.text(customDomain ?? "localhost"),
			RUSUBAN_ZONE: bindings.text(zoneName ?? "local"),
			CF_ACCESS_AUD: bindings.secret(),
			CF_ACCESS_TEAM_DOMAIN: bindings.secret(),
			CF_ACCESS_CLIENT_ID: bindings.secret(),
			CF_ACCESS_CLIENT_SECRET: bindings.secret(),
			GITHUB_WEBHOOK_SECRET: bindings.secret(),
			RUNNER_BOOTSTRAP_SECRET: bindings.secret(),
			CI_AUTH_TOKEN: bindings.secret(),
			MCP_AUTH_SECRET: bindings.secret(),
		},
	},
});
