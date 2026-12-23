#!/usr/bin/env node
import os from "node:os";
import type { TrustMode } from "./protocol-bridge.js";
import { RusubanSupervisor } from "./supervisor.js";

function readArg(flag: string): string | undefined {
	const idx = process.argv.indexOf(flag);
	return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const coordinatorWssUrl = readArg("--cloud-url") ?? process.env.RUSUBAN_CLOUD_WSS_URL ?? "";
const runnerName =
	readArg("--name") ?? process.env.RUSUBAN_RUNNER_NAME ?? os.hostname().toLowerCase();
const runnerToken = readArg("--token") ?? process.env.RUSUBAN_RUNNER_TOKEN ?? "";
const trust = (readArg("--trust") ?? process.env.RUSUBAN_TRUST_MODE ?? "personal") as TrustMode;
const ipcEndpoint = readArg("--ipc") ?? process.env.RUSUBAN_IPC_ENDPOINT;

if (!coordinatorWssUrl) {
	console.error("RUSUBAN_CLOUD_WSS_URL or --cloud-url is required.");
	process.exit(1);
}
if (!runnerToken) {
	console.error("RUSUBAN_RUNNER_TOKEN or --token is required.");
	process.exit(1);
}

const supervisor = new RusubanSupervisor({
	coordinatorWssUrl,
	runnerName,
	runnerToken,
	runnerSecret: process.env.RUSUBAN_RUNNER_SECRET,
	trust,
	ipcEndpoint,
	otaPublicKeyPem: process.env.RUSUBAN_OTA_PUBLIC_KEY_PEM?.replaceAll("\\n", "\n"),
	otaExpectedTeamId: process.env.RUSUBAN_OTA_TEAM_ID,
	allowDevAdhocOta: process.env.RUSUBAN_OTA_ALLOW_DEV_ADHOC === "1",
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		void supervisor.stop().finally(() => process.exit(0));
	});
}

await supervisor.start();
