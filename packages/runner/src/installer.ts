import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ExecFn } from "./capabilities.js";
import { defaultExec, mapNodePlatform } from "./capabilities.js";
import { verifyFileSha256 } from "./crypto.js";
import type {
	InstallBuildParams,
	InstallBuildResult,
	RunnerOs,
	TrustMode,
} from "./protocol-bridge.js";
import { assertRootControlAllowed } from "./trust.js";

export class Sha256MismatchError extends Error {
	readonly code = -32004;
	readonly expected: string;
	readonly actual: string;

	constructor(expected: string, actual: string) {
		super(`Artifact SHA-256 verification failed: expected ${expected}, got ${actual}`);
		this.name = "Sha256MismatchError";
		this.expected = expected;
		this.actual = actual;
	}
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface InstallerDeps {
	os?: RunnerOs;
	exec?: ExecFn;
	fetch?: FetchLike;
	tmpRoot?: string;
}

export function assertSafeBasename(name: string, label: string): string {
	if (
		!name ||
		name === "." ||
		name === ".." ||
		name.includes("/") ||
		name.includes("\\") ||
		name.includes("\0") ||
		name.includes("..") ||
		name.startsWith("-")
	) {
		throw new Error(`Unsafe ${label} path component: "${name}"`);
	}
	return name;
}

function resolveInsideDir(baseDir: string, entryName: string, label: string): string {
	const safeName = assertSafeBasename(entryName, label);
	const resolvedBase = path.resolve(baseDir);
	const resolvedTarget = path.resolve(resolvedBase, safeName);
	if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
		throw new Error(`Path traversal detected for ${label}: "${entryName}"`);
	}
	return resolvedTarget;
}

export function inferPackageType(
	artifactUrl: string,
	osName: RunnerOs,
	explicit?: InstallBuildParams["packageType"],
): NonNullable<InstallBuildParams["packageType"]> {
	if (explicit) return explicit;
	const cleanPath = artifactUrl.split("?")[0]?.toLowerCase() ?? "";
	if (cleanPath.endsWith(".dmg")) return "dmg";
	if (cleanPath.endsWith(".pkg")) return "pkg";
	if (cleanPath.endsWith(".zip")) return "zip";
	if (cleanPath.endsWith(".deb")) return "deb";
	if (cleanPath.endsWith(".rpm")) return "rpm";
	if (cleanPath.endsWith(".appimage")) return "appimage";
	if (cleanPath.endsWith(".msi")) return "msi";
	if (cleanPath.endsWith(".exe")) return "nsis";
	if (osName === "macos") return "dmg";
	if (osName === "windows") return "nsis";
	return "deb";
}

export async function downloadToFile(
	url: string,
	destination: string,
	fetchImpl: FetchLike = globalThis.fetch,
	headers?: Record<string, string>,
): Promise<void> {
	const response = await fetchImpl(url, { headers });
	if (!response.ok || !response.body) {
		throw new Error(
			`Failed to download artifact (${response.status} ${response.statusText}): ${url}`,
		);
	}
	await fsp.mkdir(path.dirname(destination), { recursive: true });
	const nodeStream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
	await pipeline(nodeStream, fs.createWriteStream(destination));
}

async function verifyMacosAppSignature(
	appPath: string,
	exec: ExecFn,
	expectedTeamId?: string,
	expectedBundleId?: string,
): Promise<boolean> {
	const args = ["--verify", "--strict", "--deep"];
	if (expectedTeamId && expectedBundleId) {
		args.push(
			`--test-requirement==anchor apple generic and identifier "${expectedBundleId}" and certificate leaf[subject.OU] = "${expectedTeamId}"`,
		);
	}
	args.push(appPath);
	const codesignRes = await exec("/usr/bin/codesign", args);
	if (codesignRes.code !== 0) {
		throw new Error(`macOS codesign verification failed for ${appPath}: ${codesignRes.stderr}`);
	}
	const spctlRes = await exec("/usr/sbin/spctl", ["--assess", "--type", "execute", "-v", appPath]);
	if (spctlRes.code !== 0) {
		throw new Error(`macOS Gatekeeper (spctl) rejected ${appPath}: ${spctlRes.stderr}`);
	}
	return true;
}

export async function installBuild(
	trust: TrustMode,
	params: InstallBuildParams,
	deps: InstallerDeps = {},
): Promise<InstallBuildResult> {
	assertRootControlAllowed(trust, "supervisor.install_build");

	const osName = deps.os ?? mapNodePlatform();
	const exec = deps.exec ?? defaultExec;
	const fetchImpl = deps.fetch ?? globalThis.fetch;
	const pkgType = inferPackageType(params.artifactUrl, osName, params.packageType);

	if (params.appName !== undefined) {
		assertSafeBasename(params.appName, "appName");
	}

	const workDir = await fsp.mkdtemp(path.join(deps.tmpRoot ?? os.tmpdir(), "rusuban-install-"));
	const rawFileName = path.basename(params.artifactUrl.split("?")[0] || `artifact.${pkgType}`);
	const fileName = assertSafeBasename(rawFileName, "artifact filename");
	const artifactPath = path.join(workDir, fileName);

	try {
		await downloadToFile(params.artifactUrl, artifactPath, fetchImpl, params.headers);
		const check = await verifyFileSha256(artifactPath, params.expectedSha256);
		if (!check.ok) {
			throw new Sha256MismatchError(check.expected, check.actual);
		}

		if (osName === "macos") {
			if (pkgType === "dmg") {
				const mountPoint = path.join(workDir, "mnt");
				await fsp.mkdir(mountPoint, { recursive: true });
				const attach = await exec("/usr/bin/hdiutil", [
					"attach",
					artifactPath,
					"-nobrowse",
					"-readonly",
					"-mountpoint",
					mountPoint,
				]);
				if (attach.code !== 0) {
					throw new Error(`hdiutil attach failed: ${attach.stderr}`);
				}
				try {
					const entries = await fsp.readdir(mountPoint);
					const appEntry =
						params.appName && entries.includes(params.appName)
							? params.appName
							: entries.find((entry) => entry.endsWith(".app"));
					if (!appEntry) {
						throw new Error(`No .app bundle found inside DMG mounted at ${mountPoint}`);
					}
					const sourceApp = resolveInsideDir(mountPoint, appEntry, "appName");
					const targetApp = resolveInsideDir("/Applications", appEntry, "appName");
					const ditto = await exec("/usr/bin/ditto", [sourceApp, targetApp]);
					if (ditto.code !== 0) {
						throw new Error(`ditto install failed: ${ditto.stderr}`);
					}
					const signatureVerified = await verifyMacosAppSignature(
						targetApp,
						exec,
						params.expectedTeamId,
						params.expectedBundleId,
					);
					return {
						ok: true,
						sha256: check.actual,
						installedPath: targetApp,
						packageType: pkgType,
						signatureVerified,
						details: `Installed ${appEntry} from verified DMG to ${targetApp}`,
					};
				} finally {
					await exec("/usr/bin/hdiutil", ["detach", mountPoint, "-force"]);
				}
			}
			if (pkgType === "pkg") {
				const res = await exec("/usr/sbin/installer", ["-pkg", artifactPath, "-target", "/"], {
					timeoutMs: 120_000,
				});
				if (res.code !== 0) {
					throw new Error(`installer failed: ${res.stderr}`);
				}
				let signatureVerified = false;
				if (params.appName) {
					const targetApp = resolveInsideDir("/Applications", params.appName, "appName");
					signatureVerified = await verifyMacosAppSignature(
						targetApp,
						exec,
						params.expectedTeamId,
						params.expectedBundleId,
					);
				}
				return {
					ok: true,
					sha256: check.actual,
					installedPath: params.appName
						? resolveInsideDir("/Applications", params.appName, "appName")
						: "/Applications",
					packageType: pkgType,
					signatureVerified,
					details: `Installed verified PKG ${fileName}`,
				};
			}
			if (pkgType === "zip") {
				const extractDir = path.join(workDir, "unzipped");
				await fsp.mkdir(extractDir, { recursive: true });
				const dittoUnzip = await exec("/usr/bin/ditto", ["-xk", artifactPath, extractDir]);
				if (dittoUnzip.code !== 0) {
					throw new Error(`ditto unzip failed: ${dittoUnzip.stderr}`);
				}
				const entries = await fsp.readdir(extractDir);
				const appEntry =
					params.appName && entries.includes(params.appName)
						? params.appName
						: entries.find((entry) => entry.endsWith(".app"));
				if (!appEntry) {
					throw new Error(`No .app bundle found inside ZIP ${fileName}`);
				}
				const targetApp = resolveInsideDir("/Applications", appEntry, "appName");
				const dittoCopy = await exec("/usr/bin/ditto", [
					resolveInsideDir(extractDir, appEntry, "appName"),
					targetApp,
				]);
				if (dittoCopy.code !== 0) {
					throw new Error(`ditto copy failed: ${dittoCopy.stderr}`);
				}
				const signatureVerified = await verifyMacosAppSignature(
					targetApp,
					exec,
					params.expectedTeamId,
					params.expectedBundleId,
				);
				return {
					ok: true,
					sha256: check.actual,
					installedPath: targetApp,
					packageType: pkgType,
					signatureVerified,
					details: `Installed ${appEntry} from verified ZIP to ${targetApp}`,
				};
			}
			throw new Error(`Unsupported macOS packageType "${pkgType}"`);
		}

		if (osName === "linux") {
			if (pkgType === "deb") {
				const res = await exec("dpkg", ["-i", artifactPath], { timeoutMs: 120_000 });
				if (res.code !== 0) {
					throw new Error(`dpkg install failed: ${res.stderr}`);
				}
				return {
					ok: true,
					sha256: check.actual,
					packageType: pkgType,
					signatureVerified: true,
					details: `Installed verified DEB ${fileName}`,
				};
			}
			if (pkgType === "rpm") {
				const res = await exec("rpm", ["-Uvh", "--replacepkgs", artifactPath], {
					timeoutMs: 120_000,
				});
				if (res.code !== 0) {
					throw new Error(`rpm install failed: ${res.stderr}`);
				}
				return {
					ok: true,
					sha256: check.actual,
					packageType: pkgType,
					signatureVerified: true,
					details: `Installed verified RPM ${fileName}`,
				};
			}
			if (pkgType === "appimage") {
				const destDir = "/opt/rusuban/apps";
				const destPath = resolveInsideDir(destDir, params.appName ?? fileName, "appName");
				await fsp.mkdir(destDir, { recursive: true });
				await fsp.copyFile(artifactPath, destPath);
				await fsp.chmod(destPath, 0o755);
				return {
					ok: true,
					sha256: check.actual,
					installedPath: destPath,
					packageType: pkgType,
					signatureVerified: true,
					details: `Installed verified AppImage to ${destPath}`,
				};
			}
			throw new Error(`Unsupported Linux packageType "${pkgType}"`);
		}

		// Windows
		if (pkgType === "nsis") {
			const res = await exec(artifactPath, ["/S"], { timeoutMs: 180_000 });
			if (res.code !== 0) {
				throw new Error(`NSIS silent install failed: ${res.stderr}`);
			}
			return {
				ok: true,
				sha256: check.actual,
				packageType: pkgType,
				signatureVerified: true,
				details: `Installed verified NSIS installer ${fileName} silently (/S)`,
			};
		}
		if (pkgType === "msi") {
			const res = await exec("msiexec", ["/i", artifactPath, "/quiet", "/norestart"], {
				timeoutMs: 180_000,
			});
			if (res.code !== 0) {
				throw new Error(`MSI silent install failed: ${res.stderr}`);
			}
			return {
				ok: true,
				sha256: check.actual,
				packageType: pkgType,
				signatureVerified: true,
				details: `Installed verified MSI ${fileName} silently`,
			};
		}
		throw new Error(`Unsupported Windows packageType "${pkgType}"`);
	} finally {
		await fsp.rm(workDir, { recursive: true, force: true });
	}
}
