import { ChildProcess, execFile, spawn } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import type {
	DisplayCapability,
	MediaDeviceCapability,
	OsControlMode,
	RunnerArch,
	RunnerCapabilities,
	RunnerOs,
	RunnerToolName,
	TccReadiness,
	ToolInfo,
} from "./protocol-bridge.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_KILL_GRACE_MS = 1_500;
const FORCE_EXIT_WAIT_MS = 3_000;
const MAX_EXEC_BUFFER_BYTES = 4 * 1024 * 1024;

export interface TerminateChildOptions {
	/** Grace period in ms between SIGTERM and SIGKILL escalation (default: 1500ms). */
	graceMs?: number;
	/** Whether child was spawned detached as its own POSIX process group leader. */
	detachedGroup?: boolean;
	/** Optional override for killing process groups/trees (useful in unit tests). */
	killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

export interface TerminateChildResult {
	signalUsed: "none" | "SIGTERM" | "SIGKILL";
	exited: boolean;
}

function runWindowsTaskkill(pid: number, force: boolean): Promise<void> {
	return new Promise((resolve) => {
		const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
		const killer = spawn("taskkill", args, {
			stdio: "ignore",
			windowsHide: true,
		});
		killer.once("error", () => resolve());
		killer.once("close", () => resolve());
	});
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		let done = false;
		const finish = (exited: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			child.removeListener("exit", onExit);
			child.removeListener("close", onExit);
			resolve(exited);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
		timer.unref?.();
		child.once("exit", onExit);
		child.once("close", onExit);
	});
}

/**
 * Cleanly terminates a child process and its entire process tree/group:
 * 1. Sends SIGTERM (POSIX process group `-pid`, Windows graceful tree signal, or `child.kill`)
 * 2. Waits up to `graceMs` for clean exit
 * 3. Escalates to SIGKILL (`kill -9 -pid` on POSIX, `taskkill /T /F` + `SIGKILL` on Windows)
 *    so zero orphan processes remain.
 */
export async function terminateChildProcess(
	child: ChildProcess,
	options: TerminateChildOptions = {},
): Promise<TerminateChildResult> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return { signalUsed: "none", exited: true };
	}

	const graceMs = options.graceMs ?? DEFAULT_KILL_GRACE_MS;
	const isRealChild = child instanceof ChildProcess;
	const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : undefined;

	const sendSignal = async (signal: "SIGTERM" | "SIGKILL"): Promise<void> => {
		if (options.killProcessGroup && pid !== undefined) {
			try {
				options.killProcessGroup(pid, signal);
			} catch {
				// process may already have exited
			}
			try {
				child.kill(signal);
			} catch {
				// ignore ESRCH
			}
			return;
		}

		if (process.platform === "win32" && isRealChild && pid !== undefined) {
			if (signal === "SIGTERM") {
				// On Windows, child.kill("SIGTERM") calls TerminateProcess on the parent alone,
				// which can orphan grandchildren before taskkill /T can walk the tree.
				// Send a non-forced tree close first, giving cooperative adapters `graceMs` to exit
				// cleanly before escalating to forced tree termination (`taskkill /T /F`).
				void runWindowsTaskkill(pid, false);
				return;
			}
			await runWindowsTaskkill(pid, true);
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore if already terminated by taskkill
			}
			return;
		}

		if (process.platform !== "win32" && options.detachedGroup && pid !== undefined) {
			try {
				process.kill(-pid, signal);
				return;
			} catch {
				// fall back to direct child signal
			}
		}

		try {
			child.kill(signal);
		} catch {
			// ignore ESRCH
		}
	};

	await sendSignal("SIGTERM");
	const exitedGracefully = await waitForChildExit(child, graceMs);
	if (exitedGracefully) {
		return { signalUsed: "SIGTERM", exited: true };
	}

	await sendSignal("SIGKILL");
	const exitedForcefully = await waitForChildExit(child, FORCE_EXIT_WAIT_MS);
	return { signalUsed: "SIGKILL", exited: exitedForcefully };
}

export interface ExecOutput {
	code: number;
	stdout: string;
	stderr: string;
	aborted?: boolean;
}

export interface ExecOptions {
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	signal?: AbortSignal;
	killGraceMs?: number;
	onStdout?: (chunk: string) => void;
	onStderr?: (chunk: string) => void;
}

export type ExecFn = (
	command: string,
	args: string[],
	options?: ExecOptions,
) => Promise<ExecOutput>;

export async function defaultExec(
	command: string,
	args: string[],
	options: ExecOptions = {},
): Promise<ExecOutput> {
	if (!options.signal && !options.onStdout && !options.onStderr && !options.cwd) {
		try {
			const { stdout, stderr } = await execFileAsync(command, args, {
				timeout: options.timeoutMs ?? 8000,
				env: options.env ?? process.env,
				windowsHide: true,
				encoding: "utf8",
				maxBuffer: MAX_EXEC_BUFFER_BYTES,
			});
			return { code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
		} catch (error) {
			const err = error as {
				code?: number | string;
				stdout?: string;
				stderr?: string;
				message?: string;
			};
			return {
				code: typeof err.code === "number" ? err.code : 1,
				stdout: err.stdout ?? "",
				stderr: err.stderr ?? err.message ?? "",
			};
		}
	}

	if (options.signal?.aborted) {
		return { code: 1, stdout: "", stderr: "Process aborted before launch", aborted: true };
	}

	const detachedGroup = process.platform !== "win32";
	const child = spawn(command, args, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		detached: detachedGroup,
	});

	let stdout = "";
	let stderr = "";
	let aborted = false;
	let timedOut = false;

	const appendCapped = (current: string, chunk: string): string => {
		const next = current + chunk;
		return next.length > MAX_EXEC_BUFFER_BYTES ? next.slice(-MAX_EXEC_BUFFER_BYTES) : next;
	};

	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		stdout = appendCapped(stdout, chunk);
		options.onStdout?.(chunk);
	});
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr = appendCapped(stderr, chunk);
		options.onStderr?.(chunk);
	});

	const timeoutMs = options.timeoutMs ?? 8000;
	let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
	if (timeoutMs > 0) {
		timeoutTimer = setTimeout(() => {
			timedOut = true;
			void terminateChildProcess(child, {
				graceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
				detachedGroup,
			});
		}, timeoutMs);
		timeoutTimer.unref?.();
	}

	const onAbort = () => {
		aborted = true;
		void terminateChildProcess(child, {
			graceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
			detachedGroup,
		});
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	return new Promise<ExecOutput>((resolve) => {
		let settled = false;
		const finish = (code: number, extraStderr?: string) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			options.signal?.removeEventListener("abort", onAbort);
			const finalStderr = extraStderr
				? stderr
					? `${stderr}\n${extraStderr}`
					: extraStderr
				: stderr;
			resolve({
				code,
				stdout,
				stderr: finalStderr,
				...(aborted ? { aborted: true } : {}),
			});
		};

		child.once("error", (err) => {
			finish(1, err.message);
		});
		child.once("close", (code) => {
			const finalCode = typeof code === "number" ? code : 1;
			finish(finalCode, timedOut ? `Process timed out after ${timeoutMs}ms` : undefined);
		});
	});
}

export function mapNodePlatform(platform: NodeJS.Platform = process.platform): RunnerOs {
	if (platform === "darwin") return "macos";
	if (platform === "win32") return "windows";
	return "linux";
}

export function mapNodeArch(arch: string = os.arch()): RunnerArch {
	return arch === "arm64" ? "arm64" : "x64";
}

const TOOL_CANDIDATES: Record<RunnerToolName, { bin: string; versionArgs: string[] }> = {
	git: { bin: "git", versionArgs: ["--version"] },
	node: { bin: "node", versionArgs: ["--version"] },
	ffmpeg: { bin: "ffmpeg", versionArgs: ["-version"] },
	ffprobe: { bin: "ffprobe", versionArgs: ["-version"] },
	refract: { bin: "parity", versionArgs: ["--version"] },
	"cua-driver": { bin: "cua-driver", versionArgs: ["--version"] },
	tart: { bin: "tart", versionArgs: ["--version"] },
	codex: { bin: "codex-acp", versionArgs: ["--version"] },
	claude: { bin: "claude-agent-acp", versionArgs: ["--version"] },
	antigravity: { bin: "agy", versionArgs: ["--version"] },
	opencode: { bin: "opencode", versionArgs: ["--version"] },
	cloudflared: { bin: "cloudflared", versionArgs: ["--version"] },
};

async function findExecutable(
	bin: string,
	osName: RunnerOs,
	exec: ExecFn,
): Promise<string | undefined> {
	const locator = osName === "windows" ? "where" : "which";
	const res = await exec(locator, [bin]);
	if (res.code === 0 && res.stdout.trim()) {
		return res.stdout.trim().split(/\r?\n/)[0]?.trim();
	}
	const home = os.homedir();
	if (osName === "macos") {
		for (const prefix of [
			`${home}/.local/bin`,
			`${home}/.agy/bin`,
			"/opt/homebrew/bin",
			"/usr/local/bin",
		]) {
			const candidate = `${prefix}/${bin}`;
			const check = await exec("test", ["-x", candidate]);
			if (check.code === 0) return candidate;
		}
	} else if (osName === "linux") {
		for (const prefix of [`${home}/.local/bin`, `${home}/.agy/bin`, "/usr/local/bin"]) {
			const candidate = `${prefix}/${bin}`;
			const check = await exec("test", ["-x", candidate]);
			if (check.code === 0) return candidate;
		}
	} else if (osName === "windows") {
		const localAppData = process.env.LOCALAPPDATA ?? `${home}\\AppData\\Local`;
		const appData = process.env.APPDATA ?? `${home}\\AppData\\Roaming`;
		const extraCandidates: string[] = [];
		if (bin === "cua-driver") {
			extraCandidates.push(
				`${localAppData}\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe`,
				`${home}\\.cua-driver\\packages\\current\\cua-driver.exe`,
			);
		} else if (bin === "agy") {
			extraCandidates.push(`${localAppData}\\agy\\bin\\agy.exe`);
		} else {
			extraCandidates.push(`${appData}\\npm\\${bin}.cmd`, `${home}\\.local\\bin\\${bin}.exe`);
		}
		for (const candidate of extraCandidates) {
			const check = await exec("cmd", ["/c", "if", "exist", candidate, "echo", "ok"]);
			if (check.code === 0 && check.stdout.includes("ok")) return candidate;
		}
	}
	return undefined;
}

async function probeTool(name: RunnerToolName, osName: RunnerOs, exec: ExecFn): Promise<ToolInfo> {
	const spec = TOOL_CANDIDATES[name];
	let resolved = await findExecutable(spec.bin, osName, exec);
	if (!resolved && name === "refract") {
		resolved = await findExecutable("refract", osName, exec);
	}
	if (!resolved && name === "claude") {
		resolved = await findExecutable("claude-code-acp", osName, exec);
	}
	if (!resolved) return { available: false };

	if (name === "antigravity") {
		const acpHelp = await exec(resolved, ["acp", "--help"], { timeoutMs: 4000 });
		const combined = `${acpHelp.stdout}\n${acpHelp.stderr}`;
		if (acpHelp.code !== 0 || !/Usage:\s*agy\s+acp|Agent Client Protocol/i.test(combined)) {
			return { available: false };
		}
	}

	const ver = await exec(resolved, spec.versionArgs, { timeoutMs: 4000 });
	const firstLine = ver.stdout.trim().split(/\r?\n/)[0]?.trim();
	return {
		available: true,
		path: resolved,
		version: firstLine || undefined,
	};
}

async function detectGpu(osName: RunnerOs, exec: ExecFn): Promise<string[]> {
	if (osName === "macos") {
		const res = await exec("system_profiler", ["SPDisplaysDataType", "-json"]);
		if (res.code === 0 && res.stdout.trim()) {
			try {
				const parsed = JSON.parse(res.stdout) as {
					SPDisplaysDataType?: Array<{ sppci_model?: string; _name?: string }>;
				};
				const gpus = (parsed.SPDisplaysDataType ?? [])
					.map((d) => d.sppci_model ?? d._name)
					.filter((v): v is string => Boolean(v));
				if (gpus.length > 0) return gpus;
			} catch {
				// fallback to empty
			}
		}
		return [];
	}
	if (osName === "windows") {
		const res = await exec("powershell", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join '`n'",
		]);
		if (res.code === 0 && res.stdout.trim()) {
			return res.stdout
				.trim()
				.split(/\r?\n/)
				.map((s) => s.trim())
				.filter(Boolean);
		}
		return [];
	}
	const nvidia = await exec("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"]);
	if (nvidia.code === 0 && nvidia.stdout.trim()) {
		return nvidia.stdout
			.trim()
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
	}
	const lspci = await exec("lspci", []);
	if (lspci.code === 0 && lspci.stdout) {
		return lspci.stdout
			.split(/\r?\n/)
			.filter((line) => /VGA|3D|Display/i.test(line))
			.map((line) => line.replace(/^[^:]+:\s*/, "").trim())
			.filter(Boolean);
	}
	return [];
}

async function detectDisplay(osName: RunnerOs, exec: ExecFn): Promise<DisplayCapability> {
	if (osName === "macos") {
		const res = await exec("system_profiler", ["SPDisplaysDataType", "-json"]);
		if (res.code === 0 && res.stdout.trim()) {
			try {
				const parsed = JSON.parse(res.stdout) as {
					SPDisplaysDataType?: Array<{
						spdisplays_ndrvs?: Array<{ _spdisplays_resolution?: string }>;
					}>;
				};
				const displays = (parsed.SPDisplaysDataType ?? []).flatMap((g) => g.spdisplays_ndrvs ?? []);
				return {
					available: displays.length > 0,
					count: displays.length,
					primaryResolution: displays[0]?._spdisplays_resolution,
				};
			} catch {
				// fallback
			}
		}
	} else if (osName === "windows") {
		const res = await exec("powershell", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			'Add-Type -AssemblyName System.Windows.Forms; $s=[System.Windows.Forms.Screen]::AllScreens; "$($s.Count)|$([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width)x$([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height)"',
		]);
		if (res.code === 0 && res.stdout.includes("|")) {
			const [countStr, resolution] = res.stdout.trim().split("|");
			const count = Number.parseInt(countStr ?? "0", 10);
			return {
				available: count > 0,
				count: Number.isFinite(count) ? count : 0,
				primaryResolution: resolution,
			};
		}
	} else {
		const xrandr = await exec("xrandr", ["--query"]);
		if (xrandr.code === 0 && xrandr.stdout) {
			const connected = xrandr.stdout.split(/\r?\n/).filter((line) => /\bconnected\b/.test(line));
			const primaryMatch = xrandr.stdout.match(/(\d+x\d+)\+\d+\+\d+/);
			return {
				available: connected.length > 0 || Boolean(process.env.WAYLAND_DISPLAY),
				count: connected.length,
				primaryResolution: primaryMatch?.[1],
			};
		}
		if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
			return { available: true, count: 1 };
		}
	}
	return { available: false, count: 0 };
}

async function detectAudioVideoDevices(
	osName: RunnerOs,
	exec: ExecFn,
): Promise<{ webcam: MediaDeviceCapability; mic: MediaDeviceCapability }> {
	if (osName === "macos") {
		const camRes = await exec("system_profiler", ["SPCameraDataType", "-json"]);
		let camDevices: string[] = [];
		if (camRes.code === 0 && camRes.stdout.trim()) {
			try {
				const parsed = JSON.parse(camRes.stdout) as {
					SPCameraDataType?: Array<{ _name?: string }>;
				};
				camDevices = (parsed.SPCameraDataType ?? [])
					.map((d) => d._name)
					.filter((v): v is string => Boolean(v));
			} catch {
				camDevices = [];
			}
		}
		const audioRes = await exec("system_profiler", ["SPAudioDataType", "-json"]);
		let micDevices: string[] = [];
		if (audioRes.code === 0 && audioRes.stdout.trim()) {
			try {
				const parsed = JSON.parse(audioRes.stdout) as {
					SPAudioDataType?: Array<{
						_items?: Array<{ _name?: string; coreaudio_input_source?: unknown }>;
					}>;
				};
				micDevices = (parsed.SPAudioDataType ?? [])
					.flatMap((section) => section._items ?? [])
					.filter(
						(item) =>
							item.coreaudio_input_source !== undefined || /mic|input/i.test(item._name ?? ""),
					)
					.map((item) => item._name)
					.filter((v): v is string => Boolean(v));
			} catch {
				micDevices = [];
			}
		}
		return {
			webcam: { available: camDevices.length > 0, devices: camDevices },
			mic: { available: micDevices.length > 0, devices: micDevices },
		};
	}

	if (osName === "windows") {
		const res = await exec("powershell", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"$cam=(Get-CimInstance Win32_PnPEntity | Where-Object {$_.PNPClass -eq 'Camera' -or $_.PNPClass -eq 'Image'} | Select-Object -ExpandProperty Name) -join ';'; $mic=(Get-CimInstance Win32_SoundDevice | Select-Object -ExpandProperty Name) -join ';'; \"$cam|$mic\"",
		]);
		if (res.code === 0 && res.stdout.includes("|")) {
			const [cams, mics] = res.stdout.trim().split("|");
			const camDevices = (cams ?? "")
				.split(";")
				.map((s) => s.trim())
				.filter(Boolean);
			const micDevices = (mics ?? "")
				.split(";")
				.map((s) => s.trim())
				.filter(Boolean);
			return {
				webcam: { available: camDevices.length > 0, devices: camDevices },
				mic: { available: micDevices.length > 0, devices: micDevices },
			};
		}
		return {
			webcam: { available: false, devices: [] },
			mic: { available: false, devices: [] },
		};
	}

	const v4l = await exec("sh", ["-c", "ls -1 /dev/video* 2>/dev/null || true"]);
	const camDevices = v4l.stdout
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter(Boolean);
	const arecord = await exec("arecord", ["-l"]);
	const micDevices =
		arecord.code === 0
			? arecord.stdout
					.split(/\r?\n/)
					.filter((line) => /^card\s+\d+:/.test(line))
					.map((line) => line.trim())
			: [];
	return {
		webcam: { available: camDevices.length > 0, devices: camDevices },
		mic: { available: micDevices.length > 0, devices: micDevices },
	};
}

export function detectOsControl(
	osName: RunnerOs,
	env: NodeJS.ProcessEnv = process.env,
): OsControlMode {
	if (env.RUSUBAN_OS_CONTROL === "root-daemon") return "root-daemon";
	if (env.RUSUBAN_OS_CONTROL === "standard") return "standard";
	if (osName === "windows") {
		if (env.USERNAME?.toUpperCase() === "SYSTEM" || env.USERDOMAIN === "NT AUTHORITY") {
			return "root-daemon";
		}
		return "standard";
	}
	return process.getuid?.() === 0 ? "root-daemon" : "standard";
}

export interface CapabilityDetectOptions {
	platform?: NodeJS.Platform;
	arch?: RunnerArch | string;
	hostname?: string;
	cpus?: Array<{ model: string }>;
	env?: NodeJS.ProcessEnv;
	exec?: ExecFn;
	probeTcc?: () => Promise<TccReadiness>;
}

export async function detectCapabilities(
	options: CapabilityDetectOptions = {},
): Promise<RunnerCapabilities> {
	const osName = mapNodePlatform(options.platform ?? process.platform);
	const exec = options.exec ?? defaultExec;
	const cpus = options.cpus ?? os.cpus();

	const toolNames = Object.keys(TOOL_CANDIDATES) as RunnerToolName[];
	const [toolEntries, gpu, display, media, tccReady] = await Promise.all([
		Promise.all(
			toolNames.map(async (name) => [name, await probeTool(name, osName, exec)] as const),
		),
		detectGpu(osName, exec),
		detectDisplay(osName, exec),
		detectAudioVideoDevices(osName, exec),
		options.probeTcc
			? options.probeTcc()
			: Promise.resolve<TccReadiness>({
					screenRecording: osName !== "macos",
					accessibility: osName !== "macos",
				}),
	]);

	const tools = Object.fromEntries(toolEntries) as Record<RunnerToolName, ToolInfo>;

	return {
		os: osName,
		arch: mapNodeArch(options.arch ?? os.arch()),
		hostname: options.hostname ?? os.hostname(),
		cpu: {
			model: cpus[0]?.model ?? "unknown",
			cores: cpus.length,
		},
		gpu,
		display,
		webcam: media.webcam,
		mic: media.mic,
		tools,
		osControl: detectOsControl(osName, options.env ?? process.env),
		tccReady,
	};
}
