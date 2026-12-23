import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExecFn } from "./capabilities.js";
import { defaultExec, mapNodePlatform } from "./capabilities.js";
import { verifyEd25519Signature, verifyFileSha256 } from "./crypto.js";
import { downloadToFile, type FetchLike, Sha256MismatchError } from "./installer.js";
import type { OtaUpdateParams, OtaUpdateResult, RunnerOs, TrustMode } from "./protocol-bridge.js";
import { assertRootControlAllowed } from "./trust.js";

export interface OtaDeps {
	os?: RunnerOs;
	exec?: ExecFn;
	fetch?: FetchLike;
	tmpRoot?: string;
}

const DEFAULT_GUI_BUNDLE_ID = "org.rusuban.runner.gui";

async function verifyMacosGuiAppPreservesTcc(
	appPath: string,
	exec: ExecFn,
	params: OtaUpdateParams,
): Promise<boolean> {
	const expectedBundleId = params.expectedBundleId ?? DEFAULT_GUI_BUNDLE_ID;
	const verifyRes = await exec("/usr/bin/codesign", ["--verify", "--strict", "--deep", appPath]);
	if (verifyRes.code !== 0) {
		throw new Error(`Updated GUI app failed codesign verification: ${verifyRes.stderr}`);
	}

	const infoRes = await exec("/usr/bin/codesign", ["-dvvv", appPath]);
	const infoText = `${infoRes.stdout}\n${infoRes.stderr}`;

	if (!infoText.includes(`Identifier=${expectedBundleId}`)) {
		throw new Error(
			`Updated GUI app bundle identifier mismatch; expected ${expectedBundleId} to preserve TCC grants.`,
		);
	}

	const isAdhoc = /Signature=adhoc/i.test(infoText);
	if (isAdhoc && !params.allowDevAdhoc) {
		throw new Error(
			"Refusing ad-hoc signed GUI app during OTA update because ad-hoc signatures revoke macOS TCC Screen Recording & Accessibility grants.",
		);
	}

	if (params.expectedTeamId && !infoText.includes(`TeamIdentifier=${params.expectedTeamId}`)) {
		throw new Error(
			`Updated GUI app TeamIdentifier mismatch; expected ${params.expectedTeamId} to preserve TCC grants.`,
		);
	}

	return true;
}

export async function performOtaUpdate(
	trust: TrustMode,
	params: OtaUpdateParams,
	deps: OtaDeps = {},
): Promise<OtaUpdateResult> {
	assertRootControlAllowed(trust, "supervisor.ota_update");
	const osName = deps.os ?? mapNodePlatform();
	const exec = deps.exec ?? defaultExec;
	const fetchImpl = deps.fetch ?? globalThis.fetch;

	const workDir = await fsp.mkdtemp(path.join(deps.tmpRoot ?? os.tmpdir(), "rusuban-ota-"));
	const archivePath = path.join(workDir, "ota-bundle.tar.gz");
	const stagingDir = path.join(workDir, "staging");
	const targetDir =
		params.targetDir ??
		(osName === "windows" ? "C:\\Program Files\\Rusuban\\Runner" : "/opt/rusuban/runner");

	try {
		await downloadToFile(params.bundleUrl, archivePath, fetchImpl);
		const shaCheck = await verifyFileSha256(archivePath, params.expectedSha256);
		if (!shaCheck.ok) {
			throw new Sha256MismatchError(shaCheck.expected, shaCheck.actual);
		}

		let signatureVerified = false;
		if (params.publicKeyPem) {
			if (!params.signatureBase64) {
				throw new Error("Signed OTA verification required: signatureBase64 is missing.");
			}
			signatureVerified = verifyEd25519Signature(
				shaCheck.actual,
				params.signatureBase64,
				params.publicKeyPem,
			);
			if (!signatureVerified) {
				throw new Error("OTA bundle Ed25519 signature verification failed.");
			}
		} else if (params.signatureBase64) {
			throw new Error("Cannot verify OTA signature without a pinned publicKeyPem.");
		}

		await fsp.mkdir(stagingDir, { recursive: true });
		const extract = await exec("tar", ["-xzf", archivePath, "-C", stagingDir], {
			timeoutMs: 60_000,
		});
		if (extract.code !== 0) {
			throw new Error(`Failed to extract OTA bundle: ${extract.stderr}`);
		}

		let tccPreserved = true;
		if (osName === "macos") {
			const stagedGuiApp = path.join(stagingDir, "RusubanRunnerGUI.app");
			const hasGuiApp = await fsp
				.stat(stagedGuiApp)
				.then((s) => s.isDirectory())
				.catch(() => false);
			if (hasGuiApp) {
				tccPreserved = await verifyMacosGuiAppPreservesTcc(stagedGuiApp, exec, params);
				const installedGuiApp = "/Applications/RusubanRunnerGUI.app";
				const ditto = await exec("/usr/bin/ditto", [stagedGuiApp, installedGuiApp]);
				if (ditto.code !== 0) {
					throw new Error(`Failed to update RusubanRunnerGUI.app: ${ditto.stderr}`);
				}
			}
		}

		await fsp.mkdir(targetDir, { recursive: true });
		await fsp.cp(stagingDir, targetDir, { recursive: true, force: true });

		let restarted = false;
		if (params.restart) {
			if (osName === "macos") {
				await exec("/bin/launchctl", ["kickstart", "-k", "system/org.rusuban.supervisor"]);
				restarted = true;
			} else if (osName === "linux") {
				await exec("systemctl", ["restart", "rusuban-supervisor"]);
				restarted = true;
			} else {
				await exec("sc.exe", ["stop", "RusubanSupervisor"]);
				await exec("sc.exe", ["start", "RusubanSupervisor"]);
				restarted = true;
			}
		}

		return {
			ok: true,
			sha256: shaCheck.actual,
			signatureVerified,
			tccPreserved,
			restarted,
			details: `OTA bundle verified and deployed to ${targetDir}`,
		};
	} finally {
		await fsp.rm(workDir, { recursive: true, force: true });
	}
}
