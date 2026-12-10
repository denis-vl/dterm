# Devin SSH Console

A Devin/VS Code–compatible extension that brings a full interactive SSH client
into the IDE — no external binaries. SSH is implemented in-process with the
`ssh2` library; the terminal UI is a real `xterm.js` running in a webview tab,
and a local HTTP API exposes the same session to an MCP server so the Devin
agent can drive it too.

The console is designed for an **AI-first workflow**: the human watches what
the agent does on the host, and can type into the same shell to help.

## Features

- **Real interactive terminal** — a webview editor tab running xterm.js:
  persistent remote shell over a PTY (`TERM=xterm-256color`), so arrows, Tab
  completion, history, `mc`, `vim`, `htop`, mouse reporting and `SIGWINCH`
  resizing all work.
- **Customizable look** — toolbar with 8 color themes (Dracula, Catppuccin
  Mocha, Tokyo Night, Solarized Dark, Gruvbox, Nord, One Dark, Monokai),
  bundled Iosevka and JetBrains Mono fonts plus system fonts, letter-spacing
  and font-size controls. Choices persist in webview state.
- **Agent activity feed** — a collapsible drawer under the terminal streams
  every agent-side operation (exec commands, exit codes with duration, SFTP
  reads/writes, connect events, errors) with timestamps, so the human can
  watch what the AI is doing. The last action is also mirrored in the header.
- **Session persistence** — non-secret session parameters are stored in
  `globalState`; after `Developer: Reload Window` the console tab and the
  connection restore automatically (key/agent auth only; password sessions
  re-ask). If the remote host has `tmux` or `screen`, the shell runs inside
  `tmux -2 new-session -A -s devin-ssh` / `screen -xRR devin-ssh`, so remote
  state (open `mc`, `vim`, jobs) survives reconnects too. Passphrases are
  asked only when the key is actually encrypted.
- **Scrollback search** — Ctrl+Shift+F, 50k-line scrollback.
- **Human + agent sharing** — the user types in the same shell the agent can
  watch (`GET /transcript`) and type into (`POST /shell-input`). Agent-side
  `ssh_exec` runs on separate multiplexed channels and does not spam the
  console while a user shell is active.
- **SFTP on the same connection** — read/write/list run in parallel with the
  shell over standard SSH channel multiplexing; one TCP connection, one login.
- **User-controlled auth** — SSH agent/Pageant pipe, private key (+ encrypted
  key passphrase retry), password prompt, keyboard-interactive. Host-key
  verification with a Trust/Reject modal and persisted fingerprints.

## Security model

- The HTTP API binds only to `127.0.0.1` on a random port.
- Every API call requires a per-window bearer token stored in
  `~/.devin/devin-ssh/session.json` (mode `0600`).
- Passwords/passphrases are entered in IDE input boxes, kept in memory only
  and never persisted; only a boolean `needsPassphrase` flag is saved.
- MCP `ssh_connect` never takes a password argument — secrets stay out of
  chat/tool arguments.

## Architecture

```
Devin agent ──MCP stdio──> mcp-server.mjs ──HTTP+Bearer──> extension LocalApi ──> SshService (ssh2)
user keystrokes ──> webview xterm.js ──postMessage──> extension ──> PTY shell channel
PTY output ──> Transcript buffer ──> webview render + /transcript API
agent ops ──> agent-log buffer ──> activity feed in webview + /agent-log API
```

- `extension.js` — extension host: `SshService` (connect/exec/shell/SFTP),
  `Transcript` (ring buffer + fan-out), `LocalApi` (HTTP), webview panel.
- `mcp-server.mjs` — stdio MCP proxy; reads `session.json` and forwards to
  the API. Tools: `ssh_status`, `ssh_open_console`, `ssh_connect`,
  `ssh_disconnect`, `ssh_exec`, `ssh_input`, `ssh_console`, `ssh_shell_input`,
  `ssh_agent_log`, `ssh_read_file`, `ssh_write_file`, `ssh_list_dir`.
- `tools/console-snap/` — offline snapshot harness: renders the same
  xterm.js + fonts + themes from a live `/transcript` pull so the agent can
  produce console screenshots (or use an OS-level `CopyFromScreen` capture).

### Local HTTP API

| Route | Method | Purpose |
| --- | --- | --- |
| `/health` | GET | liveness (no auth required for `/` and `/health`) |
| `/status` | GET | connection state, active execs, shell/panels flags |
| `/open` | POST | open/reveal the console tab |
| `/connect` | POST | connect `{host, port, username, authMethod, keyPath, agentPath, passphrase, force}` |
| `/disconnect` | POST | drop the connection and forget the saved session |
| `/exec` | POST | run command `{command, timeoutMs, pty, stdin}` |
| `/input` | POST | write to the most recent exec channel |
| `/shell-input` | POST | write to the interactive user shell |
| `/transcript` | GET | console tail `?chars=N&plain=1` (`plain` strips ANSI) |
| `/agent-log` | GET | agent activity log (exec/sftp/session markers) `?chars=N&plain=1` |
| `/read` `/write` `/list` | POST | SFTP operations |

## Install (development)

```powershell
npm install
npm run check
npm run package
devin-desktop --install-extension .\devin-ssh-0.2.0.vsix --force
```

Add the MCP proxy to `%APPDATA%\devin\mcp_config.json`:

```json
"devin-ssh": {
  "transport": "stdio",
  "command": "node",
  "args": ["C:/path/to/devin-ssh/mcp-server.mjs"],
  "env": {}
}
```

Devin reads MCP config at session start — after editing it, open a new session.
After changing extension code, reload the window
(`Developer: Reload Window`).

## Usage

1. Run `Devin SSH: Open Console` (or MCP `ssh_open_console`).
2. Run `Devin SSH: Connect...` (or MCP `ssh_connect`), trust the host key once.
3. A login shell opens automatically; type directly in the tab.
4. The agent can run `ssh_exec`, read the screen via `ssh_console`/
   `GET /transcript`, and type via `ssh_shell_input`/`POST /shell-input`.
5. Click `▸ activity` in the toolbar to watch the live agent-operation feed.

## Implementation notes (lessons learned)

- A `Pseudoterminal` without an `onDidWrite` event renders nothing — the
  event is how the IDE subscribes to output. (This project originally used a
  pseudoterminal; the webview approach supersedes it.)
- In the webview script, do not call helper `const`s before their declaration
  (TDZ) — a mid-script `ReferenceError` silently leaves a half-dead terminal.
- `document.fonts.load()` the bundled webfonts **before** xterm measures cell
  width; otherwise cells are sized for the fallback font and text looks
  over-spaced.
- `@xterm/addon-webgl` **and** `@xterm/addon-canvas` produced stray gaps
  after some glyphs on certain font/GPU combos — this build ships the DOM
  renderer only.
- Full-screen curses apps enable application-cursor mode: send arrow keys as
  SS3 (`ESC O A` …) rather than CSI (`ESC [ A`).
- Log/marker lines written while a remote shell is at a mid-line prompt need
  `ESC[2K\r…\r\n`; a bare `\n` produces a staircase because it does not reset
  the column.
- Replay the transcript tail into a restored panel only **after** fonts are
  loaded and the first `fit()` ran at final size, preceded by
  `ESC[0m ESC[2J ESC[H`; otherwise lines wrap at a transient width.

## Limitations

- One persistent connection per window; no jump hosts or port forwarding yet.
- Remote session continuity requires `tmux`/`screen` on the host (auto-
  detected, never installed by the extension).
- No background-job registry — bound long commands with `timeoutMs`.
- Cancelling an exec closes the channel; a remote process ignoring the close
  may keep running.

## Release checklist

- [x] `publisher` (`denis-vl`), `repository`, `author`, `icon`.
- [x] `npm run check && npm run package` → `devin-ssh-0.2.0.vsix`.
- [ ] Create the GitHub repo and push (`denis-vl/devin-ssh`).
- [ ] Open VSX: `npx ovsx publish` (needs `OVSX_PAT` + namespace
  `denis-vl` created at open-vsx.org).
- [ ] VS Marketplace: `vsce publish` (needs an Azure DevOps PAT + publisher
  `denis-vl` created in the Marketplace management portal).
- [ ] Post-release smoke test: install from registry on a clean profile,
  connect, shell input, `mc`, theme/font switch, reload-window restore.
