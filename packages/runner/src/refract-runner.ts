import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ExecFn } from "./capabilities.js";
import { defaultExec, mapNodePlatform } from "./capabilities.js";
import { computeFileSha256 } from "./crypto.js";
import type { FetchLike } from "./installer.js";
import type { RefractCaptureParams } from "./protocol-bridge.js";

export interface UploadedArtifactInfo {
	fileName: string;
	relativePath: string;
	sizeBytes: number;
	sha256: string;
	mimeType: string;
	uploadUrl?: string;
	uploaded: boolean;
}

export interface RefractCaptureResult {
	ok: boolean;
	exitCode: number;
	cancelled?: boolean;
	outputDir: string;
	captureManifest?: Record<string, unknown>;
	artifacts: UploadedArtifactInfo[];
	stdout: string;
	stderr: string;
}

export interface RefractProgressMilestone {
	phase: string;
	message: string;
	step?: string;
	percent?: number;
}

export function inferArtifactMimeType(filePath: string): string {
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".mp4":
			return "video/mp4";
		case ".json":
			return "application/json";
		case ".html":
			return "text/html";
		case ".log":
		case ".txt":
			return "text/plain";
		default:
			return "application/octet-stream";
	}
}

export async function streamUploadFileToR2(
	filePath: string,
	uploadUrl: string,
	fetchImpl: FetchLike = globalThis.fetch,
): Promise<{ sizeBytes: number; sha256: string }> {
	const stat = await fsp.stat(filePath);
	const sha256 = await computeFileSha256(filePath);
	const nodeStream = fs.createReadStream(filePath);
	const webStream = Readable.toWeb(nodeStream) as unknown as NonNullable<RequestInit["body"]>;

	const init: RequestInit & { duplex?: "half" } = {
		method: "PUT",
		headers: {
			"Content-Type": inferArtifactMimeType(filePath),
			"Content-Length": String(stat.size),
			"X-Rusuban-Sha256": sha256,
		},
		body: webStream,
		duplex: "half",
	};

	const res = await fetchImpl(uploadUrl, init);
	if (!res.ok) {
		throw new Error(`R2 streaming upload failed for ${path.basename(filePath)} (${res.status})`);
	}
	return { sizeBytes: stat.size, sha256 };
}

async function collectFiles(dir: string): Promise<string[]> {
	const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
	const results: string[] = [];
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...(await collectFiles(full)));
		} else if (entry.isFile()) {
			results.push(full);
		}
	}
	return results;
}

export interface RefractRunnerDeps {
	exec?: ExecFn;
	fetch?: FetchLike;
	parityBin?: string;
	signal?: AbortSignal;
	killGraceMs?: number;
	onProgress?: (milestone: RefractProgressMilestone) => void;
}

function emitOutputLine(
	chunk: string,
	step: string,
	onProgress?: (milestone: RefractProgressMilestone) => void,
): void {
	if (!onProgress) return;
	for (const rawLine of chunk.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		onProgress({
			phase: "capturing",
			step,
			message: line.slice(0, 240),
		});
	}
}

export async function runRefractCapture(
	params: RefractCaptureParams,
	deps: RefractRunnerDeps = {},
): Promise<RefractCaptureResult> {
	const exec = deps.exec ?? defaultExec;
	const fetchImpl = deps.fetch ?? globalThis.fetch;
	const parityBin = deps.parityBin ?? "parity";
	const platform = params.platform ?? mapNodePlatform();

	if (deps.signal?.aborted) {
		return {
			ok: false,
			exitCode: 1,
			cancelled: true,
			outputDir: params.outputDir,
			artifacts: [],
			stdout: "",
			stderr: "Refract capture cancelled before start",
		};
	}

	deps.onProgress?.({
		phase: "starting",
		step: "refract.init",
		percent: 5,
		message: `Starting Refract capture (${platform})`,
	});

	await fsp.mkdir(params.outputDir, { recursive: true });
	const args = [
		"capture",
		"--root",
		params.projectDir,
		"--out",
		params.outputDir,
		"--platform",
		platform,
	];
	if (params.sequences) args.push("--sequences");
	const statesArg = params.states ?? params.filter;
	if (statesArg) args.push("--states", statesArg);

	const res = await exec(parityBin, args, {
		timeoutMs: 300_000,
		signal: deps.signal,
		killGraceMs: deps.killGraceMs,
		onStdout: (chunk) => emitOutputLine(chunk, "refract.stdout", deps.onProgress),
		onStderr: (chunk) => emitOutputLine(chunk, "refract.stderr", deps.onProgress),
	});

	if (deps.signal?.aborted || res.aborted) {
		return {
			ok: false,
			exitCode: res.code,
			cancelled: true,
			outputDir: params.outputDir,
			artifacts: [],
			stdout: res.stdout,
			stderr: res.stderr,
		};
	}

	let captureManifest: Record<string, unknown> | undefined;
	for (const candidate of [
		path.join(params.outputDir, platform, "_capture.json"),
		path.join(params.outputDir, "_capture.json"),
	]) {
		try {
			const raw = await fsp.readFile(candidate, "utf8");
			captureManifest = JSON.parse(raw) as Record<string, unknown>;
			break;
		} catch {
			// try next candidate
		}
	}

	const files = await collectFiles(params.outputDir);
	const artifacts: UploadedArtifactInfo[] = [];

	for (let i = 0; i < files.length; i += 1) {
		if (deps.signal?.aborted) {
			return {
				ok: false,
				exitCode: 1,
				cancelled: true,
				outputDir: params.outputDir,
				captureManifest,
				artifacts,
				stdout: res.stdout,
				stderr: res.stderr,
			};
		}
		const filePath = files[i];
		if (!filePath) continue;
		const rel = path.relative(params.outputDir, filePath).replaceAll("\\", "/");
		const fileName = path.basename(filePath);
		const uploadUrl = params.uploadUrls?.[rel] ?? params.uploadUrls?.[fileName];
		const mimeType = inferArtifactMimeType(filePath);

		if (uploadUrl) {
			const pct = Math.min(95, 70 + Math.round(((i + 1) / Math.max(1, files.length)) * 25));
			deps.onProgress?.({
				phase: "uploading",
				step: "refract.upload",
				percent: pct,
				message: `Uploading ${fileName} (${i + 1}/${files.length})`,
			});
			const uploaded = await streamUploadFileToR2(filePath, uploadUrl, fetchImpl);
			artifacts.push({
				fileName,
				relativePath: rel,
				sizeBytes: uploaded.sizeBytes,
				sha256: uploaded.sha256,
				mimeType,
				uploadUrl,
				uploaded: true,
			});
		} else {
			const stat = await fsp.stat(filePath);
			const sha256 = await computeFileSha256(filePath);
			artifacts.push({
				fileName,
				relativePath: rel,
				sizeBytes: stat.size,
				sha256,
				mimeType,
				uploaded: false,
			});
		}
	}

	deps.onProgress?.({
		phase: res.code === 0 ? "completed" : "failed",
		step: "refract.done",
		percent: 100,
		message:
			res.code === 0
				? `Refract capture completed (${artifacts.length} artifacts)`
				: `Refract capture failed (exit ${res.code})`,
	});

	return {
		ok: res.code === 0,
		exitCode: res.code,
		outputDir: params.outputDir,
		captureManifest,
		artifacts,
		stdout: res.stdout,
		stderr: res.stderr,
	};
}
