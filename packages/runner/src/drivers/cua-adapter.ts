import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecFn } from "../capabilities.js";
import { defaultExec } from "../capabilities.js";
import type { DesktopRpcMethod } from "../protocol-bridge.js";
import {
	type DesktopDriver,
	type DesktopToolResult,
	type DragTrajectoryArgs,
	interpolateTrajectory,
} from "./types.js";

export interface CuaDriverOptions {
	cuaBin?: string;
	session?: string;
	exec?: ExecFn;
}

const DESKTOP_TARGET = { kind: "desktop", display_id: "primary" } as const;

/**
 * Adapter for TryCUA (`cua-driver` >= 0.73 / 0.84+) CLI when installed on the QA machine.
 * Invokes `cua-driver call <tool> <json>` so screenshots, timed `drag` / `scrub` trajectories,
 * `run_steps`, accessibility tree snapshots, and native ScreenCaptureKit/FFmpeg recordings work
 * identically across macOS, Linux, and Windows.
 */
export class CuaDriverAdapter implements DesktopDriver {
	readonly backendName = "cua-driver";
	private readonly cuaBin: string;
	private readonly session: string;
	private readonly exec: ExecFn;

	constructor(options: CuaDriverOptions = {}) {
		this.cuaBin = options.cuaBin ?? "cua-driver";
		this.session = options.session ?? "rusuban-qa";
		this.exec = options.exec ?? defaultExec;
	}

	private async runCua(args: string[], timeoutMs = 25_000): Promise<string> {
		const res = await this.exec(this.cuaBin, args, { timeoutMs });
		if (res.code !== 0) {
			throw new Error(`cua-driver ${args[0] ?? ""} failed: ${res.stderr || res.stdout}`);
		}
		return res.stdout.trim();
	}

	private async callTool(
		toolName: string,
		payload: Record<string, unknown>,
		extraArgs: string[] = [],
		timeoutMs = 25_000,
	): Promise<string> {
		return this.runCua(["call", toolName, JSON.stringify(payload), ...extraArgs], timeoutMs);
	}

	async call(
		action: DesktopRpcMethod,
		args: Record<string, unknown> = {},
	): Promise<DesktopToolResult> {
		switch (action) {
			case "doctor": {
				const version = await this.runCua(["--version"]);
				let permissions: Record<string, unknown> | undefined;
				if (process.platform === "darwin") {
					const permRes = await this.exec(this.cuaBin, ["permissions", "status", "--json"], {
						timeoutMs: 8_000,
					});
					if (permRes.code === 0 && permRes.stdout.trim()) {
						try {
							permissions = JSON.parse(permRes.stdout) as Record<string, unknown>;
						} catch {
							// ignore non-json permission status
						}
					}
				}
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								backend: "cua-driver",
								version,
								...(permissions
									? {
											screenRecording: Boolean(permissions.screen_recording),
											accessibility: Boolean(permissions.accessibility),
											permissions,
										}
									: {}),
							}),
						},
					],
				};
			}
			case "screenshot": {
				const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rusuban-cua-shot-"));
				const outPath = path.join(tmpDir, "desktop.png");
				try {
					const payload: Record<string, unknown> = {
						session: this.session,
						screenshot_out_file: outPath,
					};
					if (typeof args.max_width === "number" && args.max_width > 0) {
						payload.max_image_dimension = Math.round(args.max_width);
					}
					const meta = await this.callTool("get_desktop_state", payload);
					const pngBytes = await fsp.readFile(outPath);
					return {
						content: [
							{ type: "text", text: meta || "Captured via cua-driver" },
							{ type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
						],
					};
				} finally {
					await fsp.rm(tmpDir, { recursive: true, force: true });
				}
			}
			case "list_windows": {
				const out = await this.callTool("list_windows", {
					on_screen_only: args.on_screen_only !== false,
					session: this.session,
				});
				return { content: [{ type: "text", text: out }] };
			}
			case "activate_window": {
				const payload: Record<string, unknown> = { session: this.session };
				if (typeof args.pid === "number") payload.pid = args.pid;
				if (typeof args.window_id === "number") payload.window_id = args.window_id;
				const out = await this.callTool("bring_to_front", payload);
				return { content: [{ type: "text", text: out || "OK" }] };
			}
			case "launch_app": {
				const payload: Record<string, unknown> = { session: this.session };
				if (typeof args.bundle_id === "string") payload.bundle_id = args.bundle_id;
				if (typeof args.app === "string") payload.app = args.app;
				if (typeof args.bundle_path === "string" && !payload.app) payload.app = args.bundle_path;
				const out = await this.callTool("launch_app", payload);
				return { content: [{ type: "text", text: out || "OK" }] };
			}
			case "click": {
				const button = typeof args.button === "string" ? args.button : "left";
				const tool = button === "right" ? "right_click" : "click";
				const payload: Record<string, unknown> = {
					target: DESKTOP_TARGET,
					session: this.session,
				};
				if (typeof args.element_token === "string") {
					payload.element_token = args.element_token;
				} else {
					payload.x = Math.round(Number(args.x));
					payload.y = Math.round(Number(args.y));
				}
				if (tool === "click" && button !== "left") {
					payload.button = button;
				}
				if (typeof args.click_count === "number" && args.click_count > 1) {
					payload.count = Math.round(args.click_count);
				}
				await this.callTool(tool, payload);
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "drag": {
				await this.callTool("drag", {
					target: DESKTOP_TARGET,
					session: this.session,
					from_x: Math.round(Number(args.start_x ?? args.from_x)),
					from_y: Math.round(Number(args.start_y ?? args.from_y)),
					to_x: Math.round(Number(args.end_x ?? args.to_x)),
					to_y: Math.round(Number(args.end_y ?? args.to_y)),
					steps: typeof args.steps === "number" ? Math.round(args.steps) : 20,
					duration_ms: typeof args.duration_ms === "number" ? Math.round(args.duration_ms) : 350,
				});
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "drag_trajectory":
			case "scrub": {
				const trajArgs = args as unknown as DragTrajectoryArgs;
				if (!Array.isArray(trajArgs.points) || trajArgs.points.length <= 2) {
					const pts = interpolateTrajectory(trajArgs);
					const first = pts[0];
					const last = pts[pts.length - 1];
					if (!first || !last) {
						throw new Error("Empty trajectory");
					}
					const durationMs =
						typeof trajArgs.duration_ms === "number"
							? Math.round(trajArgs.duration_ms)
							: Math.max(
									100,
									pts.reduce((acc, p) => acc + p.delayMs, 0),
								);
					await this.callTool(
						"drag",
						{
							target: DESKTOP_TARGET,
							session: this.session,
							from_x: first.x,
							from_y: first.y,
							to_x: last.x,
							to_y: last.y,
							steps: Math.max(2, pts.length - 1),
							duration_ms: durationMs,
						},
						[],
						Math.max(25_000, durationMs + 10_000),
					);
					return {
						content: [
							{
								type: "text",
								text: `cua-driver drag trajectory complete (${pts.length} waypoints)`,
							},
						],
					};
				}

				const waypoints = interpolateTrajectory(trajArgs);
				const steps: Array<{ tool: string; args: Record<string, unknown> }> = [];
				for (let i = 0; i < waypoints.length - 1; i++) {
					const a = waypoints[i];
					const b = waypoints[i + 1];
					if (!a || !b) continue;
					steps.push({
						tool: "drag",
						args: {
							target: DESKTOP_TARGET,
							from_x: a.x,
							from_y: a.y,
							to_x: b.x,
							to_y: b.y,
							steps: 6,
							duration_ms: Math.max(20, b.delayMs || 80),
						},
					});
				}
				await this.callTool(
					"run_steps",
					{
						session: this.session,
						steps,
					},
					[],
					35_000,
				);
				return {
					content: [
						{
							type: "text",
							text: `cua-driver run_steps trajectory complete (${waypoints.length} waypoints)`,
						},
					],
				};
			}
			case "scroll": {
				const dir = String(args.direction ?? "down");
				const amount = Math.max(1, Math.round(Number(args.pages ?? args.amount ?? 1) * 5));
				await this.callTool("scroll", {
					target: DESKTOP_TARGET,
					session: this.session,
					direction: dir,
					amount,
				});
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "press_key": {
				await this.callTool("press_key", {
					target: DESKTOP_TARGET,
					session: this.session,
					key: String(args.key ?? ""),
				});
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "type_text": {
				await this.callTool("type_text", {
					target: DESKTOP_TARGET,
					session: this.session,
					text: String(args.text ?? ""),
				});
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "record_start": {
				const outDir = String(
					args.output_dir ?? path.join(os.tmpdir(), `rusuban-cua-rec-${Date.now()}`),
				);
				const out = await this.callTool("start_recording", {
					session: this.session,
					output_dir: outDir,
					record_video: true,
					include_accessibility_tree: args.include_accessibility_tree === true,
				});
				return {
					content: [{ type: "text", text: out || JSON.stringify({ outputDir: outDir }) }],
				};
			}
			case "record_stop": {
				const out = await this.callTool("stop_recording", {
					session: this.session,
				});
				return { content: [{ type: "text", text: out || "OK" }] };
			}
			default:
				throw new Error(`cua-driver adapter does not support action "${action}".`);
		}
	}

	async close(): Promise<void> {
		// stateless CLI invocations against the persistent cua-driver daemon
	}
}
