import { execFile } from "node:child_process";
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

export interface ExecOutput {
	code: number;
	stdout: string;
	stderr: string;
}

export type ExecFn = (
	command: string,
	args: string[],
	options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<ExecOutput>;

export async function defaultExec(
	command: string,
	args: string[],
	options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecOutput> {
	try {
		const { stdout, stderr } = await execFileAsync(command, args, {
			timeout: options.timeoutMs ?? 8000,
			env: options.env ?? process.env,
			windowsHide: true,
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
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
