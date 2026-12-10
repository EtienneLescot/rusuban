import "./tmp-root.mjs";
import assert from "node:assert/strict";
import os from "node:os";
import { Readable } from "node:stream";
import { test } from "node:test";
import { desktopQaServer, serveDesktopQa } from "../src/desktop-qa.mjs";
import { desktopQaCommand, desktopQaMachine } from "../src/machines.mjs";

const run = "worker-20261209100000-a123";
const machine = {
	name: "vivo",
	os: "linux",
	ssh: "test-vivo",
	caps: ["desktop-qa"],
	agentUser: "rusuban",
	workspace: "~/rusuban-qa",
};
const worker = {
	id: run,
	kind: "worker",
	state: "running",
	desktopQa: machine.name,
	project: "demo",
	pid: 127,
};
const now = Date.parse("2026-12-09T10:00:00Z");
const lease = {
	machine: "vivo",
	run,
	project: "demo",
	pid: 127,
	instance: os.hostname(),
	expires: "2026-12-09T10:01:00Z",
};
const call = (id, name, args) => ({ id, method: "tools/call", params: { name, arguments: args } });

async function runProxy(requests, over = {}) {
	const responses = [];
	const calls = [];
	const client = {
		request: async (method, params) => {
			calls.push([method, params]);
			return method === "initialize"
				? { protocolVersion: "2024-11-05" }
				: { content: [{ type: "image", data: "example" }] };
		},
		notify: (method) => calls.push([method]),
		close: async () => calls.push(["close"]),
	};
	await serveDesktopQa(run, machine.name, {
		config: () => ({ machines: [machine] }),
		status: () => worker,
		input: Readable.from(requests.map((request) => `${JSON.stringify(request)}\n`)),
		output: { write: (line) => responses.push(JSON.parse(line)) },
		probe: async () => ({ lease }),
		now: () => now,
		alive: () => true,
		connect: () => client,
		...over,
	});
	return { responses, calls };
}

test("the desktop descriptor pins the worker and the machine in stdio arguments", () => {
	const descriptor = desktopQaServer(run, "vivo");
	assert.equal(descriptor.name, "rusuban_desktop_qa");
	assert.deepEqual(descriptor.args.slice(1), ["_desktop-qa", run, "vivo"]);
	assert.deepEqual(desktopQaCommand(machine, run).slice(-3), [
		"--",
		"test-vivo",
		`exec "$HOME"'/rusuban-qa/desktop-qa/start-mcp.sh' '${run}'`,
	]);
	assert.equal(desktopQaMachine({ machines: [{ ...machine, owner: "alice" }] }, "vivo"), undefined);
	assert.equal(desktopQaMachine({ machines: [{ ...machine, ssh: null }] }, "vivo"), undefined);
	assert.equal(desktopQaMachine({ machines: [{ ...machine, os: "freebsd" }] }, "vivo"), undefined);
	assert.equal(desktopQaMachine({ machines: [{ ...machine, caps: [] }] }, "vivo"), undefined);
});

test("dedicated native drivers use the configured SSH account and platform launcher", () => {
	const mac = { ...machine, name: "mac", os: "macos", ssh: "qa-mac" };
	const windows = { ...machine, name: "win-qa", os: "windows", ssh: "qa-win" };
	const config = { machines: [mac, windows] };
	assert.equal(desktopQaMachine(config, mac.name), mac);
	assert.equal(desktopQaMachine(config, windows.name), windows);
	assert.deepEqual(desktopQaCommand(mac, run).slice(-3), [
		"--",
		"qa-mac",
		`exec "$HOME"'/rusuban-qa/desktop-qa/start-mcp.sh' '${run}'`,
	]);
	const [ssh, noTTY, ...args] = desktopQaCommand(windows, run);
	assert.equal(ssh, "ssh");
	assert.equal(noTTY, "-T");
	assert.ok(args.includes(windows.agentUser));
	assert.equal(args.at(-2), windows.ssh);
	const encoded = args
		.at(-1)
		.match(/^powershell -NoProfile -NonInteractive -EncodedCommand (\S+)$/);
	assert.ok(encoded);
	assert.equal(
		Buffer.from(encoded[1], "base64").toString("utf16le"),
		[
			"$ErrorActionPreference = 'Stop'",
			String.raw`try { & (Join-Path $HOME 'rusuban-qa\desktop-qa\start-mcp.ps1') '${run}'; exit 0 }`,
			"catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }",
		].join("\n"),
	);
});

test("advertising tools needs no SSH; the proxy checks the worker lease before driver actions", async () => {
	let reads = 0;
	const { responses, calls } = await runProxy(
		[
			{ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
			{ id: 2, method: "tools/list" },
			call(3, "screenshot", { max_width: 800 }),
			call(4, "click", { x: 10, y: 20 }),
		],
		{
			probe: async () => ({ lease: ++reads <= 2 ? lease : { ...lease, run: "worker-other" } }),
		},
	);
	assert.ok(responses[1].result.tools.some((tool) => tool.name === "drag"));
	assert.ok(!responses[1].result.tools.some((tool) => tool.name.startsWith("setup")));
	assert.deepEqual(responses[2].result.content[0], { type: "image", data: "example" });
	assert.match(responses[3].result.content[0].text, /Acquire the desktop QA lease/);
	assert.deepEqual(
		calls.map(([method]) => method),
		["initialize", "notifications/initialized", "tools/call", "close"],
	);
});

test("the leased Linux proxy waits for a preceding click before relaying drag", async () => {
	const clickStarted = Promise.withResolvers();
	const clickFinished = Promise.withResolvers();
	const actions = [];
	const testRun = runProxy(
		[
			call(1, "click", { x: 10, y: 20 }),
			call(2, "drag", { start_x: 10, start_y: 20, end_x: 50, end_y: 80 }),
		],
		{
			connect: () => ({
				async request(method, { name }) {
					if (method === "initialize") return { protocolVersion: "2024-11-05" };
					actions.push(name);
					if (name === "click") {
						clickStarted.resolve();
						await clickFinished.promise;
					}
					return { content: [{ type: "text", text: name }] };
				},
				notify() {},
				async close() {},
			}),
		},
	);
	await clickStarted.promise;
	await new Promise(setImmediate);
	const beforeReply = [...actions];
	clickFinished.resolve();
	const { responses } = await testRun;
	assert.deepEqual(beforeReply, ["click"]);
	assert.deepEqual(actions, ["click", "drag"]);
	assert.deepEqual(
		responses.map(({ id }) => id),
		[1, 2],
	);
});

test("desktop lease probe failures allow a fresh attempt in the same assigned run", async () => {
	let probes = 0;
	const { responses, calls } = await runProxy(
		[call(1, "click", { x: 10, y: 20 }), call(2, "screenshot", { max_width: 800 })],
		{
			probe: async () =>
				++probes === 1 ? { lease: null, state: "offline", said: "SSH probe timed out" } : { lease },
		},
	);
	assert.equal(responses[0].result.isError, true);
	assert.match(responses[0].result.content[0].text, /Retry this tool in the assigned run/);
	assert.deepEqual(responses[1].result.content[0], { type: "image", data: "example" });
	assert.deepEqual(
		calls.filter(([method]) => method === "tools/call"),
		[["tools/call", { name: "screenshot", arguments: { max_width: 800 } }]],
	);
});

test("desktop tools reject invalid arguments, another project, expired leases and non-workers", async () => {
	const invalid = [
		{},
		{ probe: async () => ({ lease: { ...lease, project: "wrong" } }) },
		{ probe: async () => ({ lease: { ...lease, expires: "2026-12-09T09:00:00Z" } }) },
		{ status: () => ({ ...worker, kind: "judge" }) },
		{ probe: async () => ({ lease: { ...lease, machine: "wrong-machine" } }) },
		{ alive: () => false },
	];
	for (const [index, deps] of invalid.entries()) {
		const args = index ? { x: 10, y: 20 } : { x: 10, y: 20, terminal_command: "unexpected" };
		const { responses, calls } = await runProxy([call(1, "click", args)], deps);
		assert.equal(responses[0].result.isError, true);
		assert.deepEqual(calls, []);
	}
});

test("desktop transport errors include a bounded startup diagnostic", async () => {
	const { responses } = await runProxy([call(1, "doctor")], {
		connect: (_machine, onStderr) => ({
			async request() {
				onStderr(`${"x".repeat(500)}\nThe guest desktop pipe timed out.\r\n`);
				throw new Error("The desktop driver exited (1).");
			},
			async close() {},
		}),
	});
	const response = responses[0].result;
	assert.equal(response.isError, true);
	assert.match(response.content[0].text, /^The desktop driver exited \(1\)\./);
	assert.match(response.content[0].text, /The guest desktop pipe timed out\.$/);
	assert.ok(response.content[0].text.length < 400);
});

test("Windows desktop tools use a fresh connection for each operation", async () => {
	const connections = [];
	const { responses } = await runProxy([call(1, "doctor"), call(2, "list_windows")], {
		config: () => ({ machines: [{ ...machine, os: "windows" }] }),
		connect: () => {
			const calls = [];
			connections.push(calls);
			return {
				async request(method, { name }) {
					calls.push([method, name]);
					return { content: [{ type: "text", text: name }] };
				},
				async close() {
					calls.push(["close"]);
				},
			};
		},
	});
	assert.deepEqual(connections, [
		[["tools/call", "doctor"], ["close"]],
		[["tools/call", "list_windows"], ["close"]],
	]);
	assert.deepEqual(
		responses.map(({ result }) => result.content[0].text),
		["doctor", "list_windows"],
	);
});
