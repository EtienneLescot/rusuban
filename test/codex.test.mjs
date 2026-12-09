import "./tmp-root.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { builtInDeny, executeRun, requestRun, runner } from "../src/agents.mjs";
import { runCodex } from "../src/codex.mjs";
import { untrustProject } from "../src/codex-app-server.mjs";
import { codexDenial } from "../src/codex-policy.mjs";
import { desktopQaServer } from "../src/desktop-qa.mjs";
import {
	homeDir,
	homePath,
	loadConfig,
	providerOf,
	read,
	runModelOf,
	saveConfig,
	write,
} from "../src/home.mjs";
import { hubState, readPage, replyTo, scanHub } from "../src/hub.mjs";
import { agentsState, stateOf } from "../src/server.mjs";
import { changeSetting, confirmRequest } from "../src/settings.mjs";

const command = [
	process.execPath,
	fileURLToPath(new URL("./fixtures/fake-codex-acp.mjs", import.meta.url)),
];
runner.launch = () => {};
let config;
let cwd;
let root;
const trace = () =>
	fs.readFileSync(process.env.FAKE_ACP_TRACE, "utf8").trim().split("\n").map(JSON.parse);
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "rusuban-codex-"));
	cwd = path.join(root, "checkout");
	fs.mkdirSync(cwd);
	process.env.RUSUBAN_HOME = path.join(root, "home");
	process.env.FAKE_ACP_TRACE = path.join(root, "acp.jsonl");
	process.env.FAKE_ACP_PROJECT = cwd;
	delete process.env.FAKE_ACP_NO_GUARD;
	delete process.env.FAKE_ACP_REJECT_MODEL;
	delete process.env.FAKE_ACP_LIMIT;
	config = saveConfig({
		version: 1,
		owner: { login: "alice" },
		provider: "codex",
		model: "claude-test",
		codexModel: "codex-test[high]",
		permissions: { mode: "allowlist", allow: ["Bash(gh issue view *)"] },
		limits: { maxWorkers: 1, maxRunMinutes: 2 },
		projects: [{ id: "demo", repos: [{ slug: "o/demo", checkout: cwd }] }],
	});
});

test("the owner confirms a provider change and keeps the model for each provider", () => {
	saveConfig({ ...config, provider: undefined, codexModel: undefined });
	const choice = { kind: "provider", provider: "codex", model: "codex-test[high]" };
	const requested = changeSetting(choice, { origin: "mcp-codex", by: "alice" });
	assert.equal(requested.state, "pending");
	assert.equal(providerOf(loadConfig()), "claude");
	assert.equal(runModelOf(loadConfig()), "claude-test");
	confirmRequest(requested.id, { allow: true, by: "alice" });
	assert.equal(providerOf(loadConfig()), "codex");
	assert.equal(runModelOf(loadConfig()), "codex-test[high]");
	assert.equal(runModelOf(loadConfig(), "claude"), "claude-test");
});

test("a run uses ACP, confirms the exact model and permits only the allowed command once", async () => {
	const { id } = requestRun({ kind: "task", project: "demo", mission: "Read issue seven.", cwd });
	const done = await executeRun(id, { command });
	assert.deepEqual(
		[done.state, done.provider, done.session, done.model, done.summary],
		["done", "codex", "rusuban-session", "codex-test[high]", "Codex completed the run ✓."],
	);
	assert.match(done.denials[0].reason, /shell rules/);
	const calls = trace();
	assert.deepEqual(
		calls
			.filter((m) => m.method === "session/set_config_option")
			.map((m) => [m.params.configId, m.params.value]),
		[
			["mode", "workspace-write"],
			["model", "codex-test"],
			["reasoning_effort", "high"],
		],
	);
	assert.deepEqual(
		calls.filter((m) => m.result?.outcome).map((m) => m.result.outcome.optionId),
		["decline", "allow_once"],
	);
});

test("ACP permission allows only the configured desktop tool once, correlated by the call ID", async () => {
	const run = "worker-20261209100000-a123";
	const mcp = desktopQaServer(run, "vivo");
	const result = await runCodex({
		prompt: "Check desktop QA.",
		cwd,
		logFile: path.join(root, "desktop.log"),
		env: { ...process.env, RUSUBAN_RUN: run },
		model: "codex-test[high]",
		command,
		wrapper: path.join(root, "wrapper"),
		mcpServers: [mcp],
		policy: { mode: "allowlist", allow: ["mcp__rusuban_desktop_qa__*"], deny: [] },
	});
	assert.equal(result.code, 0);
	assert.deepEqual(trace().find((m) => m.method === "session/new").params.mcpServers, [mcp]);
	assert.deepEqual(
		trace()
			.filter((m) => m.result?.outcome)
			.map((m) => [m.id, m.result.outcome.optionId]),
		[
			["desktop-1", "allow_once"],
			["desktop-2", "decline"],
			["desktop-3", "decline"],
		],
	);
});

test("a project's provider change routes its runs to ACP and leaves other projects on Claude", async () => {
	saveConfig({ ...config, provider: "claude", projects: [...config.projects, { id: "other" }] });
	const choice = { kind: "project.provider", project: "demo", provider: "codex" };
	const requested = changeSetting(choice, { origin: "cli", by: "alice" });
	assert.equal(requested.state, "pending");
	assert.equal(providerOf(loadConfig(), "demo"), "claude");
	confirmRequest(requested.id, { allow: true, by: "alice" });
	const ctx = { config: loadConfig(), dry: false, errors: new Map(), loops: new Map() };
	const state = stateOf(ctx, "demo");
	assert.deepEqual(
		[state.runProvider, state.runModel, state.defaultRunProvider],
		["codex", "codex-test[high]", "claude"],
	);
	const other = agentsState(ctx, "other");
	assert.deepEqual([other.runProvider, other.runModel], ["claude", "claude-test"]);

	process.env.FAKE_ACP_LIMIT = "1";
	const run = requestRun({ kind: "task", project: "demo", cwd, trigger: "schedule" });
	const limited = await executeRun(run.id, { command });
	assert.deepEqual([limited.state, limited.provider], ["limited", "codex"]);
	assert.equal(requestRun({ kind: "task", project: "demo", cwd }).state, "queued");
	assert.equal(requestRun({ kind: "task", project: "other", cwd }).state, "started");
});

test("missing permissions or a rejected model fail before prompting", async () => {
	for (const [flag, expected] of [
		["FAKE_ACP_NO_GUARD", /permissions hook/],
		["FAKE_ACP_REJECT_MODEL", /did not select model/],
	]) {
		process.env[flag] = "1";
		const { id } = requestRun({
			kind: "task",
			project: "demo",
			mission: "Check the project.",
			cwd,
		});
		const failed = await executeRun(id, { command });
		assert.equal(failed.state, "failed");
		assert.match(failed.summary, expected);
		delete process.env[flag];
	}
	assert.equal(
		trace().some((m) => m.method === "session/prompt"),
		false,
	);
});

test("a standalone test stays read-only even on a bypass host whose default is Claude", async () => {
	config = saveConfig({ ...config, provider: "claude", permissions: { mode: "bypass" } });
	const mission = "Use the supplied issue text and report its category.";
	const { id } = requestRun({
		kind: "task",
		project: "demo",
		provider: "codex",
		readOnly: true,
		mission,
	});
	const result = await executeRun(id, { command });
	assert.deepEqual([result.state, result.provider, result.readOnly], ["done", "codex", true]);
	const calls = trace();
	assert.equal(calls.find((m) => m.params?.configId === "mode").params.value, "read-only");
	assert.equal(calls.find((m) => m.method === "session/prompt").params.prompt[0].text, mission);
	assert.deepEqual(
		calls.filter((m) => m.result?.outcome).map((m) => m.result.outcome.optionId),
		["decline", "decline"],
	);
	assert.equal(providerOf(loadConfig()), "claude");
});

test("a Codex usage limit only holds Codex runs, even if ACP reported end_turn", async () => {
	process.env.FAKE_ACP_LIMIT = "1";
	const run = requestRun({ kind: "task", project: "demo", cwd });
	const limited = await executeRun(run.id, { command });
	assert.equal(limited.state, "limited");
	assert.equal(read("runs/limit.codex.json").until, limited.retryAt);
	assert.equal(requestRun({ kind: "task", project: "demo", cwd }).state, "queued");
	saveConfig({ ...config, provider: "claude" });
	assert.equal(
		requestRun({ kind: "task", project: "demo", cwd, lock: "demo.another-task" }).state,
		"started",
	);
});

test("Codex conversations use read-only replay and fork in Codex even after switching to Claude", async () => {
	write("projects/demo/live.json", { repos: { "o/demo": { issues: [{ repo: "o/demo", n: 7 }] } } });
	const index = await scanHub({ config, root: path.join(root, "claude"), codexCommand: command });
	const [conversation] = hubState(index, config).conversations;
	assert.equal(conversation.id, "codex-native");
	assert.equal(conversation.provider, "codex");
	assert.equal(conversation.origin, "codex");
	assert.deepEqual(
		(await readPage(index, conversation.id)).entries.map((entry) => entry.text),
		["Work on #7", "The code is ready ✓."],
	);
	assert.deepEqual(
		trace()
			.filter((m) => m.method === "_session/read")
			.map((m) => m.params.sessionId),
		["native"],
	);
	assert.equal(
		trace().some((m) => m.method === "session/load"),
		false,
	);
	config = saveConfig({ ...config, provider: "claude" });
	const { run, forked } = replyTo(
		index,
		conversation.id,
		"Continue this work.",
		requestRun,
		config,
	);
	assert.equal(forked, true);
	const done = await executeRun(run, { command });
	assert.deepEqual([done.state, done.provider, done.forkOf], ["done", "codex", "native"]);
	assert.equal(trace().find((m) => m.method === "session/fork").params.sessionId, "native");
	assert.equal(
		trace().find((m) => m.method === "session/prompt").params.prompt[0].text,
		"Continue this work.",
	);
});

test("Codex runs keep project configuration out and reject writes to the instance state", async () => {
	const message = untrustProject({
		method: "thread/start",
		params: {
			cwd,
			config: { projects: { [cwd]: { trust_level: "trusted" } }, model: "codex-test" },
		},
	});
	assert.equal(message.params.config.projects[cwd].trust_level, "untrusted");
	assert.equal(message.params.config.model, "codex-test");
	const policy = { mode: "bypass", deny: builtInDeny({ home: homeDir() }), allow: [] };
	const patch = (file) => ({
		command: `*** Begin Patch\n*** Add File: ${file}\n+example\n*** End Patch`,
	});
	assert.match(
		await codexDenial(policy, "apply_patch", patch(homePath("config.json")), cwd),
		/file rules/,
	);
	assert.equal(await codexDenial(policy, "apply_patch", patch("notes.txt"), cwd), null);
	const link = path.join(root, "alias");
	fs.symlinkSync(homeDir(), link, process.platform === "win32" ? "junction" : "dir");
	const aliasPolicy = { mode: "bypass", deny: builtInDeny({ home: link }), allow: [] };
	assert.match(
		await codexDenial(aliasPolicy, "apply_patch", patch(homePath("projects/demo/state.json")), cwd),
		/file rules/,
	);
});
