import fsp from "node:fs/promises";
import path from "node:path";
import type { ExecFn } from "./capabilities.js";
import { defaultExec } from "./capabilities.js";
import type { ResetEnvParams, ResetEnvResult, TrustMode } from "./protocol-bridge.js";
import { assertRootControlAllowed } from "./trust.js";

export interface ResetEnvDeps {
	exec?: ExecFn;
	platform?: NodeJS.Platform;
	arch?: string;
}

const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeProfileDir(dirPath: string): void {
	const resolved = path.resolve(dirPath);
	const parsed = path.parse(resolved);
	if (resolved === parsed.root || resolved.split(path.sep).filter(Boolean).length < 2) {
		throw new Error(`Refusing to wipe unsafe profile path: ${dirPath}`);
	}
}

export async function resetEnv(
	trust: TrustMode,
	params: ResetEnvParams,
	deps: ResetEnvDeps = {},
): Promise<ResetEnvResult> {
	assertRootControlAllowed(trust, "supervisor.reset_env");
	const exec = deps.exec ?? defaultExec;
	const platform = deps.platform ?? process.platform;
	const arch = deps.arch ?? process.arch;

	if (params.mode === "worktree") {
		if (!params.repoDir) {
			throw new Error("repoDir is required for worktree reset.");
		}
		if (params.worktreePath) {
			await exec("git", [
				"-C",
				params.repoDir,
				"worktree",
				"remove",
				"--force",
				params.worktreePath,
			]);
			await fsp.rm(params.worktreePath, { recursive: true, force: true });
		}
		const prune = await exec("git", ["-C", params.repoDir, "worktree", "prune"]);
		if (prune.code !== 0) {
			throw new Error(`git worktree prune failed: ${prune.stderr}`);
		}
		return {
			ok: true,
			mode: "worktree",
			details: params.worktreePath
				? `Removed worktree ${params.worktreePath} and pruned ${params.repoDir}`
				: `Pruned worktrees in ${params.repoDir}`,
		};
	}

	if (params.mode === "profile") {
		const dirs = params.profileDirs ?? [];
		for (const dir of dirs) {
			assertSafeProfileDir(dir);
			await fsp.rm(dir, { recursive: true, force: true });
			await fsp.mkdir(dir, { recursive: true });
		}
		return {
			ok: true,
			mode: "profile",
			details: `Reset ${dirs.length} profile directory(ies)`,
		};
	}

	if (params.mode === "tart-ephemeral") {
		if (platform !== "darwin" || arch !== "arm64") {
			throw new Error("Tart ephemeral VM lifecycle requires Apple Silicon macOS (darwin/arm64).");
		}
		const vmName = params.tartVmName;
		if (!vmName || !SAFE_NAME_RE.test(vmName)) {
			throw new Error(`Invalid tartVmName: "${vmName ?? ""}"`);
		}
		const action = params.tartAction ?? "clone-start";
		if (action === "stop-delete") {
			await exec("tart", ["stop", vmName], { timeoutMs: 30_000 });
			const del = await exec("tart", ["delete", vmName], { timeoutMs: 30_000 });
			if (del.code !== 0) {
				throw new Error(`tart delete failed: ${del.stderr}`);
			}
			return {
				ok: true,
				mode: "tart-ephemeral",
				vmName,
				details: `Stopped and deleted ephemeral Tart VM ${vmName}`,
			};
		}

		if (!params.tartBaseImage) {
			throw new Error("tartBaseImage is required for tart-ephemeral clone-start.");
		}
		// Ensure clean slate if an earlier run crashed
		await exec("tart", ["stop", vmName], { timeoutMs: 15_000 });
		await exec("tart", ["delete", vmName], { timeoutMs: 15_000 });

		const clone = await exec("tart", ["clone", params.tartBaseImage, vmName], {
			timeoutMs: 120_000,
		});
		if (clone.code !== 0) {
			throw new Error(`tart clone failed: ${clone.stderr}`);
		}
		const runArgs = ["run", ...(params.headless ? ["--no-graphics"] : []), vmName];
		const runRes = await exec("tart", runArgs, { timeoutMs: 10_000 });
		if (runRes.code !== 0 && !/timed out/i.test(runRes.stderr)) {
			throw new Error(`tart run failed: ${runRes.stderr}`);
		}
		const ipRes = await exec("tart", ["ip", "--wait", "60", vmName], { timeoutMs: 65_000 });
		if (ipRes.code !== 0) {
			throw new Error(`tart ip failed for ${vmName}: ${ipRes.stderr}`);
		}
		const vmIp = ipRes.stdout.trim();
		return {
			ok: true,
			mode: "tart-ephemeral",
			vmName,
			vmIp,
			details: `Cloned and started ephemeral Tart VM ${vmName} at ${vmIp}`,
		};
	}

	throw new Error(`Unsupported reset_env mode: ${String(params.mode)}`);
}
