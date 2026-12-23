#!/usr/bin/env node
import { RusubanGuiAgent } from "./gui-agent.js";

function readArg(flag: string): string | undefined {
	const idx = process.argv.indexOf(flag);
	return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const agent = new RusubanGuiAgent({
	ipcEndpoint: readArg("--ipc") ?? process.env.RUSUBAN_IPC_ENDPOINT,
	preferCua: process.argv.includes("--prefer-cua") || process.env.RUSUBAN_PREFER_CUA === "1",
	cuaBin: readArg("--cua-bin") ?? process.env.RUSUBAN_CUA_BIN,
	omniparserUrl: readArg("--omniparser-url") ?? process.env.RUSUBAN_OMNIPARSER_URL,
	omniparserApiKey: process.env.RUSUBAN_OMNIPARSER_API_KEY,
	macosGuiBinary: process.env.RUSUBAN_MACOS_GUI_BIN,
	macosGuiSocket: readArg("--macos-gui-socket") ?? process.env.RUSUBAN_MACOS_GUI_SOCKET,
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		void agent.stop().finally(() => process.exit(0));
	});
}

await agent.start();
