# Test machines

Agents run a project's tests and measures on other machines too: a Mac for what only macOS shows, a
Windows box with a GPU, a Linux server. Rusuban reaches them over SSH and gives each to one run at a
time, through a lease held on the machine itself.

## What a machine needs

- **An SSH server**, reachable from the host where Rusuban runs: on your network or your tailnet.
- **An account of its own for the agents**, `rusuban`:
  - a standard user, never an administrator, and never your own account;
  - reached with the host's SSH key only, no password.
- **git** on that account's PATH.
- **A workspace**, `~/rusuban` by default. It holds one bare mirror per repo and a worktree per run,
  removed when the run ends.

Agents run code there: the project's tests, and a contributor's when they measure a PR. Keep nothing
on that account you would not show them.

## Adding one

1. **On the host**, have an SSH key (`ssh-keygen -t ed25519` if `~/.ssh/id_ed25519.pub` does not
   exist). Give the machine a short alias in `~/.ssh/config`:

   ```
   Host mac
     HostName mac.example-tailnet.ts.net
   ```

   Agents type the alias, never the address: a command naming a `.ts.net` address is refused to them
   (`docs/security.md`).

2. **On the machine**, run the script for its system with the host's public key, as an
   administrator. Each script can run again safely.

   | System | Command |
   |---|---|
   | Linux (apt, dnf, pacman or zypper) | `sudo sh setup-linux.sh "$(cat id_ed25519.pub)"` |
   | macOS | `sudo sh setup-macos.sh "$(cat id_ed25519.pub)"` |
   | Windows, PowerShell as administrator | `.\setup-windows.ps1 -Key (Get-Content id_ed25519.pub)` |

   - **Linux**: the script installs the OpenSSH server and git, and starts the server.
   - **macOS**: it needs git from the Command Line Tools (`xcode-select --install`), and turns on
     Remote Login.
   - **Windows**: it installs the OpenSSH server, opens port 22, and installs Git for Windows with
     winget if it is missing.

3. **Back on the host**:
   - connect once, to accept the machine's host key: `ssh -l rusuban mac exit`. Rusuban connects in
     batch mode and refuses a host key it has not seen.
   - then add the machine:

   ```sh
   rusuban machine add mac --caps gpu,screen-capture
   ```

   It checks SSH, the account, git and the workspace, and makes the bare mirrors. A machine is one
   more place where agents run code, so the change waits for your confirmation: type its name in a
   terminal, or allow the card in the dashboard when Claude asked for it.

`rusuban machine doctor mac` runs the same checks again. `rusuban machine probe` shows what the
dashboard shows: online or offline, free or leased, and by which run.

For graphical QA, provide an interactive test session for the authorized account and configure the
project's computer-use tools for that session. An online SSH probe checks reachability. Verify that
the test tool can see the actual app and send input before recording desktop evidence.

### Dedicated graphical sessions

A Codex worker started with `rusuban worker start <name> <item> <mission.md> --desktop-qa <machine>`
can use the desktop tools on an enrolled SSH machine with a dedicated account. After validating the
driver in its session, enable the capability with `rusuban machine desktop-qa <machine> on`. Use
`off` to revoke it. An owner's desktop and the local host cannot be enabled through this command.

The launcher accepts the worker ID and connects the scoped desktop driver over stdio. The driver
must verify the machine lease and the target session before providing screenshots or input.
Rusuban also checks the worker's lease before each tool call. Use a private, account-local connection
between the launcher and the GUI process.

Workers with `--desktop-qa` use their existing reservation and the `rusuban_desktop_qa` tools to
test staged packages. When launching an app through the machine's configured helper, pass the
assigned worker ID. The separate `rusuban lease --repo` command provisions a source checkout for
remote shell work.

- **Linux X11**. Provision the approved launcher at `<workspace>/desktop-qa/start-mcp.sh`. On the
  Vivo, its Xvfb display provides screenshots and coordinate input. Window discovery and focus
  require a window manager. Report the virtual display in the results. Physical Wayland, hardware
  displays and hardware acceleration require a corresponding test session.
- **macOS**. Install [the macOS driver](macos-desktop-qa/) over SSH as the standard `rusuban` account
  using `sh install.sh`. An administrator arranges a dedicated graphical login. Sign into that
  account at the graphical console and open **Rusuban Desktop QA** in its Applications folder.
  Allow Screen & System Audio Recording and Accessibility for that app, then start a small
  worker to verify screenshot and input under a lease. The launch agent uses a private Unix socket
  in `~/rusuban/desktop-qa` and refuses calls when another account owns the console. On a
  Mac dedicated to QA, an administrator can use an existing Aqua account for the driver and
  keep the SSH worker account separate. Pin that console account in the app bundle, and give
  only the worker account access to the private socket. The driver needs read access to the lease.
  On OpenScreen, the macOS driver can launch the verified installed app with
  `OPENSCREEN_MAC_SOURCE_PICKER=legacy`. The app and the driver keep their own macOS grants.
  Tests of Apple's picker still use the corresponding native checklist.
- **Windows**. Enroll a dedicated guest with its own standard account using
  `setup-windows.ps1`, then use [the guest installer](windows-desktop-qa/install.ps1).
  It starts the driver at logon in the guest's interactive test session. Its private named pipe
  connects the driver to `<workspace>/desktop-qa/start-mcp.ps1` from the account's SSH session.
  Keep the guest console unlocked for the test. Validate the driver before enabling the capability.

## Your own desktop

Add it with `--owner <your GitHub login>`.

- A run asks you on a card before it takes your desktop, and only when it names it, or when nothing
  else fits.
- A run that does not hold its lease is refused the desktop's alias: a hook checks each of its shell
  commands.
- In v0.1 the desktop must be yours, the owner of the instance: you are the one person with a
  dashboard to say yes in.

## How agents use a machine

A run takes a machine with `rusuban lease <machine> --reason <why>`, or with `--os` and `--caps` for
any machine that fits.

- With `--repo <owner/repo>`, the run gets its own worktree there.
- The lease ends with `rusuban release <machine>`, at the latest when the run ends, and never lasts
  past the machine's `maxLeaseMin` (60 minutes by default).
- A dead run's lease frees the machine at its expiry.
- The dashboard's Release button ends any lease.
