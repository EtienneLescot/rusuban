import { type ApiAppOptions, createApiApp } from "./api/app.js";
import { FleetCoordinatorDO } from "./durable-objects/fleet-coordinator.js";
import { ProjectDO } from "./durable-objects/project.js";
import { RunDO } from "./durable-objects/run.js";
import { createGitHubPluginFromEnv, syncProjectWithGitHub } from "./lib/github-runtime.js";
import { listRegisteredProjects } from "./lib/projects-store.js";
import { handleMcpRequest } from "./mcp/server.js";
import { authenticateHumanOrCiRequest, authenticateMcpRequest } from "./middleware/auth.js";
import type { CloudEnv } from "./types/env.js";

export { FleetCoordinatorDO, ProjectDO, RunDO };

export function createCloudWorker(options: ApiAppOptions = {}): ExportedHandler<CloudEnv> {
	const apiApp = createApiApp(options);

	return {
		async fetch(request: Request, env: CloudEnv, ctx: ExecutionContext): Promise<Response> {
			try {
				const url = new URL(request.url);

				// 1. Outbound Runner WebSocket Hibernation endpoint
				if (url.pathname === "/ws/runner") {
					return env.FLEET_COORDINATOR.getByName("global").fetch(request);
				}

				// 2. Live Run WebSocket streaming endpoint (authenticated)
				if (url.pathname.startsWith("/ws/runs/")) {
					const principal = await authenticateHumanOrCiRequest(request, env, options.jwksFetcher);
					if (!principal) {
						return Response.json({ error: "Authentication required" }, { status: 401 });
					}
					const runId = decodeURIComponent(url.pathname.slice("/ws/runs/".length));
					if (!runId) {
						return Response.json({ error: "Missing runId" }, { status: 400 });
					}
					return env.RUN_DO.getByName(runId).fetch(request);
				}

				// 3. Remote Streamable HTTP MCP endpoint
				if (url.pathname === "/mcp") {
					if (request.method === "OPTIONS") {
						return new Response(null, {
							status: 204,
							headers: {
								"Access-Control-Allow-Origin": "*",
								"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
								"Access-Control-Allow-Headers":
									"Content-Type, Authorization, X-Rusuban-Role, mcp-session-id, mcp-protocol-version",
							},
						});
					}
					const principal = await authenticateMcpRequest(request, env, options.jwksFetcher);
					if (!principal) {
						return Response.json(
							{
								error: "MCP authentication required (signed MCP bearer token or Cloudflare Access)",
							},
							{ status: 401 },
						);
					}
					return handleMcpRequest(request, env, ctx, principal);
				}

				// 4. OpenAPI 3.1 REST API
				if (url.pathname.startsWith("/api/") || url.pathname === "/openapi.json") {
					return apiApp.fetch(request, env, ctx);
				}

				// 5. Workers Static Assets (`../web/dist` SPA)
				if (env.ASSETS) {
					return env.ASSETS.fetch(request);
				}

				return Response.json({ error: "Not Found" }, { status: 404 });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				console.error(
					JSON.stringify({
						message: "worker unhandled error",
						error: message,
						path: new URL(request.url).pathname,
					}),
				);
				return Response.json({ error: "Internal server error" }, { status: 500 });
			}
		},

		async scheduled(_controller: ScheduledController, env: CloudEnv): Promise<void> {
			const plugin = createGitHubPluginFromEnv(env);
			if (plugin.auth.mode === "unconfigured") return;
			const projects = await listRegisteredProjects(env);
			for (const p of projects) {
				if (!p.repo || !/^[^/\s]+\/[^/\s]+$/.test(p.repo)) continue;
				try {
					await syncProjectWithGitHub(env, p.id, plugin);
				} catch (err) {
					console.error(
						JSON.stringify({
							message: "scheduled project sync error",
							projectId: p.id,
							error: err instanceof Error ? err.message : String(err),
						}),
					);
				}
			}
		},
	};
}

export default createCloudWorker();
