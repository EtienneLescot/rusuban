# Setting Rusuban up from Claude Code or Codex

Claude Code and Codex can read Rusuban's state and change settings through its MCP server.
`rusuban init` registers it for the provider you choose. To add it to an existing Codex setup,
run `rusuban codex mcp` and start a new Codex session.

## What the MCP server provides

- **Read the instance**: projects, their items and cards, runs, tasks, the journal.
- **Change a setting**: add a repo, create or remove a project, a project's approval bypass, the
  host profile, the merge switch, the limits, the runs' provider and model, the work root, the owner, a task, a
  channel, remote access.

Ask in your own words: "watch acme/widgets in Rusuban", "pause the merges", "write a task that drafts
the release notes every morning".

## What waits for you

A change that widens what agents may do or where data goes waits in the dashboard's
**Rules & settings** inbox. A **Setting** card offers **Allow it** and **Don't allow it**.
The agent tells you when a change is pending.

What widens:

- a project added, or a repo added to one: agents act on a repo as its rules say;
- a project's approval bypass turned on, the merge switch armed;
- the host profile set to `bypass`;
- a test machine added, since agents run code on it;
- the limits raised, a new owner;
- a task written or changed: its card shows the task, or the diff of its file;
- a channel added, since cards leave for its target;
- a different provider chosen for new runs, since their project context goes to that provider;
- remote access turned on.

What narrows applies at once: the bypass off, the switch paused, the host profile set to `allowlist`,
the limits lowered, a project, a channel or a task removed, remote access off. So does a project
without a repo created: it starts nothing by itself, and each of its tasks waits for you. So does the
runs' model. Each provider needs a model you chose before its runs can start. The next workers get
their work folders under the currently configured work root.

In an interactive terminal, `rusuban` asks you to type the change's target. A command in an
agent's shell asks through a card.

## Owner actions

- **Answer a card.** Cards are for you: an agent would otherwise approve its own proposals.
- **Reach the settings from a Rusuban run.** The agents Rusuban starts have the MCP server and the
  owner's commands denied, and both refuse to run inside a run.

Under the `bypass` host profile, an agent's shell can still get around these limits. The
[security model](security.md#residual-risks) says how far they go.

## Every change is journaled

Each setting goes to the journal with where it came from: a terminal, a command without a terminal,
Claude Code or Codex through the MCP, or your answer in the dashboard. Ask your agent for the
journal or open it in the dashboard.
