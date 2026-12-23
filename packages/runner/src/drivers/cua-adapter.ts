import type { ExecFn } from "../capabilities.js";
import { defaultExec } from "../capabilities.js";
import type { DesktopRpcMethod } from "../protocol-bridge.js";
import {
	type DesktopDriver,
	type DesktopToolResult,
	type DragTrajectoryArgs,
	interpolateTrajectory,
} from "./types.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface CuaDriverOptions {
	cuaBin?: string;
	exec?: ExecFn;
}

/**
 * Adapter for TryCUA (`cua-driver`) CLI when installed on the QA machine.
 * Translates unified Rusuban desktop actions (including multi-point timed
 * `drag_trajectory` / `scrub`) into `cua-driver` invocations.
 */
export class CuaDriverAdapter implements DesktopDriver {
	readonly backendName = "cua-driver";
	private readonly cuaBin: string;
	private readonly exec: ExecFn;

	constructor(options: CuaDriverOptions = {}) {
		this.cuaBin = options.cuaBin ?? "cua-driver";
		this.exec = options.exec ?? defaultExec;
	}

	private async runCua(args: string[]): Promise<string> {
		const res = await this.exec(this.cuaBin, args, { timeoutMs: 20_000 });
		if (res.code !== 0) {
			throw new Error(`cua-driver ${args[0] ?? ""} failed: ${res.stderr || res.stdout}`);
		}
		return res.stdout.trim();
	}

	async call(
		action: DesktopRpcMethod,
		args: Record<string, unknown> = {},
	): Promise<DesktopToolResult> {
		switch (action) {
			case "doctor": {
				const out = await this.runCua(["--version"]);
				return {
					content: [
						{ type: "text", text: JSON.stringify({ backend: "cua-driver", version: out }) },
					],
				};
			}
			case "screenshot": {
				const out = await this.runCua(["screenshot", "--format", "base64"]);
				return {
					content: [
						{ type: "text", text: "Captured via cua-driver" },
						{ type: "image", mimeType: "image/png", data: out },
					],
				};
			}
			case "click": {
				const x = String(Math.round(Number(args.x)));
				const y = String(Math.round(Number(args.y)));
				const button = typeof args.button === "string" ? args.button : "left";
				await this.runCua(["click", x, y, "--button", button]);
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "drag": {
				await this.runCua([
					"drag",
					String(Math.round(Number(args.start_x))),
					String(Math.round(Number(args.start_y))),
					String(Math.round(Number(args.end_x))),
					String(Math.round(Number(args.end_y))),
				]);
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "drag_trajectory":
			case "scrub": {
				const waypoints = interpolateTrajectory(args as unknown as DragTrajectoryArgs);
				const first = waypoints[0];
				const last = waypoints[waypoints.length - 1];
				if (!first || !last) {
					throw new Error("Empty trajectory");
				}
				await this.runCua(["move", String(first.x), String(first.y)]);
				await this.runCua(["mouse-down", "left"]);
				try {
					for (const pt of waypoints.slice(1)) {
						if (pt.delayMs > 0) await sleep(pt.delayMs);
						await this.runCua(["move", String(pt.x), String(pt.y)]);
					}
				} finally {
					await this.runCua(["mouse-up", "left"]);
				}
				return {
					content: [
						{
							type: "text",
							text: `cua-driver trajectory complete (${waypoints.length} waypoints)`,
						},
					],
				};
			}
			case "scroll": {
				const dir = String(args.direction ?? "down");
				const pages = String(args.pages ?? 1);
				await this.runCua(["scroll", dir, pages]);
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "press_key": {
				await this.runCua(["key", String(args.key ?? "")]);
				return { content: [{ type: "text", text: "OK" }] };
			}
			case "type_text": {
				await this.runCua(["type", String(args.text ?? "")]);
				return { content: [{ type: "text", text: "OK" }] };
			}
			default:
				throw new Error(`cua-driver adapter does not support action "${action}".`);
		}
	}

	async close(): Promise<void> {
		// stateless CLI invocations
	}
}
