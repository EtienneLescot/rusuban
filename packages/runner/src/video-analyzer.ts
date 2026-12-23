import { type ChildProcess, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ExecFn } from "./capabilities.js";
import { defaultExec, mapNodePlatform } from "./capabilities.js";
import type { FfprobeMetadata, RunnerOs, SsimMetadata } from "./protocol-bridge.js";

export interface RecordStartOptions {
	outputPath: string;
	fps?: number;
	displayInput?: string;
	os?: RunnerOs;
	ffmpegPath?: string;
	audioInput?: string;
}

export interface FrozenFrameRun {
	startFrame: number;
	endFrame: number;
	frameCount: number;
	meanSsim: number;
}

export interface BlackFrameInterval {
	startSec: number;
	endSec: number;
	durationSec: number;
}

export interface VideoAnalysisResult {
	ffprobe: FfprobeMetadata;
	ssim: SsimMetadata;
	frozenRuns: FrozenFrameRun[];
	blackIntervals: BlackFrameInterval[];
	frameSsimValues: number[];
}

export function parseFrameRate(rate?: string): number | undefined {
	if (!rate) return undefined;
	if (rate.includes("/")) {
		const [numStr, denStr] = rate.split("/");
		const num = Number(numStr);
		const den = Number(denStr);
		if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
			return Math.round((num / den) * 1000) / 1000;
		}
		return undefined;
	}
	const val = Number(rate);
	return Number.isFinite(val) && val > 0 ? val : undefined;
}

export function parseFfprobeJson(rawJson: string): FfprobeMetadata {
	const parsed = JSON.parse(rawJson) as {
		format?: { duration?: string; bit_rate?: string };
		streams?: Array<{
			codec_type?: string;
			codec_name?: string;
			width?: number;
			height?: number;
			r_frame_rate?: string;
			avg_frame_rate?: string;
			bit_rate?: string;
		}>;
	};
	const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
	const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");
	const durationSec = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
	const bitrate = parsed.format?.bit_rate
		? Number(parsed.format.bit_rate)
		: videoStream?.bit_rate
			? Number(videoStream.bit_rate)
			: undefined;

	return {
		codec: videoStream?.codec_name,
		fps: parseFrameRate(videoStream?.avg_frame_rate) ?? parseFrameRate(videoStream?.r_frame_rate),
		durationSec:
			durationSec !== undefined && Number.isFinite(durationSec) ? durationSec : undefined,
		width: videoStream?.width,
		height: videoStream?.height,
		hasAudio: Boolean(audioStream),
		audioCodec: audioStream?.codec_name,
		bitrate: bitrate !== undefined && Number.isFinite(bitrate) ? bitrate : undefined,
	};
}

export function parseSsimStats(
	statsText: string,
	freezeThreshold = 0.9995,
	minFrozenFrames = 2,
): {
	frameSsimValues: number[];
	minSsim?: number;
	meanSsim?: number;
	frozenRuns: FrozenFrameRun[];
	maxFrozenFrameRun: number;
} {
	const values: number[] = [];
	const lineRe = /\bAll:([0-9]+(?:\.[0-9]+)?|inf)/g;
	for (const line of statsText.split(/\r?\n/)) {
		const match = lineRe.exec(line);
		lineRe.lastIndex = 0;
		if (!match) continue;
		const val = match[1] === "inf" ? 1.0 : Number(match[1]);
		if (Number.isFinite(val)) {
			values.push(Math.min(1, Math.max(0, val)));
		}
	}

	if (values.length === 0) {
		return { frameSsimValues: [], frozenRuns: [], maxFrozenFrameRun: 0 };
	}

	let minSsim = 1;
	let sum = 0;
	const frozenRuns: FrozenFrameRun[] = [];
	let runStart: number | null = null;
	let runSum = 0;

	for (let i = 0; i < values.length; i++) {
		const v = values[i] ?? 1;
		if (v < minSsim) minSsim = v;
		sum += v;

		if (v >= freezeThreshold) {
			if (runStart === null) {
				runStart = i;
				runSum = v;
			} else {
				runSum += v;
			}
		} else if (runStart !== null) {
			const count = i - runStart;
			if (count >= minFrozenFrames) {
				frozenRuns.push({
					startFrame: runStart,
					endFrame: i - 1,
					frameCount: count,
					meanSsim: runSum / count,
				});
			}
			runStart = null;
			runSum = 0;
		}
	}

	if (runStart !== null) {
		const count = values.length - runStart;
		if (count >= minFrozenFrames) {
			frozenRuns.push({
				startFrame: runStart,
				endFrame: values.length - 1,
				frameCount: count,
				meanSsim: runSum / count,
			});
		}
	}

	const maxFrozenFrameRun = frozenRuns.reduce((max, r) => Math.max(max, r.frameCount), 0);

	return {
		frameSsimValues: values,
		minSsim,
		meanSsim: sum / values.length,
		frozenRuns,
		maxFrozenFrameRun,
	};
}

export function parseBlackDetectLog(stderr: string): BlackFrameInterval[] {
	const intervals: BlackFrameInterval[] = [];
	const re = /black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g;
	for (const match of stderr.matchAll(re)) {
		const startSec = Number(match[1]);
		const endSec = Number(match[2]);
		const durationSec = Number(match[3]);
		if (Number.isFinite(startSec) && Number.isFinite(endSec) && Number.isFinite(durationSec)) {
			intervals.push({ startSec, endSec, durationSec });
		}
	}
	return intervals;
}

export function checkMonotonicPts(ptsList: number[]): boolean {
	if (ptsList.length <= 1) return true;
	for (let i = 1; i < ptsList.length; i++) {
		const prev = ptsList[i - 1];
		const curr = ptsList[i];
		if (prev === undefined || curr === undefined || curr <= prev) {
			return false;
		}
	}
	return true;
}

export async function extractVideoMetadata(
	videoPath: string,
	exec: ExecFn = defaultExec,
	ffprobePath = "ffprobe",
): Promise<FfprobeMetadata> {
	const res = await exec(ffprobePath, [
		"-v",
		"quiet",
		"-print_format",
		"json",
		"-show_format",
		"-show_streams",
		videoPath,
	]);
	if (res.code !== 0) {
		throw new Error(`ffprobe failed for ${videoPath}: ${res.stderr}`);
	}
	return parseFfprobeJson(res.stdout);
}

export async function generateContactSheet(
	videoPath: string,
	outputSheetPath: string,
	options: { fps?: number; tile?: string; scaleWidth?: number; ffmpegPath?: string } = {},
	exec: ExecFn = defaultExec,
): Promise<string> {
	await fsp.mkdir(path.dirname(outputSheetPath), { recursive: true });
	const fps = options.fps ?? 1;
	const tile = options.tile ?? "4x4";
	const scaleWidth = options.scaleWidth ?? 320;
	const ffmpeg = options.ffmpegPath ?? "ffmpeg";

	const vf = `fps=${fps},scale=${scaleWidth}:-1,tile=${tile}`;
	const res = await exec(
		ffmpeg,
		["-y", "-i", videoPath, "-frames:v", "1", "-vf", vf, outputSheetPath],
		{ timeoutMs: 60_000 },
	);
	if (res.code !== 0) {
		throw new Error(`ffmpeg contact sheet generation failed: ${res.stderr}`);
	}
	return outputSheetPath;
}

export async function analyzeVideoSsim(
	videoPath: string,
	options: {
		freezeThreshold?: number;
		minFrozenFrames?: number;
		ffmpegPath?: string;
		ffprobePath?: string;
	} = {},
	exec: ExecFn = defaultExec,
): Promise<VideoAnalysisResult> {
	const ffmpeg = options.ffmpegPath ?? "ffmpeg";
	const ffprobe = options.ffprobePath ?? "ffprobe";

	const [ffprobeMeta, ptsRes, ssimRes, blackRes] = await Promise.all([
		extractVideoMetadata(videoPath, exec, ffprobe),
		exec(ffprobe, [
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-show_entries",
			"packet=pts_time",
			"-of",
			"csv=p=0",
			videoPath,
		]),
		exec(
			ffmpeg,
			[
				"-v",
				"error",
				"-i",
				videoPath,
				"-filter_complex",
				"[0:v]split[a][b];[a]trim=start_frame=1,setpts=PTS-STARTPTS[a1];[b]setpts=PTS-STARTPTS[b1];[a1][b1]ssim=stats_file=-",
				"-f",
				"null",
				"-",
			],
			{ timeoutMs: 60_000 },
		),
		exec(
			ffmpeg,
			["-v", "info", "-i", videoPath, "-vf", "blackdetect=d=0.1:pix_th=0.10", "-f", "null", "-"],
			{ timeoutMs: 60_000 },
		),
	]);

	const ptsList = ptsRes.stdout
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0)
		.map((s) => Number(s))
		.filter((n) => Number.isFinite(n));
	const monotonicTimecode = ptsRes.code === 0 ? checkMonotonicPts(ptsList) : false;

	const ssimParsed = parseSsimStats(
		ssimRes.stdout,
		options.freezeThreshold ?? 0.9995,
		options.minFrozenFrames ?? 2,
	);
	const blackIntervals = parseBlackDetectLog(blackRes.stderr);

	return {
		ffprobe: ffprobeMeta,
		ssim: {
			minSsim: ssimParsed.minSsim,
			meanSsim: ssimParsed.meanSsim,
			frozenFrameRuns: ssimParsed.frozenRuns.length,
			maxFrozenFrameRun: ssimParsed.maxFrozenFrameRun,
			blackFrameCount: blackIntervals.length,
			monotonicTimecode,
			decodeExitCode: ssimRes.code,
		},
		frozenRuns: ssimParsed.frozenRuns,
		blackIntervals,
		frameSsimValues: ssimParsed.frameSsimValues,
	};
}

export function buildFfmpegCaptureArgs(options: RecordStartOptions): string[] {
	const osName = options.os ?? mapNodePlatform();
	const fps = String(options.fps ?? 30);

	if (osName === "macos") {
		const videoDev = options.displayInput ?? "Capture screen 0";
		const inputSpec = options.audioInput ? `${videoDev}:${options.audioInput}` : `${videoDev}:none`;
		return [
			"-y",
			"-f",
			"avfoundation",
			"-framerate",
			fps,
			"-capture_cursor",
			"1",
			"-i",
			inputSpec,
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-pix_fmt",
			"yuv420p",
			"-movflags",
			"+faststart",
			options.outputPath,
		];
	}

	if (osName === "windows") {
		return [
			"-y",
			"-f",
			"gdigrab",
			"-framerate",
			fps,
			"-draw_mouse",
			"1",
			"-i",
			options.displayInput ?? "desktop",
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-pix_fmt",
			"yuv420p",
			"-movflags",
			"+faststart",
			options.outputPath,
		];
	}

	return [
		"-y",
		"-f",
		"x11grab",
		"-framerate",
		fps,
		"-draw_mouse",
		"1",
		"-i",
		options.displayInput ?? process.env.DISPLAY ?? ":0.0",
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-pix_fmt",
		"yuv420p",
		"-movflags",
		"+faststart",
		options.outputPath,
	];
}

export class VideoRecorderManager {
	private active: {
		recordingId: string;
		outputPath: string;
		process: ChildProcess;
		startedAt: number;
	} | null = null;

	constructor(
		private readonly spawnFn: (cmd: string, args: string[]) => ChildProcess = (cmd, args) =>
			spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }),
		private readonly exec: ExecFn = defaultExec,
	) {}

	async start(
		recordingId: string,
		options: RecordStartOptions,
	): Promise<{ ok: boolean; recordingId: string; outputPath: string }> {
		if (this.active) {
			throw new Error(`Recording "${this.active.recordingId}" is already in progress.`);
		}
		await fsp.mkdir(path.dirname(options.outputPath), { recursive: true });
		const args = buildFfmpegCaptureArgs(options);
		const proc = this.spawnFn(options.ffmpegPath ?? "ffmpeg", args);
		this.active = {
			recordingId,
			outputPath: options.outputPath,
			process: proc,
			startedAt: Date.now(),
		};
		return { ok: true, recordingId, outputPath: options.outputPath };
	}

	async stop(
		options: { recordingId?: string; generateSheet?: boolean; analyzeSsim?: boolean } = {},
	): Promise<{
		ok: boolean;
		recordingId: string;
		videoPath: string;
		sheetPath?: string;
		analysis?: VideoAnalysisResult;
	}> {
		if (!this.active) {
			throw new Error("No active screen recording to stop.");
		}
		if (options.recordingId && options.recordingId !== this.active.recordingId) {
			throw new Error(
				`Active recording is "${this.active.recordingId}", not "${options.recordingId}".`,
			);
		}
		const rec = this.active;
		this.active = null;

		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				rec.process.kill("SIGKILL");
				resolve();
			}, 8000);
			rec.process.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			if (rec.process.stdin && !rec.process.stdin.destroyed && rec.process.stdin.writable) {
				rec.process.stdin.write("q\n");
			} else {
				rec.process.kill("SIGINT");
			}
		});

		let sheetPath: string | undefined;
		if (options.generateSheet !== false) {
			const candidateSheet = rec.outputPath.replace(/\.mp4$/i, ".sheet.png");
			sheetPath = await generateContactSheet(rec.outputPath, candidateSheet, {}, this.exec);
		}

		let analysis: VideoAnalysisResult | undefined;
		if (options.analyzeSsim !== false) {
			analysis = await analyzeVideoSsim(rec.outputPath, {}, this.exec);
		}

		return {
			ok: true,
			recordingId: rec.recordingId,
			videoPath: rec.outputPath,
			sheetPath,
			analysis,
		};
	}
}
