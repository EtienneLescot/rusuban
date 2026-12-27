import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"@rusuban/protocol": path.resolve(import.meta.dirname, "../protocol/src/index.ts"),
		},
	},
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					ENVIRONMENT: "test",
					RUSUBAN_DOMAIN: "cloud.example.test",
					RUSUBAN_ZONE: "example.test",
					CF_ACCESS_AUD: "test-aud-tag",
					CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
					CF_ACCESS_CLIENT_ID: "test-client-id",
					CF_ACCESS_CLIENT_SECRET: "test-client-secret",
					GITHUB_WEBHOOK_SECRET: "test-github-webhook-secret",
					RUNNER_BOOTSTRAP_SECRET: "test-runner-bootstrap-secret",
					CI_AUTH_TOKEN: "test-ci-bearer-token",
					MCP_AUTH_SECRET: "test-mcp-hmac-secret-at-least-32-bytes-long",
				},
			},
		}),
	],
});
