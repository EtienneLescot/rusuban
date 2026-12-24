import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { detectCapabilities, type ExecFn } from "./capabilities.js";

describe("detectCapabilities", () => {
	it("detects macOS Apple Silicon capabilities including tools, GPU, webcam, mic, and TCC", async () => {
		const exec: ExecFn = async (cmd, args) => {
			if (cmd === "which") {
				const bin = args[0] ?? "";
				if (
					["git", "node", "ffmpeg", "ffprobe", "tart", "codex-acp", "cloudflared"].includes(bin)
				) {
					return { code: 0, stdout: `/opt/homebrew/bin/${bin}\n`, stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "" };
			}
			if (cmd === "test") return { code: 1, stdout: "", stderr: "" };
			if (args.includes("--version") || args.includes("-version")) {
				return { code: 0, stdout: `${cmd} 1.0.0\n`, stderr: "" };
			}
			if (cmd === "system_profiler" && args[0] === "SPDisplaysDataType") {
				return {
					code: 0,
					stdout: JSON.stringify({
						SPDisplaysDataType: [
							{
								sppci_model: "Apple M3 Max",
								spdisplays_ndrvs: [{ _spdisplays_resolution: "3024 x 1964 Retina" }],
							},
						],
					}),
					stderr: "",
				};
			}
			if (cmd === "system_profiler" && args[0] === "SPCameraDataType") {
				return {
					code: 0,
					stdout: JSON.stringify({ SPCameraDataType: [{ _name: "FaceTime HD Camera" }] }),
					stderr: "",
				};
			}
			if (cmd === "system_profiler" && args[0] === "SPAudioDataType") {
				return {
					code: 0,
					stdout: JSON.stringify({
						SPAudioDataType: [
							{ _items: [{ _name: "MacBook Pro Microphone", coreaudio_input_source: "imic" }] },
						],
					}),
					stderr: "",
				};
			}
			return { code: 1, stdout: "", stderr: "" };
		};

		const caps = await detectCapabilities({
			platform: "darwin",
			arch: "arm64",
			hostname: "mac-studio-qa",
			cpus: [{ model: "Apple M3 Max" }, { model: "Apple M3 Max" }],
			env: { RUSUBAN_OS_CONTROL: "root-daemon" },
			exec,
			probeTcc: async () => ({ screenRecording: true, accessibility: true }),
		});

		assert.equal(caps.os, "macos");
		assert.equal(caps.arch, "arm64");
		assert.equal(caps.osControl, "root-daemon");
		assert.deepEqual(caps.gpu, ["Apple M3 Max"]);
		assert.equal(caps.display.available, true);
		assert.equal(caps.display.primaryResolution, "3024 x 1964 Retina");
		assert.equal(caps.webcam.available, true);
		assert.equal(caps.mic.available, true);
		assert.equal(caps.tools.tart.available, true);
		assert.equal(caps.tools.codex.available, true);
		assert.equal(caps.tools["cua-driver"].available, false);
		assert.equal(caps.tccReady.screenRecording, true);
		assert.equal(caps.tccReady.accessibility, true);
	});

	it("detects Linux capabilities including nvidia-smi, xrandr, v4l, and arecord", async () => {
		const exec: ExecFn = async (cmd, args) => {
			if (cmd === "which") {
				const bin = args[0] ?? "";
				if (
					["git", "node", "ffmpeg", "ffprobe", "parity", "cua-driver", "opencode"].includes(bin)
				) {
					return { code: 0, stdout: `/usr/local/bin/${bin}\n`, stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "" };
			}
			if (args.includes("--version") || args.includes("-version")) {
				return { code: 0, stdout: "v2.0.0", stderr: "" };
			}
			if (cmd === "nvidia-smi") {
				return { code: 0, stdout: "NVIDIA GeForce RTX 4090\n", stderr: "" };
			}
			if (cmd === "xrandr") {
				return {
					code: 0,
					stdout: "Screen 0: current 1920 x 1080\nDP-1 connected primary 1920x1080+0+0\n",
					stderr: "",
				};
			}
			if (cmd === "sh") {
				return { code: 0, stdout: "/dev/video0\n", stderr: "" };
			}
			if (cmd === "arecord") {
				return { code: 0, stdout: "card 0: PCH [HDA Intel PCH]\n", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: "" };
		};

		const caps = await detectCapabilities({
			platform: "linux",
			arch: "x64",
			hostname: "vivo-qa",
			cpus: [{ model: "AMD Ryzen 9" }],
			env: { RUSUBAN_OS_CONTROL: "standard" },
			exec,
		});

		assert.equal(caps.os, "linux");
		assert.equal(caps.osControl, "standard");
		assert.deepEqual(caps.gpu, ["NVIDIA GeForce RTX 4090"]);
		assert.equal(caps.display.primaryResolution, "1920x1080");
		assert.deepEqual(caps.webcam.devices, ["/dev/video0"]);
		assert.equal(caps.mic.available, true);
		assert.equal(caps.tools["cua-driver"].available, true);
		assert.equal(caps.tools.refract.available, true);
		assert.equal(caps.tools.opencode.available, true);
	});

	it("detects agy acp (1.5+) and claude-agent-acp, while rejecting legacy agy without acp", async () => {
		const execModern: ExecFn = async (cmd, args) => {
			if (cmd === "which") {
				const bin = args[0] ?? "";
				if (["agy", "claude-agent-acp", "codex-acp"].includes(bin)) {
					return { code: 0, stdout: `/usr/local/bin/${bin}\n`, stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "" };
			}
			if (cmd === "test") return { code: 1, stdout: "", stderr: "" };
			if (args[0] === "acp" && args[1] === "--help") {
				return {
					code: 0,
					stdout: "Usage: agy acp [flags]\nStart the Agent Client Protocol (ACP) stdio server\n",
					stderr: "",
				};
			}
			if (args.includes("--version")) {
				return { code: 0, stdout: "1.5.30\n", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: "" };
		};

		const modern = await detectCapabilities({
			platform: "darwin",
			arch: "arm64",
			hostname: "mac-acp",
			cpus: [{ model: "Apple M1" }],
			exec: execModern,
		});
		assert.equal(modern.tools.antigravity.available, true);
		assert.equal(modern.tools.claude.available, true);
		assert.equal(modern.tools.codex.available, true);

		const execLegacyAgy: ExecFn = async (cmd, args) => {
			if (cmd === "which" && args[0] === "agy") {
				return { code: 0, stdout: "/usr/local/bin/agy\n", stderr: "" };
			}
			if (cmd === "test") return { code: 1, stdout: "", stderr: "" };
			if (args[0] === "acp" && args[1] === "--help") {
				return { code: 0, stdout: "Usage of agy:\n  --print\n", stderr: "" };
			}
			return { code: 1, stdout: "", stderr: "" };
		};
		const legacy = await detectCapabilities({
			platform: "darwin",
			arch: "arm64",
			hostname: "mac-old-agy",
			cpus: [{ model: "Apple M1" }],
			exec: execLegacyAgy,
		});
		assert.equal(legacy.tools.antigravity.available, false);
		assert.equal(legacy.tools.claude.available, false);
	});
});
