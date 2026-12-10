// Agents are headless Claude Code or Codex sessions. Every run carries the built-in deny
// rules, whatever the host's permission profile: agents never merge, never push to a default branch
// and never edit the instance's state. The server is the only merger. Every run goes through
// requestRun and executeRun (FR-030).
//
// A run is requested, then executed by a detached runner process, so it outlives the daemon that
// asked for it. Runs of one lock group go one after the other, in order of request. Its prompt is
// built when it starts, so a run that waited in a queue sees the latest state.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCodex } from "./codex.mjs";
import { desktopQaServer } from "./desktop-qa.mjs";
import {
	append,
	homeDir,
	homePath,
	journal,
	loadConfig,
	MODEL,
	providerOf,
	read,
	readJsonl,
	runModelOf,
	write,
} from "./home.mjs";
import { desktopQaMachine, lastProbes, releaseLease, releaseRun, waitLease } from "./machines.mjs";
import { flatten, pendingAnswers, refusedOf, todoOf } from "./model.mjs";
import { ruleTreesOf } from "./rules.mjs";
import { lowOnRoom, prepareWorktree, ROOM, releaseFiles, WSL_WORK, workDirOf } from "./workers.mjs";

const BIN = fileURLToPath(new URL("../bin/rusuban.mjs", import.meta.url));
const PROMPTS = new URL("./prompts/", import.meta.url);
const firstLine = (e) =>
	String(e?.stderr || e?.message || e)
		.trim()
		.split("\n")[0];

// ── Permissions ───────────────────────────────────────────────────────────────────────────────
// Claude Code path rules take POSIX paths, a Windows drive written /c: `Edit(//c/Users/…/**)`.
// An Edit rule also covers the Write tool (checked on Claude Code 2.1.302).
export function editRule(target, folder = true) {
	const posix = path
		.resolve(target)
		.replace(/\\/g, "/")
		.replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
	return `Edit(/${posix}${folder ? "/**" : ""})`;
}

// The instance's state under its home, denied to the agents' file tools. Their own folders there stay
// theirs: `scratch/` (judge, act, task) and the workers' `worktrees/` and `repos/`.
const STATE = [
	"config.json",
	"config.json.seal",
	"automerge.json",
	"projects",
	"runs",
	"hub",
	"leases",
	"tasks",
	"bin",
];

// The commands of contracts/cli.md that belong to the owner; the agent CLI refuses them inside a run.
export const OWNER_COMMANDS = [
	"project",
	"task",
	"start",
	"permissions",
	"provider",
	"model",
	"codex",
	"machine",
	"channel",
	"remote",
	"service",
	"init",
	"mcp",
];

// The files of the owner's settings and answers, denied to the shell too: whoever writes them answers
// a card or arms the switch. These names are Rusuban's own; `config.json` is denied only next to the
// home's name, being a common file name in the repos workers change.
const SHELL_STATE = ["automerge.json", "answers.jsonl", "pending.json"];

// ponytail: deny rules match command text; an agent that hides a merge or a push behind a variable
// or another tool gets through, and so does one that reaches the dashboard or the owner's files by a
// spelling the rules do not name. The server flags merges and pushes it did not make (research R3);
// an agent-only token, and agents under their own OS account or a sandbox, close the gap after v1.
// A `git push` to a default branch is git's to resolve, then the runs' pre-push hook refuses it
// (`pushRefusal`); without that hook (`pushHook` false), the rules name the branch instead.
export function builtInDeny({
	home = homeDir(),
	defaultBranches = [],
	port = null,
	pushHook = false,
} = {}) {
	const rules = [
		"Bash(gh pr merge*)",
		"Bash(gh api*merge*)", // REST /merge and /merges, GraphQL mergePullRequest
		"Bash(gh api*Merge*)", // GraphQL enablePullRequestAutoMerge and the like
		"Bash(git push*--all*)",
		"Bash(git push*--mirror*)",
		// What would skip the pre-push hook: `--no-verify`, and hooks or config of the agent's own.
		...(pushHook
			? ["Bash(git push*--no-v*)", "Bash(*hooksPath*)", "Bash(*hookspath*)", "Bash(*GIT_CONFIG*)"]
			: []),
		// The owner's settings (FR-095): no agent adds a project, turns its bypass on, starts a task or
		// reaches Rusuban's own MCP server.
		...OWNER_COMMANDS.map((c) => `Bash(rusuban ${c}*)`),
		"Bash(rusuban _codex-*)",
		"mcp__rusuban",
		...STATE.map((name) => editRule(path.join(home, name), !name.includes("."))),
		// The shell reaches neither the dashboard's API, on this machine or through the tailnet, nor
		// the owner's files: a speed bump under the bypass profile, not a barrier (docs/security.md).
		...(port ? [`Bash(*:${port}*)`] : []),
		"Bash(*.ts.net*)",
		`Bash(*${path.basename(home)}*config.json*)`,
		...SHELL_STATE.map((name) => `Bash(*${name}*)`),
	];
	for (const b of new Set(defaultBranches.filter(Boolean))) {
		rules.push(`Bash(gh api*git/refs/heads/${b}*)`);
		if (!pushHook)
			rules.push(
				`Bash(git push* ${b})`,
				`Bash(git push* ${b} *)`,
				`Bash(git push*:${b})`,
				`Bash(git push*:${b} *)`,
				`Bash(git push* +${b})`,
				`Bash(git push* +${b} *)`,
				`Bash(git push*refs/heads/${b}*)`,
			);
	}
	return rules;
}

// ── Pushes (the runs' pre-push hook) ──────────────────────────────────────────────────────────
// `owner/repo` of a GitHub remote, in lower case, from an https, ssh or scp-like URL; else null.
export const githubSlug = (url) =>
	/^(?:(?:https?|ssh|git):\/\/)?(?:[^@/]+@)?(?:ssh\.)?github\.com(?::\d+)?[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i
		.exec(url ?? "")
		?.slice(1)
		.join("/")
		.toLowerCase() ?? null;

// Null when git may push these refs to this URL, else why not. No push reaches a branch named like a
// project repo's default branch (`main` and `master` too while one is unknown), on any remote: git
// resolved the remote's name, the URL and the refspecs before calling the hook, so none of them can
// hide where the push goes. The exception is an open PR's head on a contributor's fork, which may be
// their `main`: GitHub lets a maintainer push there, and it is not the project's branch.
export function pushRefusal({ url, refs, repos }) {
	const known = repos.map((r) => r.defaultBranch);
	const names = new Set(known.filter(Boolean));
	if (known.some((b) => !b)) names.add("main").add("master");
	const target = githubSlug(url);
	const own = repos.some((r) => r.slug.toLowerCase() === target);
	for (const ref of refs) {
		const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
		if (!names.has(branch)) continue;
		const head = (p) => p.headRef === branch && p.headRepo?.toLowerCase() === target;
		if (target && !own && repos.some((r) => r.prs?.some(head))) continue;
		return `Rusuban refuses this push: ${branch} is a project's default branch, which takes no push from an agent. Only an open PR's head on a contributor's fork may be named ${branch}, and ${target ? `${target}:${branch}` : url} is not one.`;
	}
	return null;
}

// What git hands its pre-push hook: the remote's URL, and one line per ref on stdin, the remote's ref
// third. Every project repo comes with what the daemon last read of it.
export function checkPush(url, input, config = loadConfig()) {
	const repos = config.projects.flatMap((p) => {
		const live = read(`projects/${p.id}/live.json`, {});
		return p.repos.map(({ slug }) => ({ slug, ...live.repos?.[slug] }));
	});
	const refs = input
		.split("\n")
		.map((line) => line.trim().split(/\s+/)[2])
		.filter(Boolean);
	return pushRefusal({ url, refs, repos });
}

// Git before 2.31 ignores GIT_CONFIG_COUNT, and with it the runs' hooks: the deny rules then name the
// branch, a fork's too. Asked once per process.
let honored;
export function pushHookWorks() {
	if (honored === undefined)
		try {
			const env = { ...process.env, GIT_CONFIG_COUNT: "1" };
			Object.assign(env, { GIT_CONFIG_KEY_0: "rusuban.hook", GIT_CONFIG_VALUE_0: "on" });
			const out = execFileSync("git", ["config", "--get", "rusuban.hook"], {
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
			});
			honored = out.trim() === "on";
		} catch {
			honored = false;
		}
	return honored;
}

// The hooks git runs in every run (`core.hooksPath`): pre-push asks Rusuban first, then each runs the
// repo's own hook as git would have. ponytail: reference-transaction and post-index-change are left
// out, git runs them on every ref and index write, and so is push-to-checkout, whose mere presence
// replaces git's own update; a repo's own hooks of those kinds do not run in a run.
const HOOKS = [
	"applypatch-msg",
	"pre-applypatch",
	"post-applypatch",
	"pre-commit",
	"pre-merge-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"pre-rebase",
	"post-checkout",
	"post-merge",
	"pre-push",
	"pre-receive",
	"update",
	"proc-receive",
	"post-receive",
	"post-update",
	"pre-auto-gc",
	"post-rewrite",
	"sendemail-validate",
];
const posix = (p) => p.replace(/\\/g, "/");
export function hookDir() {
	const dir = homePath("bin/hooks");
	fs.mkdirSync(dir, { recursive: true });
	// The home is written in: a run that changes RUSUBAN_HOME does not change what the hook reads.
	const script = `#!/bin/sh
# Written by Rusuban for its runs. The repo's own hook runs after, as git would have run it.
name=\${0##*/}
if [ "$name" = pre-push ]; then
	input=$(cat)
	[ -z "$input" ] || input="$input
"
	printf %s "$input" | RUSUBAN_HOME="${posix(path.resolve(homeDir()))}" "${posix(process.execPath)}" "${posix(BIN)}" pre-push "$@" || exit 1
fi
own=$(GIT_CONFIG_COUNT=0 git rev-parse --git-path "hooks/$name") && [ -x "$own" ] || exit 0
[ "$name" = pre-push ] || exec "$own" "$@"
printf %s "$input" | "$own" "$@"
`;
	for (const name of HOOKS) {
		const file = path.join(dir, name);
		let old = null;
		try {
			old = fs.readFileSync(file, "utf8");
		} catch {}
		if (old !== script) fs.writeFileSync(file, script, { mode: 0o755 });
	}
	return posix(dir);
}

// The owner's profile decides what agents may run on this host (FR-025); the built-in deny rules
// come on top of it, and the owner's own deny rules add to them, never replace them. Only the owner's
// user settings load: a repo's own `.claude` settings (hooks, permissions) never reach a run, so
// whoever can merge in a repo gains no shell on the host. The agent CLI is allowed in both profiles:
// it is how every run reports.
// T110: with a person's desktop registered, Claude Code passes each Bash command of a run to
// `rusuban guard` first, which refuses the desktop to a run that does not hold its lease.
const GUARD = JSON.stringify({
	hooks: {
		PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "rusuban guard" }] }],
	},
});
export function permissionArgs(permissions, context = {}) {
	const deny = [...builtInDeny(context), ...(permissions?.deny ?? [])];
	const sources = ["--setting-sources", "user", ...(context.guard ? ["--settings", GUARD] : [])];
	if (permissions?.mode === "bypass")
		return [...sources, "--dangerously-skip-permissions", "--disallowedTools", ...deny];
	if (permissions?.mode === "allowlist")
		return [
			...sources,
			"--permission-mode",
			"dontAsk",
			"--allowedTools",
			"Bash(rusuban *)",
			...(permissions.allow ?? []),
			"--disallowedTools",
			...deny,
		];
	throw new Error('permissions.mode must be "bypass" or "allowlist"');
}

// ── Prompts (contracts/project-files.md) ──────────────────────────────────────────────────────
const PARTS = {
	judge: ["judge", "formats"],
	act: ["act", "formats"],
	task: ["task", "formats"],
	worker: ["worker"],
	// A reply to a conversation is not assembled: the person's text goes as is to the resumed session.
	reply: [],
};
const promptOf = (name) => fs.readFileSync(new URL(`${name}.md`, PROMPTS), "utf8").trim();
// What deserves a card is the product's to say, in the judge's prompt: its own part, the card
// formats and the safety frame. Every card carries their fingerprint, and an open card written
// under another one is judged again, once (FR-101). Line endings do not count: a checkout that
// turns them into CRLF writes the same cards.
export const CARD_RULES = crypto
	.createHash("sha256")
	.update(["judge", "formats", "frame"].map(promptOf).join("\n").replace(/\r\n/g, "\n"))
	.digest("hex")
	.slice(0, 12);
export const coordinatorLock = (project) => `${project}.coordinator`;
export const scratchOf = (project) => homePath(`scratch/${project}`);

// What a coordinator run is handed: the answers to carry out, and the requests and worker reports no
// coordinator run has finished yet (`consumed.json` counts those done).
export function pendingOf(project) {
	const dir = `projects/${project}`;
	const done = read(`${dir}/consumed.json`, {});
	return {
		answers: pendingAnswers(
			read(`${dir}/judgment.json`, { items: {} }),
			readJsonl(`${dir}/answers.jsonl`),
		),
		asks: readJsonl(`${dir}/asks.jsonl`).slice(done.asks ?? 0),
		reports: readJsonl(`${dir}/reports.jsonl`).slice(done.reports ?? 0),
	};
}

const list = (items, line) => (items.length ? items.map(line) : ["None."]);
const STARTED = {
	schedule: "at its time",
	button: "by the owner, from the dashboard",
	manual: "by the owner, from the command line",
	retry: "again, its last run having been cut short",
};

// The machines as the daemon last probed them (T072): the copy the page shows, not a second one.
const OS_NAME = { windows: "Windows", macos: "macOS", linux: "Linux" };
function machinesContext(config) {
	if (!config.machines?.length) return ["- Machines: none registered."];
	const probes = new Map((lastProbes()?.probes ?? []).map((p) => [p.name, p]));
	const stateOf = (p) =>
		!p
			? "not probed yet"
			: p.state === "offline"
				? "offline"
				: p.lease
					? `held by run \`${p.lease.run}\` until ${p.lease.expires}`
					: "free";
	return [
		"- Machines, each taken with `rusuban lease` (see your prompt), as last probed:",
		...config.machines.map((m) => {
			const reach = m.ssh ? `\`ssh -l ${m.agentUser} ${m.ssh}\`` : "this host";
			const caps = m.caps.length ? `, ${m.caps.join(", ")}` : "";
			const desk = m.owner ? `, @${m.owner}'s desktop: a lease asks them first` : "";
			return `  - ${m.name}: ${OS_NAME[m.os]}, ${reach}, workspace \`${m.workspace}\`${caps}${desk}; ${stateOf(probes.get(m.name))}.`;
		}),
	];
}

function contextOf({ p, kind, run, config, pending, task }) {
	const dir = `projects/${p.id}`;
	const live = read(`${dir}/live.json`, { repos: {} });
	const rules = read(`${dir}/rules.json`, {});
	const judgment = read(`${dir}/judgment.json`, { items: {} });
	const out = [
		"# Context",
		"",
		`- Project: ${p.title} (\`${p.id}\`).`,
		`- Owner: @${config.owner.login}.`,
		...p.repos.map(({ slug }) => {
			const r = rules[slug];
			const locks = r?.errors?.length
				? `an invalid locks.json (${r.errors.join("; ")}), so nothing merges`
				: r?.locks
					? `locks \`${JSON.stringify(r.locks)}\``
					: "no locks.json";
			const own = r?.files?.length ? `rules ${r.files.map((f) => f.name).join(", ")}` : "no rules";
			return `- Repo ${slug}: default branch \`${live.repos?.[slug]?.defaultBranch ?? "unknown"}\`, ${own}, ${locks}.`;
		}),
		...machinesContext(config),
		`- This run: \`${run}\`, a ${kind} run${task ? ` of the task \`${task.id}\` (“${task.title}”), started ${STARTED[task.trigger] ?? task.trigger}` : ""}. The agent CLI is \`rusuban\` (also \`node "${BIN}"\`).`,
		...(kind === "worker" && run
			? [
					`- Your work folder: \`${workDirOf(run, config)}\`${process.platform === "win32" ? `; in WSL, \`~/${WSL_WORK}/${run}\`` : ""}.`,
				]
			: []),
		"",
		"## Open cards",
		"",
		...list(
			[
				...Object.entries(judgment.items ?? {})
					.filter(([, j]) => j.decision && !j.decision.resolvedAt)
					.map(([k, j]) => `- ${k}, to @${j.decision.to}: ${j.decision.q}`),
				...Object.values(judgment.proposals ?? {})
					.filter((r) => !r.resolvedAt)
					.map((r) => `- Rule proposal \`${r.id}\`, for ${r.items.join(", ")}: ${r.q}`),
			],
			(line) => line,
		),
	];
	if (pending)
		out.push(
			"",
			"## Answers to carry out",
			"",
			...list(pending.answers, (a) => {
				const o = a.chosen;
				const chose = o
					? `chose "${o.label}"${o.merge ? ", a merge order the server carries out" : ""}. Effect: ${o.effect}${o.message ? ` Message: ${o.message}` : ""}`
					: "answered freely";
				const what = a.rule
					? `Rule proposal \`${a.card}\` ("${a.q}") for ${a.items.join(", ")}, its rule for ${a.repo}'s ${a.file}: "${a.rule}"`
					: `${a.item}, card \`${a.card}\` ("${a.q}")`;
				return `- ${what}: @${a.by ?? config.owner.login} ${chose}${a.note ? ` Note: ${a.note}` : ""}`;
			}),
			"",
			"## Requests from the owner",
			"",
			...list(pending.asks, (a) => `- ${a.at}${a.item ? `, on ${a.item}` : ""}: ${a.text}`),
			"",
			"## Worker reports",
			"",
			...list(
				pending.reports,
				(r) =>
					`- Worker \`${r.worker}\` (run \`${r.run}\`) on ${r.item} ended ${r.state}: ${r.text}`,
			),
		);
	return out.join("\n");
}

// A run's prompt: the product prompt of its kind, the safety frame, the project's rules verbatim with
// their source, the context, then the run's own mission or task.
export function assemblePrompt({
	kind,
	project,
	mission = "",
	config,
	run,
	pending = null,
	task = null,
	desktopQa = null,
	rules = read(`projects/${project}/rules.json`, {}),
}) {
	const p = config.projects.find((x) => x.id === project);
	if (!p) throw new Error(`unknown project "${project}"`);
	const parts = [...PARTS[kind].map(promptOf), promptOf("frame")];
	const ruled = p.repos.map((r) => r.slug).filter((s) => rules[s]?.files?.length);
	for (const slug of ruled)
		parts.push(
			[
				`# Project rules: ${slug}@${rules[slug].treeSha}:.rusuban/rules/`,
				...rules[slug].files.map((f) => `## ${f.name}\n\n${f.text.trim()}`),
			].join("\n\n"),
		);
	if (!p.repos.length)
		parts.push(
			"# Project rules\n\nThis project has no repo: no rules come from GitHub, and nothing is judged or merged. Its tasks, and the owner's own requests and answers in the context, are yours to carry out as they say.",
		);
	else if (!ruled.length)
		parts.push(
			"# Project rules\n\nNo repo of this project has rules yet: do nothing autonomous. Only the owner's own requests and answers in the context are yours to carry out.",
		);
	parts.push(contextOf({ p, kind, run, config, pending, task }));
	if (desktopQa)
		parts.push(
			[
				"# Desktop QA",
				"",
				`Rusuban has already reserved ${desktopQa} for run ${run} and releases it at the end. Use rusuban_desktop_qa in its enrolled graphical test session. Give that same run ID to the machine's configured launcher if it needs one.`,
				"",
				"The existing desktop lease covers testing staged artifacts. Reserve `rusuban lease --repo` for separate remote shell work that needs a source checkout. Record the platform and any display or hardware limits in the evidence.",
			].join("\n"),
		);
	if (mission.trim())
		parts.push(`# Your ${kind === "task" ? "task" : "mission"}\n\n${mission.trim()}`);
	return `${parts.join("\n\n---\n\n")}\n`;
}

// ── One headless session ──────────────────────────────────────────────────────────────────────
const clock = () => new Date().toLocaleTimeString("en-GB", { hour12: false });
const short = (v, n = 160) => {
	const s = typeof v === "string" ? v : JSON.stringify(v);
	return s.length > n ? `${s.slice(0, n)}…` : s;
};

// A Claude usage limit, as `claude -p` reports it, with the reset time when the message gives one
// (research R14): "…limit reached|1767225600", or "…resets 3pm".
export function usageLimitOf(text, now = new Date()) {
	const s = String(text ?? "");
	if (!/usage limit|limit reached|hit your limit|limit will reset/i.test(s)) return null;
	const epoch = /\|(\d{10})\b/.exec(s);
	if (epoch) return { resetAt: new Date(Number(epoch[1]) * 1000).toISOString() };
	const m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(s);
	if (!m) return { resetAt: null };
	const at = new Date(now);
	const pm = m[3]?.toLowerCase() === "pm";
	at.setHours((Number(m[1]) % (m[3] ? 12 : 24)) + (pm ? 12 : 0), Number(m[2] ?? 0), 0, 0);
	if (at <= now) at.setDate(at.getDate() + 1);
	return { resetAt: at.toISOString() };
}

// Without a model in config.json no run starts: never one on Claude Code's default (FR-098).
export const NO_MODEL =
	"No model is set for the runs, so none starts: rusuban model <id> sets one.";

// Whether Claude Code is logged in, from `claude auth status`; null when it does not answer. Logged
// out, it exits 1 with its JSON saying so: an answer, not a failure (T078).
export function claudeLoggedIn({ exec = execFileSync } = {}) {
	let out;
	try {
		out = exec("claude", ["auth", "status"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
	} catch (e) {
		if (e.status !== 1) return null;
		out = e.stdout;
	}
	try {
		return JSON.parse(out).loggedIn === true;
	} catch {
		return null;
	}
}

// `claude -p` with the prompt on stdin (no command-line length limit), stream-json so each step
// is written as it comes, in plain words and timestamped, to the log the dashboard shows live.
// Every run starts here, always on the model it is given.
export function runClaude({
	prompt,
	cwd,
	logFile,
	model,
	args = [],
	env = process.env,
	command = ["claude"],
	maxMinutes = 150,
	onSession,
	onStep,
	onDone,
}) {
	if (!MODEL.test(model ?? "")) throw new Error(NO_MODEL);
	const log = fs.openSync(logFile, "a");
	const line = (text) => fs.writeSync(log, `${clock()}  ${text}\n`);
	const [cmd, ...pre] = command;
	const head = ["-p", "--model", model, "--output-format", "stream-json", "--verbose"];
	const child = spawn(cmd, [...pre, ...head, ...args], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	child.stdin.on("error", () => {}); // claude may exit before it reads its prompt
	child.stdin.end(prompt);
	// ponytail: a timeout kills claude, not the tools it started; kill the process tree if one hangs.
	const killer = setTimeout(() => child.kill(), maxMinutes * 60000);
	let result = null;
	let denials = [];
	let limit = null;
	let loggedOut = false;
	const onEvent = (e) => {
		// The session id: `claude --resume <id>` in the same folder reopens the conversation.
		// The model is the one the session says it runs on: a gap with the one asked shows.
		if (e.type === "system" && e.subtype === "init" && e.session_id)
			onSession?.(e.session_id, e.model ?? null);
		// Claude Code's login no longer works (expired, revoked): it says so on the message it makes up.
		if (e.type === "assistant" && e.error === "authentication_failed") loggedOut = true;
		if (e.type === "assistant")
			for (const c of e.message?.content ?? []) {
				if (c.type === "text" && c.text.trim()) {
					const text = c.text.trim().replace(/\n+/g, " ⏎ ");
					line(text);
					onStep?.(text, false);
				}
				if (c.type === "tool_use") {
					const i = c.input ?? {};
					line(
						`→ ${c.name} ${short(i.command ?? i.description ?? i.file_path ?? i.pattern ?? i.prompt ?? i)}`,
					);
					onStep?.(`using ${c.name}`, true);
				}
			}
		if (e.type === "result") {
			// Not yet the end: with a background task, claude -p hands back to the model, which writes
			// another answer. The end is the process exit.
			result = e.result ?? null;
			if (e.is_error) limit = usageLimitOf(result);
			denials = (e.permission_denials ?? []).map((d) => ({
				tool: d.tool_name,
				input: short(d.tool_input?.command ?? d.tool_input?.file_path ?? d.tool_input, 200),
			}));
			for (const d of denials) line(`denied: ${d.tool} ${d.input}`);
			line(
				`result: ${e.is_error ? "error" : "ok"}, ${Math.round((e.duration_ms ?? 0) / 1000)} s, ${e.num_turns ?? "?"} turns`,
			);
		}
	};
	let buf = "";
	child.stdout.setEncoding("utf8"); // a character split across two chunks stays whole
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buf += chunk;
		const lines = buf.split("\n");
		buf = lines.pop();
		for (const l of lines) {
			if (!l.trim()) continue;
			try {
				onEvent(JSON.parse(l));
			} catch {
				line(l);
			}
		}
	});
	child.stderr.on("data", (chunk) => line(`[stderr] ${String(chunk).trim()}`));
	let finished = false;
	const finish = (code) => {
		if (finished) return; // "error" then "close" can both arrive
		finished = true;
		clearTimeout(killer);
		fs.closeSync(log);
		onDone?.(code, (result ?? "").trim() || "No final answer: see the log.", {
			denials,
			limit,
			loggedOut,
		});
	};
	child.on("error", (e) => {
		line(`could not start ${cmd}: ${e.message}`);
		finish(-1);
	});
	child.on("close", (code) => finish(code ?? -1));
	return child;
}

// ── Runs, lock groups and their queues ────────────────────────────────────────────────────────
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === "EPERM";
	}
};
const SAFE = /^[\w.-]+$/;
const statusName = (id) => `runs/${id}/status.json`;
const lockName = (lock) => `runs/locks/${lock}.json`;
const queueName = (lock) => `runs/locks/${lock}.queue.json`;
// Each provider has its own usage hold. A logged-out Claude Code holds its queues until sign-in.
const LIMIT = "runs/limit.json";
const limitFile = (provider) => (provider === "codex" ? "runs/limit.codex.json" : LIMIT);
const limitedUntil = (provider) => {
	const hold = read(limitFile(provider), {});
	return hold.login ? Number.POSITIVE_INFINITY : Date.parse(hold.until ?? "") || 0;
};
const BACKOFF_MIN = [5, 15, 60];
// Replies and read-only tests use the exact prompt supplied by their caller.
const DIRECT_PROMPT = Symbol("direct prompt");

export const newRunId = (kind) =>
	`${kind}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${crypto.randomBytes(2).toString("hex")}`;

// Who holds a lock group, if that process still lives: { pid, run, since }.
export function holder(lock) {
	const h = read(lockName(lock), null);
	return h && alive(h.pid) ? h : null;
}
export const queued = (lock) => read(queueName(lock), []);

// A run's status, read again only when its file changed: the page lists every run at each update,
// and on Windows opening a file costs far more than looking at its time and size. A run settled
// (ended, or its retry asked for) is never written again, so listing the runs does not even look
// at it: a run is a directory of runs/, which the listing reads. The inode distinguishes atomic replacements with the same timestamp and length.
const statuses = new Map(); // status file → { key, status }
const settled = (s) =>
	!!s.retriedBy || (!!s.endedAt && !["queued", "running", "limited"].includes(s.state));
function statusOf(id, listed, file = homePath(statusName(id))) {
	const hit = statuses.get(file);
	if (listed && hit?.status && settled(hit.status)) return hit.status;
	let st;
	try {
		st = fs.statSync(file);
	} catch {
		statuses.delete(file);
		return null;
	}
	const key = `${st.ino}:${st.mtimeMs}:${st.size}`;
	if (hit?.key === key) return hit.status;
	const status = read(statusName(id), null);
	statuses.set(file, { key, status });
	return status;
}
// A copy, so a caller's change stays its own; a running run whose process died is interrupted.
const runOf = (status) => {
	if (!status) return null;
	const s = { ...status };
	if (s.state === "running" && !alive(s.pid)) s.state = "interrupted";
	return s;
};
export const readRun = (id) => runOf(statusOf(id, false));

// Every run's status, newest first.
function scanRuns() {
	const dir = homePath("runs");
	let ids = [];
	try {
		ids = fs.readdirSync(dir).filter((d) => d !== "locks" && !d.endsWith(".json"));
	} catch {}
	return ids
		.map((id) => statusOf(id, true, `${dir}${path.sep}${id}${path.sep}status.json`))
		.filter(Boolean)
		.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}
// A page update asks for the runs several times (its project's state, the Agents view, the tasks,
// the conversations): one listing serves it all, taken as it starts and dropped as it ends. Nothing
// else runs meanwhile, the daemon having one loop.
let listed = null;
export function withRunsListed(fn) {
	if (listed) return fn();
	listed = scanRuns();
	try {
		return fn();
	} finally {
		listed = null;
	}
}
export function listRuns(project = null) {
	return (listed ?? scanRuns()).filter((s) => !project || s.project === project).map(runOf);
}

// A run of this kind for the project that waits or works.
export const busy = (project, kind, states = ["queued", "running"]) =>
	listRuns(project).some((r) => r.kind === kind && states.includes(r.state));

// How a runner process starts; tests replace it.
export const runner = {
	launch: (id) =>
		spawn(process.execPath, [BIN, "_run", id], {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			env: { ...process.env, RUSUBAN_HOME: homeDir() },
		}).unref(),
};

const enqueue = (lock, id) => {
	const q = queued(lock);
	if (!q.includes(id)) write(queueName(lock), [...q, id]);
};

// A dequeued worker is already starting, even before its runner writes its status.
const inFlight = (run) =>
	run.state === "running" || (run.state === "queued" && !queued(run.lock).includes(run.id));
const DESKTOP_WAIT = "Waits for desktop";
const DESKTOP_RETRY_MS = 30_000;
const DESKTOP_DISPATCH_GRACE_MS = 60_000;
const DESKTOP_PROBE_MAX_AGE_MS = 120_000;
const oldestFirst = (a, b) =>
	(a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id);

function desktopWait(next, workers, now = Date.now()) {
	const machine = next.desktopQa;
	if (!machine) return null;
	const wait = `${DESKTOP_WAIT}: ${machine}`;
	if (Date.parse(next.desktopRetryAt) > now) return wait;
	for (const worker of workers) {
		if (worker.id === next.id || worker.desktopQa !== machine) continue;
		if (inFlight(worker) || (worker.state === "queued" && oldestFirst(worker, next) < 0))
			return wait;
	}
	const probes = lastProbes();
	// A stale probe cannot keep the worker in its queue. The live lease remains authoritative.
	if (!(Date.parse(probes?.at) > now - DESKTOP_PROBE_MAX_AGE_MS)) return null;
	const lease = probes.probes?.find((probe) => probe.name === machine)?.lease;
	if (!lease || lease.run === next.id || !(Date.parse(lease.expires) > now)) return null;
	const local = lease.instance === os.hostname() ? readRun(lease.run) : null;
	return !local || inFlight(local) ? wait : null;
}

export function startNext(lock) {
	const q = queued(lock);
	if (!q.length || holder(lock)) return;
	const next = readRun(q[0]);
	const provider =
		next?.provider ??
		(next?.resume ? "claude" : providerOf(read("config.json", {}), next?.project));
	if (limitedUntil(provider) > Date.now()) return;
	if (next?.kind === "worker") {
		const config = loadConfig();
		// Short of room on a disk, a worker waits in its queue, its status saying why; the queues are
		// tended every 30 s, so it starts once there is room (FR-103).
		const workers = listRuns().filter((run) => run.kind === "worker");
		const wait = lowOnRoom(config) ?? desktopWait(next, workers);
		if (
			next.step !== wait &&
			(wait || next.step?.startsWith(ROOM) || next.step?.startsWith(DESKTOP_WAIT))
		)
			write(statusName(next.id), { ...read(statusName(next.id)), step: wait });
		if (wait) return;
		// A worker past the limit waits in its queue, without a card, for a worker to end (FR-031).
		if (workers.filter(inFlight).length >= config.limits.maxWorkers) return;
		if (next.desktopQa)
			write(statusName(next.id), {
				...next,
				step: null,
				desktopDispatchedAt: new Date().toISOString(),
			});
	}
	write(queueName(lock), q.slice(1));
	runner.launch(q[0]);
	return true;
}

// As a worker ends or stops, the one that has waited longest starts.
// ponytail: two workers ending at once can both launch one; the limit then holds on the next start.
function startWaitingWorker() {
	const waiting = listRuns().filter(
		(r) => r.kind === "worker" && r.state === "queued" && queued(r.lock).includes(r.id),
	);
	// A desktop blocked on its lease cannot hold up an eligible worker on another machine.
	for (const worker of waiting.sort(oldestFirst)) if (startNext(worker.lock)) break;
}

// Asks for a run: started at once if its group is free and nobody waits, queued otherwise. A worker's
// folder is made when it starts; the other kinds work in the project's scratch folder.
export function requestRun({
	kind,
	project,
	mission = "",
	items = [],
	lock = `${project}.${kind}`,
	trigger = "manual",
	title = null,
	cwd = null,
	attempt = 1,
	retryOf = null,
	task = null,
	resume = null,
	fork = false,
	provider = null,
	readOnly = false,
	desktopQa = null,
}) {
	if (desktopQa && (kind !== "worker" || readOnly))
		throw new Error("Desktop QA is for workers only.");
	if (!PARTS[kind]) throw new Error(`a run is ${Object.keys(PARTS).join(", ")}`);
	if (readOnly && (provider !== "codex" || !["task", "reply"].includes(kind) || task))
		throw new Error("Read-only runs are standalone Codex tasks and their replies.");
	if (![project, lock].every((s) => SAFE.test(s ?? "")))
		throw new Error("project and lock are letters, digits, dots, dashes");
	if (cwd && !fs.existsSync(cwd)) throw new Error(`the run's folder does not exist: ${cwd}`);
	const id = newRunId(kind);
	fs.mkdirSync(homePath(`runs/${id}`), { recursive: true });
	fs.writeFileSync(homePath(`runs/${id}/mission.md`), mission);
	write(statusName(id), {
		id,
		kind,
		title,
		project,
		items,
		session: null,
		cwd,
		worktree: null,
		leases: [],
		trigger,
		lock,
		attempt,
		retryOf,
		task,
		...(provider && { provider }),
		...(readOnly && { readOnly: true }),
		...(desktopQa && { desktopQa }),
		...(resume ? { resume, forkOf: fork ? resume : null } : {}),
		state: "queued",
		createdAt: new Date().toISOString(),
		startedAt: null,
		endedAt: null,
		exitCode: null,
		pid: null,
		log: null,
		step: null,
		summary: null,
	});
	enqueue(lock, id);
	startNext(lock);
	return { id, state: queued(lock).includes(id) ? "queued" : "started" };
}

// A coordinator run, unless one already waits: it will see everything new when it starts.
export function requestCoordinator(project, trigger) {
	if (busy(project, "act", ["queued"])) return null;
	return requestRun({ kind: "act", project, lock: coordinatorLock(project), trigger });
}

// ponytail: a dead holder's lock is taken over without compare-and-swap; two runners starting in the
// same instant right after a crash could both run. Rename the stale lock first if that ever bites.
function takeLock(lock, id) {
	if (holder(lock)) return false;
	const file = homePath(lockName(lock));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.rmSync(file, { force: true });
	try {
		fs.writeFileSync(
			file,
			JSON.stringify({ pid: process.pid, run: id, since: new Date().toISOString() }),
			{ flag: "wx" },
		);
		return true;
	} catch {
		return false;
	}
}

function releaseLock(lock, id) {
	if (read(lockName(lock), null)?.run === id) fs.rmSync(homePath(lockName(lock)), { force: true });
}

const killTree = (pid) => {
	try {
		if (process.platform === "win32")
			execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		else process.kill(-pid, "SIGKILL"); // the runner leads its own process group (detached)
	} catch {}
};

const slugOf = (run) => run.items?.[0]?.split("#")[0];

// Stops a run: a queued one leaves its queue, a running one dies with its process tree first, so its
// runner writes nothing after this.
export function stopRun(id, why = "Stopped.") {
	const s = readRun(id);
	if (!s || !["queued", "running"].includes(s.state)) return s;
	if (s.state === "queued")
		write(
			queueName(s.lock),
			queued(s.lock).filter((x) => x !== id),
		);
	else killTree(s.pid);
	const stopped = { ...s, state: "stopped", endedAt: new Date().toISOString(), summary: why };
	write(statusName(id), stopped);
	// Its files go off the daemon's loop: a worker's folders can weigh gigabytes (FR-103).
	releaseFiles(s).catch(() => {});
	releaseLock(s.lock, id);
	startNext(s.lock);
	if (s.kind === "worker") startWaitingWorker();
	return stopped;
}

// A runner's last word (`rusuban _run`): what crashed it, kept in its status for the daemon to journal.
// The run still reads interrupted, and is asked again.
export function noteCrash(id, e) {
	const s = read(statusName(id), null);
	if (s?.state === "running") write(statusName(id), { ...s, crash: firstLine(e) });
}

// Why a runner ended before its run: the crash it noted, else the host's restart since the run
// started. A process killed leaves no trace.
function cutShortBy(r, now) {
	if (r.crash) return `its runner crashed (${r.crash})`;
	if (Date.parse(r.startedAt) < now - os.uptime() * 1000) return "the host restarted";
	return "its runner ended without saying why (killed, or out of disk or memory)";
}

function askAgain(r) {
	let mission = "";
	try {
		mission = fs.readFileSync(homePath(`runs/${r.id}/mission.md`), "utf8");
	} catch {}
	return requestRun({
		kind: r.kind,
		project: r.project,
		mission,
		items: r.items,
		lock: r.lock,
		trigger: "retry",
		title: r.title,
		cwd: r.kind === "worker" ? null : r.cwd,
		attempt: (r.attempt ?? 1) + 1,
		retryOf: r.id,
		task: r.task ?? null,
		resume: r.resume ?? null,
		fork: !!r.forkOf,
		provider: r.provider ?? null,
		readOnly: r.readOnly ?? false,
		desktopQa: r.desktopQa ?? null,
	});
}

// Once a provider is available again, its queue resumes. An interrupted run is journaled and
// retried at most twice. Then each free lock group starts its next run.
export function kickQueues(now = Date.now(), { loggedIn = claudeLoggedIn } = {}) {
	const hold = read(LIMIT, {});
	if (hold.login) {
		// `claude auth status` says when it is logged in again. When it does not answer, or said so
		// and a run failed all the same (an API key it takes for a login), a run tries at the hold's time.
		const back = hold.distrust ? null : loggedIn();
		if (back !== false && (back === true || !(Date.parse(hold.until) > now)))
			write(LIMIT, { lifted: new Date(now).toISOString() });
	}
	const limits = { claude: limitedUntil("claude"), codex: limitedUntil("codex") };
	for (const r of listRuns()) {
		// A runner that died during desktop preflight never became running. Restore its queue entry.
		if (
			r.desktopQa &&
			r.state === "queued" &&
			Date.parse(r.desktopDispatchedAt) <= now - DESKTOP_DISPATCH_GRACE_MS &&
			!queued(r.lock).includes(r.id) &&
			!holder(r.lock)
		)
			enqueue(r.lock, r.id);
		if (r.retriedBy) continue;
		const due = r.state === "limited" && (r.login || Date.parse(r.retryAt) <= now);
		const lost = r.state === "interrupted" && !r.endedAt; // its end set when it is journaled
		if (!due && !lost) continue;
		if (limits[r.provider ?? "claude"] > now) continue;
		if (lost) releaseFiles(r).catch(() => {});
		const again = due || (r.attempt ?? 1) < 3 ? askAgain(r) : null;
		const settled = { ...r, ...(again && { retriedBy: again.id }) };
		if (lost) {
			const why = cutShortBy(r, now);
			Object.assign(settled, {
				endedAt: new Date(now).toISOString(),
				summary: `Cut short: ${why}.`,
			});
			journal(r.project, {
				kind: "interrupted",
				item: r.items?.[0] ?? null,
				text: `The ${r.kind} run was cut short: ${why}. ${again ? `Asked again as ${again.id}.` : "Not asked again: it was cut short three times."}`,
				by: "server",
				run: r.id,
				...(again ? {} : { notify: true }),
			});
		}
		write(statusName(r.id), settled);
	}
	let files = [];
	try {
		files = fs.readdirSync(homePath("runs/locks")).filter((f) => f.endsWith(".queue.json"));
	} catch {}
	for (const f of files) startNext(f.slice(0, -".queue.json".length));
}

// `rusuban` on the PATH of every run, whatever installed it: a shell script for Git Bash, macOS and
// Linux, a .cmd for Windows shells.
function shimDir() {
	const dir = homePath("bin");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "rusuban"),
		`#!/bin/sh\nexec "${posix(process.execPath)}" "${posix(BIN)}" "$@"\n`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(path.join(dir, "rusuban.cmd"), `@"${process.execPath}" "${BIN}" %*\r\n`);
	return dir;
}

function runEnv(id, project, workDir) {
	const env = {
		...process.env,
		RUSUBAN_HOME: homeDir(),
		RUSUBAN_RUN: id,
		RUSUBAN_PROJECT: project,
		// A worker's temp files go in its work folder too, so they leave with it (FR-103).
		...(workDir && { RUSUBAN_WORK: workDir, TMP: workDir, TEMP: workDir, TMPDIR: workDir }),
	};
	const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	env[key] = `${shimDir()}${path.delimiter}${env[key] ?? ""}`;
	// Every git of the run takes Rusuban's hooks, after any config the environment already gave.
	const n = Number(env.GIT_CONFIG_COUNT) || 0;
	env.GIT_CONFIG_COUNT = String(n + 1);
	env[`GIT_CONFIG_KEY_${n}`] = "core.hooksPath";
	env[`GIT_CONFIG_VALUE_${n}`] = hookDir();
	return env;
}

function codexWrapper(id) {
	const dir = homePath(`runs/${id}`);
	const file = path.join(dir, process.platform === "win32" ? "codex-guarded.cmd" : "codex-guarded");
	const quote = (arg) => `'${arg.replace(/'/g, "'\\''")}'`;
	const script =
		process.platform === "win32"
			? `@"${process.execPath}" "${BIN}" _codex-app-server %*\r\n`
			: `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(BIN)} _codex-app-server "$@"\n`;
	fs.writeFileSync(file, script, { mode: 0o755 });
	return file;
}

// A desktop worker checks the lease before opening any working folder or starting a session.
export async function executeRun(
	id,
	{
		config = loadConfig(),
		command,
		reserveDesktop = waitLease,
		releaseDesktop = releaseLease,
	} = {},
) {
	const run = readRun(id);
	if (!run?.desktopQa || run.state !== "queued") return launchRun(id, { config, command });
	if (!takeLock(run.lock, id)) {
		enqueue(run.lock, id);
		return readRun(id);
	}
	const options = { config, command, lockHeld: true };
	let held;
	let waiting;
	try {
		const provider = run.provider ?? (run.resume ? "claude" : providerOf(config, run.project));
		if (
			provider !== "codex" ||
			!desktopQaMachine(config, run.desktopQa) ||
			!runModelOf(config, provider)
		)
			return await launchRun(id, options);

		held = await reserveDesktop(config, {
			run: id,
			project: run.project,
			machine: run.desktopQa,
			reason: `Desktop QA for ${run.items[0]}`,
			pid: process.pid,
			waitMs: 0,
		}).catch((error) => ({ state: "error", error }));
		const current = readRun(id);
		if (current?.state !== "queued") {
			if (held.state === "held") {
				await releaseDesktop(config, run.desktopQa, id).catch(() => {});
			}
			return current;
		}
		if (held.state === "error") return await launchRun(id, { ...options, setupError: held.error });
		if (held.state === "held") return await launchRun(id, options);
		if (held.state !== "queued")
			return await launchRun(id, { ...options, setupError: new Error("Desktop QA lease denied.") });
		waiting = {
			...current,
			step: `${DESKTOP_WAIT}: ${run.desktopQa}`,
			desktopRetryAt: new Date(Date.now() + DESKTOP_RETRY_MS).toISOString(),
		};
		write(statusName(id), waiting);
		enqueue(run.lock, id);
	} catch (error) {
		if (held?.state === "held") await releaseDesktop(config, run.desktopQa, id).catch(() => {});
		throw error;
	} finally {
		releaseLock(run.lock, id);
	}
	startWaitingWorker();
	return waiting;
}

// The runner takes the remaining lock, builds the prompt and working folder, and records the result.
// `command` replaces the selected provider's executable in tests.
function launchRun(id, { config, command, lockHeld = false, setupError }) {
	return new Promise((resolve, reject) => {
		const s = read(statusName(id), null);
		if (!s) return reject(new Error(`no run ${id}`));
		if (s.state !== "queued") return resolve(s);
		// Arguments first: a bad permission profile fails here, before the run holds its lock group.
		const live = read(`projects/${s.project}/live.json`, {});
		const provider = s.provider ?? (s.resume ? "claude" : providerOf(config, s.project));
		const model = runModelOf(config, provider);
		const guard = {
			home: homeDir(),
			defaultBranches: Object.values(live.repos ?? {}).map((r) => r.defaultBranch),
			port: config.port,
			pushHook: pushHookWorks(),
			guard: config.machines?.some((m) => m.owner), // a desktop added later guards later runs
		};
		const args = provider === "claude" ? permissionArgs(config.permissions, guard) : [];
		if (!lockHeld && !takeLock(s.lock, id)) {
			enqueue(s.lock, id);
			return resolve(readRun(id));
		}
		const startedAt = new Date().toISOString();
		const status = {
			...s,
			provider,
			state: "running",
			step: null, // what it waited for, if anything
			startedAt,
			pid: process.pid,
			log: `${startedAt.replace(/[:.]/g, "-")}.log`,
		};
		const end = (fields) => {
			Object.assign(status, { endedAt: new Date().toISOString(), ...fields });
			write(statusName(id), status);
			// A worker's final answer is a report for the coordinator, which starts at once.
			if (s.kind === "worker" && ["done", "failed"].includes(status.state)) {
				append(`projects/${s.project}/reports.jsonl`, {
					at: status.endedAt,
					run: id,
					worker: s.title,
					item: s.items[0],
					state: status.state,
					text: status.summary,
					session: status.session,
				});
				requestCoordinator(s.project, "worker");
			}
			// What a worker opened goes with it (FR-103), and its leases too (FR-062), whatever it did
			// not release itself.
			const files = s.kind === "worker" ? releaseFiles(status) : Promise.resolve();
			const leases = config.machines?.length ? releaseRun(config, id) : Promise.resolve();
			releaseLock(s.lock, id);
			startNext(s.lock);
			if (s.kind === "worker") startWaitingWorker();
			resolve(Promise.allSettled([files, leases]).then(() => status));
		};
		let prompt;
		let pending = null;
		try {
			if (setupError) throw setupError;
			if (!model) throw new Error(NO_MODEL);
			if (s.desktopQa && (provider !== "codex" || !desktopQaMachine(config, s.desktopQa)))
				throw new Error("No approved desktop QA machine is available to this Codex worker.");
			status.modelAsked = model;
			if (s.kind === "worker") {
				const slug = slugOf(s);
				status.worktree = prepareWorktree({
					slug,
					branch: live.repos?.[slug]?.defaultBranch,
					project: s.project,
					run: id,
				});
				status.cwd = status.worktree;
				// Its work folder, and in WSL its own: everything else it makes goes there (FR-103).
				status.workDir = workDirOf(id, config);
				fs.mkdirSync(status.workDir, { recursive: true });
				if (process.platform === "win32") status.wslWork = `${WSL_WORK}/${id}`;
			}
			status.cwd ??= s.readOnly ? homePath(`runs/${id}/scratch`) : scratchOf(s.project);
			fs.mkdirSync(status.cwd, { recursive: true });
			if (s.kind === "reply" || s.readOnly) {
				prompt = fs.readFileSync(homePath(`runs/${id}/mission.md`), "utf8");
				fs.writeFileSync(homePath(`runs/${id}/prompt.md`), prompt);
				throw DIRECT_PROMPT;
			}
			if (s.kind === "act") pending = pendingOf(s.project);
			// A run asked for while another worked may find its work done: it ends without a session.
			const dir = `projects/${s.project}`;
			const rules = read(`${dir}/rules.json`, {});
			const idle =
				s.kind === "act"
					? !(pending.answers.length || pending.asks.length || pending.reports.length)
					: s.kind === "judge" &&
						!todoOf({
							live: flatten(live),
							judgment: read(`${dir}/judgment.json`, { items: {} }),
							rules,
							refused: refusedOf(readJsonl(`${dir}/journal.jsonl`)),
							examined: read(`${dir}/triggers.json`, {}).examined,
							answers: readJsonl(`${dir}/answers.jsonl`),
							stamp: CARD_RULES,
						}).length;
			if (idle)
				return end({
					state: "done",
					exitCode: 0,
					summary: `Nothing ${s.kind === "act" ? "waited" : "to judge"} when the run started.`,
				});
			status.ruleTrees = ruleTreesOf(rules);
			prompt = assemblePrompt({
				kind: s.kind,
				project: s.project,
				mission: fs.readFileSync(homePath(`runs/${id}/mission.md`), "utf8"),
				desktopQa: s.desktopQa,
				config,
				run: id,
				pending,
				rules,
				task: s.task ? { id: s.task, title: s.title, trigger: s.trigger } : null,
			});
			fs.writeFileSync(homePath(`runs/${id}/prompt.md`), prompt);
		} catch (e) {
			if (e !== DIRECT_PROMPT)
				return end({ state: "failed", exitCode: -1, summary: `Could not start: ${firstLine(e)}` });
		}
		write(statusName(id), status);
		let flushTimer = null;
		const flush = () => {
			flushTimer = null;
			if (status.state === "running") write(statusName(id), status);
		};
		const launch = {
			prompt,
			cwd: status.cwd,
			logFile: homePath(`runs/${id}/${status.log}`),
			model,
			command,
			maxMinutes: config.limits?.maxRunMinutes,
			onSession: (session, model) => {
				status.session = session;
				status.model = model;
				flush();
			},
			// The last sentence reads better than the last command: a tool shows only until one comes.
			onStep: (text, tool) => {
				if (!tool || !status.step) status.step = text.slice(0, 200);
				flushTimer ??= setTimeout(flush, 2000);
			},
			onDone: (code, summary, { denials, limit, loggedOut }) => {
				clearTimeout(flushTimer);
				const dir = `projects/${s.project}`;
				const wait = BACKOFF_MIN[Math.min(s.attempt ?? 1, BACKOFF_MIN.length) - 1];
				if (loggedOut) {
					// No run can work logged out: this one waits for the login, and every queue holds,
					// rather than each run failing in turn and its report asking for a coordinator that
					// fails too. The owner is told once a hold, in Claude Code's own words.
					const prev = read(LIMIT, {});
					if (!prev.login) {
						// Failing again right after a login said to be back: that word is not taken again.
						const distrust = Date.now() - (Date.parse(prev.lifted) || 0) < 10 * 60000;
						const min = distrust ? BACKOFF_MIN.at(-1) : wait;
						const until = new Date(Date.now() + min * 60000).toISOString();
						write(LIMIT, { login: true, until, run: id, ...(distrust && { distrust }) });
						journal(s.project, {
							kind: "logged-out",
							item: null,
							text: `Claude Code cannot log in on this host, so no run starts. It says: “${firstLine(summary).slice(0, 300)}”. The runs it stopped start again by themselves once it can.`,
							by: "server",
							run: id,
							notify: true,
						});
					}
					return end({
						state: "limited",
						login: true,
						retryAt: null,
						exitCode: code,
						summary,
						denials,
					});
				}
				if (limit) {
					// The provider's queue holds while its account is limited.
					const retryAt = limit.resetAt ?? new Date(Date.now() + wait * 60000).toISOString();
					write(limitFile(provider), { until: retryAt, run: id });
					return end({ state: "limited", retryAt, exitCode: code, summary, denials });
				}
				const state = code === 0 ? "done" : "failed";
				// A coordinator run that ended well has handled what it was given; a failed one leaves it
				// to the next.
				if (s.kind === "act" && state === "done") {
					const done = read(`${dir}/consumed.json`, {});
					write(`${dir}/consumed.json`, {
						asks: (done.asks ?? 0) + pending.asks.length,
						reports: (done.reports ?? 0) + pending.reports.length,
					});
				}
				end({ state, exitCode: code, summary, denials });
			},
		};
		const failed = (error) =>
			launch.onDone(-1, `Could not start: ${firstLine(error)}`, { denials: [], limit: null });
		async function startSession() {
			launch.env = runEnv(id, s.project, status.workDir);
			if (provider === "codex") {
				if (status.workDir)
					Object.assign(launch.env, {
						TMP: status.workDir,
						TEMP: status.workDir,
						TMPDIR: status.workDir,
					});
				runCodex({
					...launch,
					resume: s.resume,
					forkOf: s.forkOf,
					workDir: status.workDir,
					wrapper: codexWrapper(id),
					mcpServers: s.desktopQa ? [desktopQaServer(id, s.desktopQa)] : [],
					policy: {
						mode: s.readOnly ? "read-only" : config.permissions.mode,
						allow: [
							...(config.permissions.allow ?? []),
							...(s.desktopQa ? ["mcp__rusuban_desktop_qa__*"] : []),
						],
						deny: [...builtInDeny(guard), ...(config.permissions.deny ?? [])],
					},
				}).then(
					({ code, summary, denials, limited }) =>
						launch.onDone(code, summary, {
							denials,
							limit: limited ? (usageLimitOf(summary) ?? { resetAt: null }) : null,
						}),
					failed,
				);
			} else {
				runClaude({
					...launch,
					args: [
						...args,
						...(status.workDir ? ["--add-dir", status.workDir] : []),
						...(s.resume ? ["--resume", s.resume, ...(s.forkOf ? ["--fork-session"] : [])] : []),
					],
				});
			}
		}
		void startSession().catch(failed);
	});
}
