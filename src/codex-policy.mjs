import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./home.mjs";
import { guardCommand } from "./machines.mjs";

const fold = (s) => (process.platform === "win32" ? s.toLowerCase() : s);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const glob = (rule, value) => {
	const pieces = rule.replace(/:\*$/, " *").split(/\*+/).map(escapeRegex);
	return (
		new RegExp(`^${pieces.join("[\\s\\S]*")}$`, process.platform === "win32" ? "i" : "").test(
			value,
		) ||
		((rule.endsWith(" *") || rule.endsWith(":*")) && fold(value) === fold(rule.slice(0, -2)))
	);
};

const toolRules = (rules, names) =>
	rules.flatMap((rule) => {
		const match = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(rule);
		return match && names.includes(match[1]) ? [match[2] ?? "*"] : [];
	});
const matches = (rules, values) => rules.some((rule) => values.some((value) => glob(rule, value)));
// Quoted punctuation can be a literal argument. Operators and substitutions can run another command.
function singleCommand(command) {
	if (/[\r\n]/.test(command)) return false;
	let quote = "";
	let escaped = false;
	for (const c of command) {
		if (escaped) {
			escaped = false;
			continue;
		}
		if (process.platform !== "win32" && quote !== "'" && c === "\\") {
			escaped = true;
			continue;
		}
		if (c === "'" && quote !== '"') quote = quote ? "" : "'";
		else if (c === '"' && quote !== "'") quote = quote ? "" : '"';
		else if (
			c === "`" ||
			c === "%" ||
			(c === "$" && quote !== "'") ||
			((!quote || (process.platform === "win32" && quote === "'")) && /[;&|<>(){}^!]/.test(c))
		)
			return false;
	}
	return !quote && !escaped;
}

function cleanCommand(text) {
	const command = text.trim().replace(/^&\s*/, "");
	const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/.exec(command);
	if (!match) return command;
	const exe = path.win32
		.basename(match[1] ?? match[2] ?? match[3])
		.replace(/\.(?:exe|cmd|ps1)$/i, "");
	return exe + command.slice(match[0].length).replace(/^\s+/, " ");
}

function commandDenial(policy, command) {
	if (typeof command !== "string" || !command.trim()) return "The shell command is missing.";
	// Match a complete command and the commands in a pipeline or command list.
	const commands = [command.trim(), ...command.split(/[\r\n;&|]+/).map((part) => part.trim())]
		.filter(Boolean)
		.flatMap((part) => [part, cleanCommand(part)]);
	if (matches(toolRules(policy.deny, ["Bash"]), commands))
		return "Denied by Rusuban's shell rules.";
	if (policy.mode === "allowlist") {
		const allow = ["rusuban *", ...toolRules(policy.allow, ["Bash"])];
		// In allowlist the executable is the one named by the owner, or the rusuban shim.
		if (!singleCommand(command) || !matches(allow, [command.trim()]))
			return "This shell command is outside Rusuban's allowlist.";
	}
	return null;
}

function canonical(file) {
	try {
		return fs.realpathSync.native(file);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		const parent = path.dirname(file);
		return parent === file ? file : path.join(canonical(parent), path.basename(file));
	}
}

function canonicalRule(file) {
	const globStart = file.indexOf("*");
	if (globStart === -1) return canonical(file).replaceAll("\\", "/");
	// Resolve the literal directory prefix and retain the wildcard path as written.
	const slash = file.lastIndexOf("/", globStart);
	const directory = canonical(file.slice(0, slash + 1)).replaceAll("\\", "/");
	return directory.endsWith("/")
		? directory + file.slice(slash + 1)
		: `${directory}/${file.slice(slash + 1)}`;
}

function editDenial(policy, input, cwd) {
	const files = [
		...String(input ?? "").matchAll(
			/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm,
		),
	].map((match) => fold(canonical(path.resolve(cwd, match[1].trim()))).replaceAll("\\", "/"));
	if (!files.length) return "The patch's file paths could not be checked.";
	const names = ["Edit", "Write", "apply_patch"];
	const rules = (list) =>
		toolRules(list, names).map((rule) => {
			if (rule === "*") return rule;
			let file = rule;
			if (/^\/\/[a-z]\//i.test(rule)) file = `${rule[2]}:${rule.slice(3)}`;
			else if (rule.startsWith("//")) file = rule.slice(1);
			else if (rule.startsWith("~/")) file = path.join(policy.userHome, rule.slice(2));
			return canonicalRule(path.resolve(cwd, file).replaceAll("\\", "/"));
		});
	const deny =
		policy.deny.includes("Edit") ||
		policy.deny.includes("Write") ||
		files.some((file) => matches(rules(policy.deny), [file]));
	if (deny) return "Denied by Rusuban's file rules.";
	if (
		policy.mode === "allowlist" &&
		!policy.allow.some((rule) => names.includes(rule)) &&
		files.some((file) => !matches(rules(policy.allow), [file]))
	)
		return "This patch is outside Rusuban's allowlist.";
	return null;
}

export async function codexDenial(policy, name, input, cwd, run, { config = loadConfig } = {}) {
	if (policy.mode === "read-only") return "This read-only test uses the supplied context only.";
	if (name === "Bash")
		return (
			commandDenial(policy, input?.command) ?? (await guardCommand(config(), input.command, run))
		);
	if (name === "apply_patch") return editDenial(policy, input?.command, cwd);
	if (name === "mcp__rusuban" || name.startsWith("mcp__rusuban__"))
		return "Rusuban's settings are reserved for the owner.";
	if (matches(policy.deny, [name])) return "Denied by Rusuban's tool rules.";
	if (name.startsWith("mcp__") && policy.mode === "allowlist" && !matches(policy.allow, [name]))
		return "This tool is outside Rusuban's allowlist.";
	return null;
}

export function recordCodexDenial(file, name, input, reason) {
	fs.appendFileSync(
		file,
		`${JSON.stringify({ tool: name, input: String(input ?? "").slice(0, 200), reason })}\n`,
	);
}

// The trusted PreToolUse hook starts this command in the tool's working directory.
export async function codexGuard() {
	let raw = "";
	for await (const chunk of process.stdin) raw += chunk;
	let why;
	try {
		const { tool_name: name, tool_input: input, cwd } = JSON.parse(raw);
		const policy = JSON.parse(fs.readFileSync(process.env.RUSUBAN_CODEX_POLICY, "utf8"));
		why = await codexDenial(policy, name, input, cwd, process.env.RUSUBAN_RUN);
		if (why) recordCodexDenial(policy.denials, name, input?.command, why);
	} catch {
		why = "Rusuban could not check this tool call.";
	}
	if (why) {
		console.log(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: why,
				},
			}),
		);
	}
}
