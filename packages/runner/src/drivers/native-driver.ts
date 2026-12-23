import { type ChildProcess, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { ExecFn } from "../capabilities.js";
import { defaultExec, mapNodePlatform } from "../capabilities.js";
import type { DesktopRpcMethod, RunnerOs } from "../protocol-bridge.js";
import { VideoRecorderManager } from "../video-analyzer.js";
import {
	type DesktopDriver,
	type DesktopToolResult,
	type DragTrajectoryArgs,
	interpolateTrajectory,
} from "./types.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface NativeDriverOptions {
	os?: RunnerOs;
	macosGuiBinary?: string;
	macosGuiSocket?: string;
	exec?: ExecFn;
	recorder?: VideoRecorderManager;
}

export interface MacosDesktopRpcTransport {
	callTool(name: string, args: Record<string, unknown>): Promise<DesktopToolResult>;
	close(): Promise<void>;
}

/**
 * Extracts the `.app` bundle path when a macOS helper path points to an app bundle
 * or an executable inside `<App>.app/Contents/MacOS/...`.
 */
export function resolveMacosAppBundlePath(binaryOrAppPath: string): string | null {
	const normalized = binaryOrAppPath.replace(/\/+$/, "");
	if (normalized.endsWith(".app")) {
		return normalized;
	}
	const marker = ".app/";
	const idx = normalized.indexOf(marker);
	if (idx > 0) {
		return normalized.slice(0, idx + 4);
	}
	return null;
}

/**
 * Connects over a Unix domain socket to the dedicated `org.rusuban.desktop-qa`
 * Aqua LaunchAgent so macOS attributes TCC permissions (Accessibility & Screen Recording)
 * to `org.rusuban.runner.gui` instead of the parent `node` process.
 */
export class UnixSocketJsonRpcHelper implements MacosDesktopRpcTransport {
	private nextId = 0;

	constructor(private readonly socketPath: string) {}

	async callTool(name: string, args: Record<string, unknown>): Promise<DesktopToolResult> {
		const id = ++this.nextId;
		const payload = `${JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name, arguments: args },
		})}\n`;

		return new Promise<DesktopToolResult>((resolve, reject) => {
			let settled = false;
			const socket = net.createConnection(this.socketPath);
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				socket.destroy();
				reject(new Error(`DesktopQA Unix socket timed out on ${name}`));
			}, 30_000);

			const finish = (err: Error | null, result?: DesktopToolResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				socket.end();
				if (err) {
					reject(err);
				} else if (result) {
					resolve(result);
				}
			};

			const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
			rl.on("line", (line) => {
				if (!line.trim()) return;
				try {
					const msg = JSON.parse(line) as {
						id?: number;
						result?: DesktopToolResult;
						error?: { message?: string };
					};
					if (msg.id !== id) return;
					if (msg.error) {
						finish(new Error(msg.error.message ?? "DesktopQA socket error"));
					} else if (msg.result) {
						finish(null, msg.result);
					}
				} catch {
					// ignore non-json lines
				}
			});

			socket.on("connect", () => {
				socket.write(payload);
			});
			socket.on("error", (err) => {
				finish(new Error(`DesktopQA Unix socket error (${this.socketPath}): ${err.message}`));
			});
			socket.on("close", () => {
				if (!settled) {
					finish(new Error(`DesktopQA Unix socket closed before replying to ${name}`));
				}
			});
		});
	}

	async close(): Promise<void> {}
}

/**
 * Fallback LaunchServices transport (`open -n -W -g -i <in> -o <out> <App>.app`)
 * used when running ad-hoc on macOS without the dedicated `org.rusuban.desktop-qa` socket daemon.
 * Avoids direct fork/exec from `node`, which causes macOS TCC to attribute permissions to `node`.
 */
export class LaunchServicesJsonRpcHelper implements MacosDesktopRpcTransport {
	private nextId = 0;

	constructor(
		private readonly appBundlePath: string,
		private readonly exec: ExecFn,
	) {}

	async callTool(name: string, args: Record<string, unknown>): Promise<DesktopToolResult> {
		const id = ++this.nextId;
		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rusuban-ls-rpc-"));
		const inFile = path.join(tmpDir, "req.jsonl");
		const outFile = path.join(tmpDir, "res.jsonl");
		try {
			await fsp.writeFile(
				inFile,
				`${JSON.stringify({
					jsonrpc: "2.0",
					id,
					method: "tools/call",
					params: { name, arguments: args },
				})}\n`,
				"utf8",
			);
			await fsp.writeFile(outFile, "", "utf8");
			const res = await this.exec(
				"/usr/bin/open",
				["-n", "-W", "-g", "-i", inFile, "-o", outFile, this.appBundlePath],
				{ timeoutMs: 30_000 },
			);
			if (res.code !== 0) {
				throw new Error(`LaunchServices open failed (${res.code}): ${res.stderr}`);
			}
			const raw = await fsp.readFile(outFile, "utf8");
			for (const line of raw.split(/\r?\n/)) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line) as {
						id?: number;
						result?: DesktopToolResult;
						error?: { message?: string };
					};
					if (msg.id !== id) continue;
					if (msg.error) {
						throw new Error(msg.error.message ?? "DesktopQA LaunchServices error");
					}
					if (msg.result) {
						return msg.result;
					}
				} catch (err) {
					if (err instanceof Error && err.message.startsWith("DesktopQA")) {
						throw err;
					}
				}
			}
			throw new Error(`DesktopQA LaunchServices returned no JSON-RPC response for ${name}`);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	}

	async close(): Promise<void> {}
}

class PersistentJsonRpcHelper implements MacosDesktopRpcTransport {
	private child: ChildProcess | null = null;
	private nextId = 0;
	private pending = new Map<
		number,
		{ resolve: (v: unknown) => void; reject: (err: Error) => void }
	>();

	constructor(
		private readonly command: string,
		private readonly args: string[],
	) {}

	private ensureStarted(): void {
		if (this.child && !this.child.killed && this.child.exitCode === null) return;
		const proc = spawn(this.command, this.args, {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this.child = proc;

		if (proc.stdout) {
			readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
				if (!line.trim()) return;
				try {
					const msg = JSON.parse(line) as {
						id?: number;
						result?: unknown;
						error?: { message?: string };
					};
					if (typeof msg.id !== "number") return;
					const entry = this.pending.get(msg.id);
					if (!entry) return;
					this.pending.delete(msg.id);
					if (msg.error) {
						entry.reject(new Error(msg.error.message ?? "Helper error"));
					} else {
						entry.resolve(msg.result);
					}
				} catch {
					// ignore non-json stdout
				}
			});
		}

		proc.on("exit", (code) => {
			this.child = null;
			for (const entry of this.pending.values()) {
				entry.reject(new Error(`Desktop helper exited with code ${String(code)}`));
			}
			this.pending.clear();
		});
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<DesktopToolResult> {
		this.ensureStarted();
		const proc = this.child;
		if (!proc?.stdin || proc.stdin.destroyed) {
			throw new Error("Desktop helper stdin unavailable");
		}
		const id = ++this.nextId;
		const result = await new Promise<DesktopToolResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Desktop helper timed out on ${name}`));
			}, 30_000);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v as DesktopToolResult);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			proc.stdin?.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id,
					method: "tools/call",
					params: { name, arguments: args },
				})}\n`,
			);
		});
		return result;
	}

	async close(): Promise<void> {
		if (this.child && !this.child.killed) {
			this.child.kill("SIGTERM");
			this.child = null;
		}
	}
}

export class NativeDesktopDriver implements DesktopDriver {
	readonly backendName: string;
	private readonly osName: RunnerOs;
	private readonly exec: ExecFn;
	private readonly recorder: VideoRecorderManager;
	private readonly macHelper: MacosDesktopRpcTransport | null;

	constructor(options: NativeDriverOptions = {}) {
		this.osName = options.os ?? mapNodePlatform();
		this.exec = options.exec ?? defaultExec;
		this.recorder = options.recorder ?? new VideoRecorderManager(undefined, this.exec);
		this.backendName = `native-${this.osName}`;

		if (this.osName === "macos") {
			if (options.macosGuiSocket) {
				this.macHelper = new UnixSocketJsonRpcHelper(options.macosGuiSocket);
			} else {
				const binary =
					options.macosGuiBinary ?? "/Applications/RusubanRunnerGUI.app/Contents/MacOS/DesktopQA";
				const appBundle = resolveMacosAppBundlePath(binary);
				this.macHelper = appBundle
					? new LaunchServicesJsonRpcHelper(appBundle, this.exec)
					: new PersistentJsonRpcHelper(binary, []);
			}
		} else {
			this.macHelper = null;
		}
	}

	async call(
		action: DesktopRpcMethod,
		args: Record<string, unknown> = {},
	): Promise<DesktopToolResult> {
		if (action === "record_start") {
			const recordingId = String(args.recording_id ?? `rec-${Date.now()}`);
			const outputPath = String(args.output_path ?? `/tmp/rusuban-${recordingId}.mp4`);
			const res = await this.recorder.start(recordingId, {
				outputPath,
				fps: typeof args.fps === "number" ? args.fps : 30,
				displayInput: typeof args.display_input === "string" ? args.display_input : undefined,
				os: this.osName,
			});
			return {
				content: [{ type: "text", text: JSON.stringify(res) }],
				structuredContent: res,
			};
		}

		if (action === "record_stop") {
			const res = await this.recorder.stop({
				recordingId: typeof args.recording_id === "string" ? args.recording_id : undefined,
				generateSheet: args.generate_sheet !== false,
				analyzeSsim: args.analyze_ssim !== false,
			});
			return {
				content: [{ type: "text", text: JSON.stringify(res) }],
				structuredContent: res as unknown as Record<string, unknown>,
			};
		}

		if (this.osName === "macos" && this.macHelper) {
			return this.macHelper.callTool(action, args);
		}

		if (this.osName === "linux") {
			return this.callLinux(action, args);
		}

		if (this.osName === "windows") {
			return this.callWindows(action, args);
		}

		throw new Error(`Unsupported OS for NativeDesktopDriver: ${this.osName}`);
	}

	private async callLinux(
		action: DesktopRpcMethod,
		args: Record<string, unknown>,
	): Promise<DesktopToolResult> {
		const isWayland = Boolean(process.env.WAYLAND_DISPLAY);
		if (action === "doctor") {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							os: "linux",
							displayServer: isWayland ? "wayland" : "x11",
							display: process.env.WAYLAND_DISPLAY ?? process.env.DISPLAY ?? null,
						}),
					},
				],
			};
		}

		if (action === "drag_trajectory" || action === "scrub") {
			const waypoints = interpolateTrajectory(args as unknown as DragTrajectoryArgs);
			const first = waypoints[0];
			const last = waypoints[waypoints.length - 1];
			if (!first || !last) throw new Error("Empty trajectory");
			if (isWayland) {
				await this.exec("ydotool", [
					"mousemove",
					"--absolute",
					"-x",
					String(first.x),
					"-y",
					String(first.y),
				]);
				await this.exec("ydotool", ["click", "0x40"]); // left down
				try {
					for (const pt of waypoints.slice(1)) {
						if (pt.delayMs > 0) await sleep(pt.delayMs);
						await this.exec("ydotool", [
							"mousemove",
							"--absolute",
							"-x",
							String(pt.x),
							"-y",
							String(pt.y),
						]);
					}
				} finally {
					await this.exec("ydotool", ["click", "0x80"]); // left up
				}
			} else {
				const cmds: string[] = ["mousemove", String(first.x), String(first.y), "mousedown", "1"];
				for (const pt of waypoints.slice(1)) {
					if (pt.delayMs > 0) {
						cmds.push("sleep", (pt.delayMs / 1000).toFixed(3));
					}
					cmds.push("mousemove", String(pt.x), String(pt.y));
				}
				try {
					await this.exec("xdotool", cmds, { timeoutMs: 35_000 });
				} finally {
					await this.exec("xdotool", ["mouseup", "1"]);
				}
			}
			return {
				content: [
					{ type: "text", text: `Linux trajectory complete (${waypoints.length} waypoints)` },
				],
			};
		}

		if (action === "click") {
			const x = String(Math.round(Number(args.x)));
			const y = String(Math.round(Number(args.y)));
			const btn = args.button === "right" ? "3" : args.button === "middle" ? "2" : "1";
			await this.exec("xdotool", ["mousemove", x, y, "click", btn]);
			return { content: [{ type: "text", text: "OK" }] };
		}

		if (action === "drag") {
			return this.callLinux("drag_trajectory", {
				start_x: args.start_x,
				start_y: args.start_y,
				end_x: args.end_x,
				end_y: args.end_y,
				steps: 12,
				duration_ms: 250,
			});
		}

		if (action === "press_key") {
			await this.exec("xdotool", ["key", String(args.key ?? "")]);
			return { content: [{ type: "text", text: "OK" }] };
		}

		if (action === "type_text") {
			await this.exec("xdotool", ["type", "--clearmodifiers", String(args.text ?? "")]);
			return { content: [{ type: "text", text: "OK" }] };
		}

		if (action === "screenshot") {
			const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rusuban-shot-"));
			const outPath = path.join(tmpDir, "screen.png");
			try {
				const cmd = isWayland
					? ["grim", "-t", "png", outPath]
					: ["import", "-window", "root", outPath];
				const bin = cmd[0] ?? "import";
				const res = await this.exec(bin, cmd.slice(1));
				if (res.code !== 0) {
					throw new Error(`Linux screenshot failed: ${res.stderr}`);
				}
				const pngBytes = await fsp.readFile(outPath);
				return {
					content: [
						{ type: "text", text: "Captured Linux display" },
						{ type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
					],
				};
			} finally {
				await fsp.rm(tmpDir, { recursive: true, force: true });
			}
		}

		throw new Error(`Unsupported Linux action: ${action}`);
	}

	private async callWindows(
		action: DesktopRpcMethod,
		args: Record<string, unknown>,
	): Promise<DesktopToolResult> {
		if (action === "doctor") {
			const res = await this.exec("powershell", [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				'Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output "$((Get-Process -Id $PID).SessionId)|$($b.Width)x$($b.Height)"',
			]);
			return {
				content: [{ type: "text", text: res.stdout.trim() || "Windows interactive session" }],
			};
		}

		if (action === "drag_trajectory" || action === "scrub") {
			const waypoints = interpolateTrajectory(args as unknown as DragTrajectoryArgs);
			const jsonPoints = JSON.stringify(waypoints);
			const script = [
				"Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
				'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public static class RWinInput { [DllImport(\\"user32.dll\\")] public static extern void mouse_event(uint flags, uint x, uint y, int data, UIntPtr extra); }"',
				`$pts = '${jsonPoints.replaceAll("'", "''")}' | ConvertFrom-Json`,
				"[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new($pts[0].x, $pts[0].y)",
				"Start-Sleep -Milliseconds 40",
				"[RWinInput]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)",
				"try {",
				"  for ($i = 1; $i -lt $pts.Count; $i++) {",
				"    if ($pts[$i].delayMs -gt 0) { Start-Sleep -Milliseconds $pts[$i].delayMs }",
				"    [System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new($pts[$i].x, $pts[$i].y)",
				"  }",
				"} finally { [RWinInput]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero) }",
			].join("\n");
			const res = await this.exec("powershell", [
				"-NoProfile",
				"-NonInteractive",
				"-EncodedCommand",
				Buffer.from(script, "utf16le").toString("base64"),
			]);
			if (res.code !== 0) {
				throw new Error(`Windows drag_trajectory failed: ${res.stderr}`);
			}
			return {
				content: [
					{ type: "text", text: `Windows trajectory complete (${waypoints.length} waypoints)` },
				],
			};
		}

		if (action === "click") {
			const x = Math.round(Number(args.x));
			const y = Math.round(Number(args.y));
			const btn = args.button === "right" ? [8, 16] : args.button === "middle" ? [32, 64] : [2, 4];
			const script = [
				"Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
				'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public static class RWinClick { [DllImport(\\"user32.dll\\")] public static extern void mouse_event(uint flags, uint x, uint y, int data, UIntPtr extra); }"',
				`[System.Windows.Forms.Cursor]::Position = [System.Drawing.Point]::new(${x}, ${y})`,
				"Start-Sleep -Milliseconds 50",
				`[RWinClick]::mouse_event(${btn[0]}, 0, 0, 0, [UIntPtr]::Zero)`,
				`[RWinClick]::mouse_event(${btn[1]}, 0, 0, 0, [UIntPtr]::Zero)`,
			].join("\n");
			const res = await this.exec("powershell", [
				"-NoProfile",
				"-NonInteractive",
				"-EncodedCommand",
				Buffer.from(script, "utf16le").toString("base64"),
			]);
			if (res.code !== 0) throw new Error(`Windows click failed: ${res.stderr}`);
			return { content: [{ type: "text", text: "OK" }] };
		}

		if (action === "drag") {
			return this.callWindows("drag_trajectory", {
				start_x: args.start_x,
				start_y: args.start_y,
				end_x: args.end_x,
				end_y: args.end_y,
				steps: 12,
				duration_ms: 250,
			});
		}

		if (action === "screenshot") {
			const script = [
				"Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
				"$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
				"$bmp = [System.Drawing.Bitmap]::new($b.Width, $b.Height)",
				"$g = [System.Drawing.Graphics]::FromImage($bmp)",
				"$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)",
				"$ms = [System.IO.MemoryStream]::new()",
				"$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
				"Write-Output ([Convert]::ToBase64String($ms.ToArray()))",
				"$ms.Dispose(); $g.Dispose(); $bmp.Dispose()",
			].join("\n");
			const res = await this.exec("powershell", [
				"-NoProfile",
				"-NonInteractive",
				"-EncodedCommand",
				Buffer.from(script, "utf16le").toString("base64"),
			]);
			if (res.code !== 0) throw new Error(`Windows screenshot failed: ${res.stderr}`);
			return {
				content: [
					{ type: "text", text: "Captured Windows display" },
					{ type: "image", mimeType: "image/png", data: res.stdout.trim() },
				],
			};
		}

		throw new Error(`Unsupported Windows action: ${action}`);
	}

	async close(): Promise<void> {
		if (this.macHelper) {
			await this.macHelper.close();
		}
	}
}
