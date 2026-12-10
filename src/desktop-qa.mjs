import os from "node:os";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { connectCodex } from "./acp.mjs";
import { homeDir, loadConfig, read } from "./home.mjs";
import { desktopQaCommand, desktopQaMachine, isAlive, probeMachine } from "./machines.mjs";

export const DESKTOP_QA_MCP = "rusuban_desktop_qa";
const MCP_PROTOCOL = "2024-11-05";
const proxy = fileURLToPath(new URL("../bin/rusuban.mjs", import.meta.url));
const integer = { type: "integer" };
const number = { type: "number" };
const string = { type: "string" };
const point = { x: integer, y: integer };
const window = { window_id: integer };
const tool = (name, description, properties = {}, required = []) => ({
	name,
	description,
	inputSchema: { type: "object", properties, required, additionalProperties: false },
});
const tools = [
	tool("doctor", "Check the dedicated desktop driver."),
	tool(
		"launch_openscreen",
		"Start the installed signed OpenScreen in the dedicated macOS desktop with the legacy source picker.",
	),
	tool("list_windows", "List windows in the dedicated test desktop."),
	tool("activate_window", "Focus the test window by ID.", window, ["window_id"]),
	tool(
		"screenshot",
		"Capture the isolated desktop or a window. Coordinates use the original size.",
		{
			...window,
			max_width: integer,
			max_height: integer,
		},
	),
	tool(
		"click",
		"Click at desktop screen coordinates.",
		{ ...point, button: string, click_count: integer },
		["x", "y"],
	),
	tool(
		"drag",
		"Drag between desktop screen coordinates.",
		{
			start_x: integer,
			start_y: integer,
			end_x: integer,
			end_y: integer,
		},
		["start_x", "start_y", "end_x", "end_y"],
	),
	tool(
		"scroll",
		"Scroll at desktop screen coordinates.",
		{ ...point, direction: string, pages: number },
		["direction"],
	),
	tool("press_key", "Press a key in the focused test window.", { key: string }, ["key"]),
	tool("type_text", "Type in the focused test window.", { text: string }, ["text"]),
];

export function desktopQaToolOf(update) {
	const call = update.rawInput;
	return update._meta?.is_mcp_tool_call === true &&
		!call?.additionalPermissions &&
		call?.server === DESKTOP_QA_MCP &&
		tools.some(({ name }) => name === call.tool)
		? call.tool
		: null;
}

export function desktopQaServer(run, machine) {
	return {
		name: DESKTOP_QA_MCP,
		command: process.execPath,
		args: [proxy, "_desktop-qa", run, machine],
		env: [{ name: "RUSUBAN_HOME", value: homeDir() }],
	};
}

async function currentLease(run, machineName, { config, status, probe, now, alive }) {
	const machine = desktopQaMachine(config(), machineName);
	const worker = status(run);
	if (
		!machine ||
		worker?.id !== run ||
		worker.kind !== "worker" ||
		worker.state !== "running" ||
		worker.desktopQa !== machineName ||
		!Number.isInteger(worker.pid) ||
		worker.pid <= 0 ||
		!alive(worker.pid)
	)
		throw new Error("This run has no authorized desktop QA machine.");
	const { lease, state, said } = await probe(machine);
	if (state === "offline" || said)
		throw new Error(
			`Desktop QA could not verify the lease on ${machineName}. Retry this tool in the assigned run.`,
		);
	const expires = Date.parse(lease?.expires);
	if (
		lease?.instance !== os.hostname() ||
		lease.machine !== machineName ||
		lease?.run !== run ||
		lease.project !== worker.project ||
		lease.pid !== worker.pid ||
		!(expires > now())
	)
		throw new Error("Acquire the desktop QA lease in this run before using its tools.");
	return { machine, expires, since: lease.since };
}

function toolArgs(params) {
	const definition = tools.find((entry) => entry.name === params?.name);
	if (!definition) throw new Error("This desktop QA tool is unavailable.");
	const args = params.arguments ?? {};
	const { properties, required } = definition.inputSchema;
	if (
		typeof args !== "object" ||
		Array.isArray(args) ||
		required.some((key) => !Object.hasOwn(args, key)) ||
		Object.entries(args).some(([key, value]) => {
			if (!Object.hasOwn(properties, key)) return true;
			const { type } = properties[key];
			return type === "integer" ? !Number.isSafeInteger(value) : typeof value !== type;
		})
	)
		throw new Error("Invalid desktop QA tool arguments.");
	return { name: definition.name, arguments: args };
}

export async function serveDesktopQa(
	run,
	machineName,
	{
		input = process.stdin,
		output = process.stdout,
		config = loadConfig,
		status = (id) => read(`runs/${id}/status.json`, null),
		probe = probeMachine,
		now = Date.now,
		alive = isAlive,
		connect = (machine, onStderr) =>
			connectCodex({
				command: desktopQaCommand(machine, run),
				onStderr: machine.os === "windows" ? onStderr : undefined,
			}),
	} = {},
) {
	if (
		!/^worker-\d{14}-[a-z0-9]{4}$/.test(run ?? "") ||
		!/^[a-z0-9][a-z0-9-]{0,39}$/.test(machineName ?? "")
	)
		throw new Error("Invalid desktop QA worker or machine.");
	const send = (payload) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
	const deps = { config, status, probe, now, alive };
	let client;
	let since;
	let transportError = "";
	try {
		for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				send({ id: null, error: { code: -32700, message: "Invalid JSON" } });
				continue;
			}
			const { id, method, params } = message ?? {};
			if (id == null) continue;
			if (method === "initialize") {
				send({
					id,
					result: {
						protocolVersion: params?.protocolVersion ?? MCP_PROTOCOL,
						serverInfo: { name: DESKTOP_QA_MCP, version: "0.1.0" },
						capabilities: { tools: {} },
					},
				});
			} else if (method === "tools/list") {
				const machine = desktopQaMachine(config(), machineName);
				const visible = tools.filter(
					(entry) => entry.name !== "launch_openscreen" || machine?.os === "macos",
				);
				send({ id, result: { tools: visible } });
			} else if (method === "ping") send({ id, result: {} });
			else if (method === "tools/call") {
				try {
					const args = toolArgs(params);
					let lease = await currentLease(run, machineName, deps);
					const oneRequestPerConnection = lease.machine.os === "windows";
					if (args.name === "launch_openscreen" && lease.machine.os !== "macos")
						throw new Error("The installed OpenScreen launcher is available on macOS only.");
					if (client && since !== lease.since) {
						await client.close();
						client = undefined;
					}
					if (!client) {
						since = lease.since;
						transportError = "";
						client = connect(lease.machine, (chunk) => {
							transportError = (transportError + chunk).slice(-320);
						});
						// The Windows SSH launcher forwards one operation and exits after its reply.
						if (!oneRequestPerConnection) {
							const hello = await client.request(
								"initialize",
								{
									protocolVersion: MCP_PROTOCOL,
									clientInfo: { name: DESKTOP_QA_MCP, version: "0.1.0" },
									capabilities: {},
								},
								Math.max(1, Math.min(20_000, lease.expires - now())),
							);
							if (hello.protocolVersion !== MCP_PROTOCOL)
								throw new Error("The desktop QA driver reported an unsupported protocol.");
							client.notify("notifications/initialized");
							lease = await currentLease(run, machineName, deps);
							if (lease.since !== since) throw new Error("The desktop QA lease changed.");
						}
					}
					const result = await client.request(
						"tools/call",
						args,
						Math.max(1, Math.min(30_000, lease.expires - now())),
					);
					if (oneRequestPerConnection) {
						await client.close();
						client = undefined;
					}
					send({ id, result });
					transportError = "";
				} catch (error) {
					await client?.close();
					client = undefined;
					const details = transportError.trim().replace(/\s+/g, " ");
					transportError = "";
					const text = details ? `${error.message} ${details}` : error.message;
					send({ id, result: { isError: true, content: [{ type: "text", text }] } });
				}
			} else send({ id, error: { code: -32601, message: "Unknown desktop QA method" } });
		}
	} finally {
		await client?.close();
	}
}
