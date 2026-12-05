<p align="center">
  <img src="docs/images/rusuban-seal.png" width="88" height="88" alt="Rusuban's seal: 番 in white on vermilion">
</p>

<h1 align="center">Rusuban</h1>

<p align="center">
  Claude Code or Codex agents mind your GitHub projects by the rules you write and call you when those rules say so.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/rusuban"><img alt="npm" src="https://img.shields.io/npm/v/rusuban?color=b83a24"></a>
  <a href="https://github.com/EtienneLescot/rusuban/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/EtienneLescot/rusuban/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-57554f"></a>
</p>

<p align="center">
  <img src="docs/images/demo.gif" alt="Rusuban's dashboard minding a project. A card asks the owner whether to merge a PR, and one click answers it. The journal then shows what merged without them, and the locks every merge passes.">
</p>

## What you get

- **Only your decisions reach you.** Agents judge every issue and PR against the rules in your
  repo. What the rules allow gets done. The rest comes to you as one card, with a recommended
  answer.
- **One click to answer.** Each option says what happens next. Answer in the dashboard, or on
  your phone through your tailnet. Pings come on ntfy, Slack, Discord, Teams or e-mail when your
  rules say so.
- **Merges you can trust.** Agents never merge. The server does, behind locks: CI green on the
  exact head it checked, no open thread, no locked path.
- **Rules that grow.** When several cards ask the same thing, Rusuban proposes the rule that
  would answer them, as a PR you merge.

## Get started

You need Node 22 or later and `gh` logged in. Rusuban runs on Windows, macOS and Linux. Sign in
to Claude Code with `claude auth login`, or to the bundled Codex with `rusuban codex login`
after installation. Rusuban connects to Codex through the Agent Client Protocol (ACP).

```bash
npm install -g rusuban
rusuban init
```

`init` asks for the agent and its model, what agents may run on this machine, and whether to
arm automatic merges. It adds your first repo, installs the service and opens the dashboard.

For an existing instance, `rusuban codex models` lists the model IDs. Use
`rusuban provider codex <model>` to switch new runs to Codex. You can append a reasoning effort
such as `[high]` to the model ID. `rusuban provider claude` selects the saved Claude model.
For one project, set the Codex model with `rusuban model <model> codex` and run
`rusuban project provider <project> codex`. Use `default` to follow the instance provider again.
Answers to an existing conversation use its original agent and that agent's saved model.

Then write your rules in `.rusuban/rules/` in your repo, or start from an
[example](examples/rules/). Until then, Rusuban only watches. The
[install guide](https://rusuban.dev/docs/install/) covers Linux servers and answering from your
phone.

## Learn more

The site is **[rusuban.dev](https://rusuban.dev/)**: how it works, the features, and how Rusuban
compares with other tools.

- [Writing rules](docs/writing-rules.md): where rules live and what to write
- [Locks](docs/locks.md): what the server checks before it merges
- [Security model](docs/security.md): read it before agents run commands on your machine
- [Setting Rusuban up from Claude Code or Codex](docs/claude.md): its MCP server
- [Test machines](docs/machines/README.md): what a machine needs, a setup script per system
- [FAQ](docs/faq.md), [changelog](CHANGELOG.md) and the
  [design](specs/001-autopilot/spec.md)

## License

[MIT](LICENSE). Rusuban (留守番) is the Japanese word for whoever minds the house while you are
out.
