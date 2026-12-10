# dTerm — Smart Terminal

A full interactive terminal for Devin — starting with a complete SSH client,
no external tools needed. The terminal runs in a real `xterm.js` webview
tab, and a bundled MCP server lets the Devin agent work on the same host
alongside you.

The console is built for an **AI-first workflow**: the agent does the work,
you watch what it does in the activity feed, and you can type into the same
shell to help at any moment.

## Features

- **Real interactive terminal** — persistent remote shell over a PTY
  (`TERM=xterm-256color`): arrows, Tab completion, history, `mc`, `vim`,
  `htop`, mouse reporting and window resizing all work.
- **Customizable look** — 8 color themes (Dracula, Catppuccin Mocha,
  Tokyo Night, Solarized Dark, Gruvbox, Nord, One Dark, Monokai), bundled
  Iosevka and JetBrains Mono fonts plus system fonts, letter-spacing and
  font-size controls.
- **Agent activity feed** — a collapsible drawer under the terminal streams
  every agent-side operation (commands, exit codes with duration, file
  transfers, connect events, errors) with timestamps. The last action is
  also mirrored in the header.
- **Session persistence** — the console tab and the connection restore
  automatically after `Developer: Reload Window` (key/agent auth; password
  sessions re-ask). If the remote host has `tmux` or `screen`, the shell
  runs inside it, so remote state (open `mc`, `vim`, running jobs) survives
  reconnects too.
- **Scrollback search** — Ctrl+Shift+F, 50k-line scrollback.
- **Shared shell** — you and the agent use the same shell: you can watch the
  agent's commands in the terminal and the activity feed, and the agent can
  read the screen and type into the shell through its MCP tools.
- **SFTP** — the agent can read, write and list remote files over the same
  connection.
- **Secure auth** — SSH agent/Pageant, private keys (encrypted keys ask for
  a passphrase only when needed), password and keyboard-interactive auth.
  Host-key verification with a Trust/Reject prompt and saved fingerprints.
  Secrets are never persisted — only a "key is encrypted" flag is stored.
- **Manual connect form + telnet** — when the console is disconnected, a
  connect card is shown right inside the tab: enter a host (or
  `user@host:port`), pick `ssh` or `telnet`, and go. Telnet handles option
  negotiation (TTYPE, NAWS window size, ECHO/SGA) natively; SFTP and agent
  `exec` remain SSH-only.

## Installation

### From Open VSX

Search for **dTerm — Smart Terminal** (`denis-vl.dterm`) in the Extensions
view, or install from
[open-vsx.org](https://open-vsx.org/extension/denis-vl/dterm).

### From a `.vsix` file

Download `dterm-*.vsix` from
[GitHub Releases](https://github.com/denis-vl/dterm/releases), then run
`Extensions: Install from VSIX...` from the command palette.

### Enable the MCP tools (optional, for the agent)

Add this to `%APPDATA%\devin\mcp_config.json` (create the file if it does
not exist):

```json
"dterm": {
  "transport": "stdio",
  "command": "node",
  "args": ["C:/Users/<you>/.devin/extensions/denis-vl.dterm-*/mcp-server.mjs"],
  "env": {}
}
```

Point `args` at the `mcp-server.mjs` inside the installed extension folder,
then start a new Devin session. The agent will get `ssh_connect`,
`ssh_exec`, `ssh_read_file`, `ssh_write_file`, `ssh_list_dir`,
`ssh_open_console`, `ssh_console`, `ssh_shell_input`, `ssh_agent_log` and
session-management tools.

## Usage

1. Run **dTerm: Open Console** from the command palette — if nothing is
   connected, a connect card appears in the tab: enter a host
   (`user@host:port` works too), choose `ssh` or `telnet`, press Connect.
   You can also run **dTerm: Connect...** for the classic prompt flow.
2. For SSH, pick an auth method and trust the host key once. For telnet,
   the remote login prompt appears right in the terminal.
3. A login shell opens in the tab — type directly, or let the agent drive
   it through the MCP tools.
4. Click **▸ activity** in the toolbar to open the live feed of what the
   agent is doing.

## Limitations

- One persistent connection per window; no jump hosts or port forwarding
  yet.
- Remote session continuity requires `tmux` or `screen` already installed
  on the host (the extension detects them, it never installs anything).
- Cancelling an agent-side command closes the SSH channel; a remote process
  that ignores the close may keep running.

## Privacy & security

- The local API used by the agent binds only to `127.0.0.1` on a random
  port and requires a per-window bearer token.
- Passwords and passphrases are entered in IDE input boxes, kept in memory
  only and never stored.
- Agent tools never take a password argument — secrets stay out of chat
  and tool arguments.

## License

MIT
