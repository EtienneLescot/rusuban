import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "vitest";
import type { ExecFn } from "./capabilities.js";
import { CuaDriverAdapter } from "./drivers/cua-adapter.js";
import { NativeDesktopDriver, resolveMacosAppBundlePath } from "./drivers/native-driver.js";
import { interpolateTrajectory } from "./drivers/types.js";
import { findOmniElement, OmniParserClient } from "./omniparser.js";
import { runRefractCapture } from "./refract-runner.js";
import {
	analyzeVideoSsim,
	checkMonotonicPts,
	generateContactSheet,
	parseBlackDetectLog,
	parseFfprobeJson,
	parseSsimStats,
	VideoRecorderManager,
} from "./video-analyzer.js";

describe("Video analyzer, trajectory driver, OmniParser, and Refract R2 runner", () => {
	it("parses ffprobe metadata, SSIM frozen runs, blackdetect intervals, and monotonic PTS", () => {
		const meta = parseFfprobeJson(
			JSON.stringify({
				format: { duration: "4.500", bit_rate: "2400000" },
				streams: [
					{
						codec_type: "video",
						codec_name: "h264",
						width: 1280,
						height: 720,
						avg_frame_rate: "30/1",
					},
					{ codec_type: "audio", codec_name: "aac" },
				],
			}),
		);
		assert.equal(meta.codec, "h264");
		assert.equal(meta.fps, 30);
		assert.equal(meta.durationSec, 4.5);
		assert.equal(meta.hasAudio, true);
		assert.equal(meta.audioCodec, "aac");

		const ssimStats = [
			"n:1 Y:0.95 U:0.99 V:0.99 All:0.960000 (13.97)",
			"n:2 Y:1.00 U:1.00 V:1.00 All:0.999900 (40.00)",
			"n:3 Y:1.00 U:1.00 V:1.00 All:1.000000 (inf)",
			"n:4 Y:1.00 U:1.00 V:1.00 All:0.999800 (36.98)",
			"n:5 Y:0.91 U:0.98 V:0.98 All:0.920000 (10.96)",
		].join("\n");
		const parsedSsim = parseSsimStats(ssimStats, 0.9995, 2);
		assert.equal(parsedSsim.frozenRuns.length, 1);
		assert.equal(parsedSsim.maxFrozenFrameRun, 3);
		assert.equal(parsedSsim.frozenRuns[0]?.startFrame, 1);
		assert.equal(parsedSsim.frozenRuns[0]?.endFrame, 3);

		const blackLog = "[blackdetect @ 0x1] black_start:1.25 black_end:1.75 black_duration:0.50";
		const blacks = parseBlackDetectLog(blackLog);
		assert.equal(blacks.length, 1);
		assert.equal(blacks[0]?.durationSec, 0.5);

		assert.equal(checkMonotonicPts([0.0, 0.033, 0.066, 0.1]), true);
		assert.equal(checkMonotonicPts([0.0, 0.033, 0.033, 0.1]), false);
	});

	it("runs VideoRecorderManager + contact sheet + SSIM pipeline with mocked FFmpeg", async () => {
		const commands: string[][] = [];
		const exec: ExecFn = async (cmd, args) => {
			commands.push([cmd, ...args]);
			if (cmd === "ffprobe" && args.includes("-show_format")) {
				return {
					code: 0,
					stdout: JSON.stringify({
						format: { duration: "2.0" },
						streams: [
							{
								codec_type: "video",
								codec_name: "h264",
								width: 1280,
								height: 720,
								r_frame_rate: "30/1",
							},
						],
					}),
					stderr: "",
				};
			}
			if (cmd === "ffprobe" && args.includes("packet=pts_time")) {
				return { code: 0, stdout: "0.000\n0.033\n0.066\n", stderr: "" };
			}
			if (cmd === "ffmpeg" && args.some((a) => a.includes("ssim"))) {
				return {
					code: 0,
					stdout: "n:1 All:0.930000\nn:2 All:0.940000\n",
					stderr: "",
				};
			}
			return { code: 0, stdout: "", stderr: "" };
		};

		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-vid-test-"));
		const videoPath = path.join(tmpDir, "scrub.mp4");
		try {
			const recorder = new VideoRecorderManager((cmd, args) => {
				commands.push([cmd, ...args]);
				const proc = new EventEmitter() as EventEmitter & {
					stdin: PassThrough;
					kill: () => boolean;
				};
				proc.stdin = new PassThrough();
				proc.stdin.on("data", (buf) => {
					if (buf.toString().includes("q")) {
						proc.emit("exit", 0);
					}
				});
				proc.kill = () => {
					proc.emit("exit", 0);
					return true;
				};
				return proc as unknown as import("node:child_process").ChildProcess;
			}, exec);

			await recorder.start("rec-1", { outputPath: videoPath, os: "macos", fps: 30 });
			const stopped = await recorder.stop({ recordingId: "rec-1" });
			assert.equal(stopped.ok, true);
			assert.equal(stopped.sheetPath, path.join(tmpDir, "scrub.sheet.png"));
			assert.equal(stopped.analysis?.ffprobe.codec, "h264");
			assert.equal(stopped.analysis?.ssim.monotonicTimecode, true);
			assert.equal(stopped.analysis?.ssim.frozenFrameRuns, 0);
			assert.ok(commands.some((c) => c.includes("+faststart")));
			assert.ok(commands.some((c) => c.some((arg) => arg.includes("tile=4x4"))));

			// Also verify standalone helpers
			const sheet = await generateContactSheet(videoPath, path.join(tmpDir, "s2.png"), {}, exec);
			assert.ok(sheet.endsWith("s2.png"));
			const analysis = await analyzeVideoSsim(videoPath, {}, exec);
			assert.equal(analysis.ssim.decodeExitCode, 0);
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("interpolates drag_trajectory/scrub and drives cua-driver adapter", async () => {
		const steps = interpolateTrajectory({
			start_x: 100,
			start_y: 500,
			end_x: 400,
			end_y: 500,
			steps: 3,
			duration_ms: 30,
		});
		assert.equal(steps.length, 4);
		assert.deepEqual(steps[0], { x: 100, y: 500, delayMs: 0 });
		assert.deepEqual(steps[3], { x: 400, y: 500, delayMs: 10 });

		const cuaCalls: string[][] = [];
		const cua = new CuaDriverAdapter({
			exec: async (_cmd, args) => {
				cuaCalls.push(args);
				return { code: 0, stdout: "ok", stderr: "" };
			},
		});

		await cua.call("scrub", {
			points: [
				{ x: 50, y: 60 },
				{ x: 150, y: 60, delayMs: 20 },
				{ x: 250, y: 60, delayMs: 20 },
			],
		});
		assert.equal(cuaCalls[0]?.[0], "call");
		assert.equal(cuaCalls[0]?.[1], "run_steps");
		const parsedRunSteps = JSON.parse(cuaCalls[0]?.[2] ?? "{}") as {
			steps: Array<{ tool: string; args: { from_x: number; to_x: number } }>;
		};
		assert.equal(parsedRunSteps.steps.length, 2);
		assert.equal(parsedRunSteps.steps[0]?.tool, "drag");
		assert.equal(parsedRunSteps.steps[0]?.args.from_x, 50);
		assert.equal(parsedRunSteps.steps[0]?.args.to_x, 150);
		assert.equal(parsedRunSteps.steps[1]?.args.from_x, 150);
		assert.equal(parsedRunSteps.steps[1]?.args.to_x, 250);

		await cua.call("drag_trajectory", {
			start_x: 100,
			start_y: 500,
			end_x: 400,
			end_y: 500,
			steps: 10,
			duration_ms: 200,
		});
		assert.equal(cuaCalls[1]?.[0], "call");
		assert.equal(cuaCalls[1]?.[1], "drag");
		const parsedDrag = JSON.parse(cuaCalls[1]?.[2] ?? "{}") as {
			from_x: number;
			to_x: number;
			duration_ms: number;
		};
		assert.equal(parsedDrag.from_x, 100);
		assert.equal(parsedDrag.to_x, 400);
		assert.equal(parsedDrag.duration_ms, 200);
	});

	it("grounds UI elements with OmniParserClient and uploads Refract artifacts to R2", async () => {
		const client = new OmniParserClient({
			endpointUrl: "http://127.0.0.1:8000",
			fetch: async () =>
				new Response(
					JSON.stringify({
						parsed_content_list: [
							{
								type: "text",
								content: "Export Video",
								bbox: [0.5, 0.5, 0.6, 0.6],
								interactivity: true,
							},
						],
					}),
					{ status: 200 },
				),
		});
		const parsed = await client.parse("ZmFrZQ==", { width: 1000, height: 1000 });
		const el = findOmniElement(parsed, "export video");
		assert.ok(el);
		assert.deepEqual(el.bbox, [500, 500, 600, 600]);
		assert.deepEqual(el.center, { x: 550, y: 550 });

		const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rb-ref-test-"));
		const outDir = path.join(tmpDir, "out");
		const platformOutDir = path.join(outDir, "macos");
		await fsp.mkdir(platformOutDir, { recursive: true });
		await fsp.writeFile(path.join(platformOutDir, "timeline.mp4"), Buffer.from("mp4-bytes"));
		await fsp.writeFile(
			path.join(platformOutDir, "_capture.json"),
			JSON.stringify({ ok: true, sequences: ["timeline"] }),
		);

		const uploadedKeys: string[] = [];
		const capturedArgs: string[][] = [];
		try {
			const res = await runRefractCapture(
				{
					projectDir: tmpDir,
					outputDir: outDir,
					platform: "macos",
					sequences: true,
					states: "timeline",
					uploadUrls: {
						"macos/timeline.mp4": "https://upload.example.com/put/timeline",
					},
				},
				{
					exec: async (_cmd, args) => {
						capturedArgs.push(args);
						return { code: 0, stdout: "captured", stderr: "" };
					},
					fetch: async (url) => {
						uploadedKeys.push(url);
						return new Response("ok", { status: 200 });
					},
				},
			);
			assert.equal(res.ok, true);
			assert.ok(capturedArgs[0]?.includes("--platform"));
			assert.ok(capturedArgs[0]?.includes("macos"));
			assert.ok(capturedArgs[0]?.includes("--states"));
			assert.ok(capturedArgs[0]?.includes("timeline"));
			assert.equal(res.captureManifest?.ok, true);
			assert.deepEqual(uploadedKeys, ["https://upload.example.com/put/timeline"]);
			const mp4Artifact = res.artifacts.find((a) => a.fileName === "timeline.mp4");
			assert.equal(mp4Artifact?.uploaded, true);
			assert.equal(mp4Artifact?.mimeType, "video/mp4");
		} finally {
			await fsp.rm(tmpDir, { recursive: true, force: true });
		}
	});

	it("captures Linux PNG screenshots via temp file without UTF-8 binary corruption", async () => {
		const rawPng = Buffer.from([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80,
		]);
		const driver = new NativeDesktopDriver({
			os: "linux",
			exec: async (_cmd, args) => {
				const outFile = args.at(-1);
				if (outFile) {
					await fsp.writeFile(outFile, rawPng);
				}
				return { code: 0, stdout: "", stderr: "" };
			},
		});

		const res = await driver.call("screenshot", {});
		const imgItem = res.content.find((c) => c.type === "image");
		assert.ok(imgItem?.data);
		assert.deepEqual(Buffer.from(imgItem.data, "base64"), rawPng);
	});

	it("routes macOS DesktopQA via Unix socket or LaunchServices open (never direct node spawn on .app)", async () => {
		assert.equal(
			resolveMacosAppBundlePath("/Applications/RusubanRunnerGUI.app/Contents/MacOS/DesktopQA"),
			"/Applications/RusubanRunnerGUI.app",
		);
		assert.equal(
			resolveMacosAppBundlePath("/Applications/RusubanRunnerGUI.app"),
			"/Applications/RusubanRunnerGUI.app",
		);
		assert.equal(resolveMacosAppBundlePath("/usr/local/bin/custom-helper"), null);

		// 1. LaunchServices fallback when .app bundle is configured without a dedicated socket
		const seenCalls: Array<{ cmd: string; args: string[] }> = [];
		const lsDriver = new NativeDesktopDriver({
			os: "macos",
			macosGuiBinary: "/Applications/RusubanRunnerGUI.app/Contents/MacOS/DesktopQA",
			exec: async (cmd, args) => {
				seenCalls.push({ cmd, args });
				const inIdx = args.indexOf("-i");
				const outIdx = args.indexOf("-o");
				assert.ok(inIdx >= 0 && outIdx >= 0);
				const reqRaw = await fsp.readFile(args[inIdx + 1] ?? "", "utf8");
				const req = JSON.parse(reqRaw.trim()) as {
					id: number;
					params: { name: string };
				};
				assert.equal(req.params.name, "doctor");
				await fsp.writeFile(
					args[outIdx + 1] ?? "",
					`${JSON.stringify({
						jsonrpc: "2.0",
						id: req.id,
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify({ screenRecording: true, accessibility: true }),
								},
							],
						},
					})}\n`,
					"utf8",
				);
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		const lsRes = await lsDriver.call("doctor", {});
		assert.equal(seenCalls[0]?.cmd, "/usr/bin/open");
		assert.ok(seenCalls[0]?.args.includes("-n"));
		assert.ok(seenCalls[0]?.args.includes("-W"));
		assert.ok(seenCalls[0]?.args.includes("-g"));
		assert.equal(seenCalls[0]?.args.at(-1), "/Applications/RusubanRunnerGUI.app");
		assert.equal(JSON.parse(lsRes.content[0]?.text ?? "{}").accessibility, true);

		// 2. Dedicated Unix/IPC socket transport (org.rusuban.desktop-qa LaunchAgent)
		const sockPath =
			process.platform === "win32"
				? `\\\\.\\pipe\\rusuban-test-desktop-qa-${process.pid}-${Date.now()}`
				: path.join(os.tmpdir(), `rusuban-test-desktop-qa-${process.pid}-${Date.now()}.sock`);
		const mockServer = net.createServer((socket) => {
			let buf = "";
			socket.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const nl = buf.indexOf("\n");
				if (nl === -1) return;
				const req = JSON.parse(buf.slice(0, nl)) as { id: number; params: { name: string } };
				socket.write(
					`${JSON.stringify({
						jsonrpc: "2.0",
						id: req.id,
						result: {
							content: [
								{
									type: "text",
									text: JSON.stringify({
										os: "macos",
										screenRecording: true,
										accessibility: true,
										postEvent: true,
									}),
								},
							],
						},
					})}\n`,
				);
			});
		});
		await new Promise<void>((resolve) => mockServer.listen(sockPath, resolve));
		try {
			const sockDriver = new NativeDesktopDriver({
				os: "macos",
				macosGuiSocket: sockPath,
			});
			const sockRes = await sockDriver.call("doctor", {});
			const parsed = JSON.parse(sockRes.content[0]?.text ?? "{}") as {
				screenRecording?: boolean;
				accessibility?: boolean;
				postEvent?: boolean;
			};
			assert.equal(parsed.screenRecording, true);
			assert.equal(parsed.accessibility, true);
			assert.equal(parsed.postEvent, true);
			await sockDriver.close();
		} finally {
			await new Promise<void>((resolve) => mockServer.close(() => resolve()));
			if (process.platform !== "win32") {
				await fsp.rm(sockPath, { force: true });
			}
		}
	});
});
