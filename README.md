**English** | [简体中文](README.zh-CN.md)

# dsh-codex-sessions

Manage **local** Codex sessions from the DSH Web UI, and let the DSH agent orchestrate multiple Codex sessions in parallel through tools.

Repository: <https://github.com/lllszzz/dsh-codex-sessions>

## Features

| Entry point | What it does |
|---|---|
| Sidebar **Codex sessions** | Session list, search, status, layered transcript (user messages / Codex answers / collapsible process), live output, sending and follow-ups, new sessions, interrupt, approvals, broadcast |
| Tool `codex_session_list` | List local Codex sessions (full thread id, title, cwd, model, state) |
| Tool `codex_session_read` | Read recent turns, live output, and pending approvals; user/answer messages are always kept, and `full=true` returns the complete process |
| Tool `codex_session_send` | Send messages to one or more sessions concurrently; `waitMs` waits for and returns results |
| Tool `codex_session_start` | Start a new Codex session in a chosen directory with a first message |
| Tool `codex_session_wait` | Wait for one or more sessions to finish their current turn and return the latest replies |
| Tool `codex_session_interrupt` | Interrupt the currently running turn of a session |

Approval prompts can only be answered by you in the page's approval cards; the tools never approve Codex actions on your behalf.

## Installation

Requirements: a DSH Web profile (this plugin declares `engines.dsh: ^0.4.0-rc.2`, Node.js >= 22.19) and a logged-in `codex` CLI on `PATH`.

### Install through DSH (recommended)

DSH's **Plugins → Add plugin → Install third-party plugin** natively supports npm packages, Git repositories, and local directories. This plugin is not published to npm, so use the GitHub repository URL:

1. Open the **Plugins** page in DSH.
2. Click **Add plugin** → **Install third-party plugin**.
3. Enter the source:

   ```text
   https://github.com/lllszzz/dsh-codex-sessions
   ```

4. Install and enable it, then refresh DSH. **Codex sessions** appears in the left sidebar.

The equivalent CLI install (verified in a fresh isolated profile: it pulls from GitHub, adds the bundle, and activates it):

```bash
dsh plugin --profile web add -w https://github.com/lllszzz/dsh-codex-sessions
```

### Local development install

Clone the repository and install it as a local directory:

```bash
git clone https://github.com/lllszzz/dsh-codex-sessions.git
cd dsh-codex-sessions
dsh plugin --profile web add -w file:"$(pwd)"
```

You can also select this local directory from **Plugins → Add plugin**. Refresh the page after installing; **Codex sessions** will appear in the left sidebar.

## Usage

### Web panel

1. Click **Codex sessions** in the left sidebar.
2. Pick a session on the left and read the transcript and live output on the right: your messages appear as highlighted bubbles on the right, while Codex's final reply gets its own highlighted card. Reasoning, commands, file changes, tool calls, and intermediate progress are grouped under an expandable **Process** section (collapsed by default when an answer exists, expanded while work is running, and toggled by clicking its header). Send with Enter; use Shift+Enter for a new line (Ctrl/Cmd+Enter also sends).
   If part of the record was omitted, a **Load full transcript** button appears at the top; it loads the latest 100 turns and up to 5000 items.
3. Click **Interrupt** while a turn is running.
4. Select two or more sessions to open **parallel dispatch**: write one instruction and send it to every selected session, with per-session results and state below.
5. Click **New session**, enter a working directory and first message, and start a new Codex session.
6. When Codex requests approval, an approval card appears at the top of the session: **Allow once**, **Allow for session**, or **Deny**. This is a user-only action.

### Let the DSH agent run sessions in parallel

Ask DSH, for example:

> Use Codex sessions to check three modules in parallel: list the sessions first, send tasks to A, B, and C, wait for them to finish, then summarize the results and follow up across them.

The agent discovers sessions with `codex_session_list`, dispatches concurrently through `codex_session_send` (`targets`, optionally with `waitMs`), collects results with `codex_session_read` / `codex_session_wait`, and exchanges findings with follow-up `codex_session_send` calls. Give each session a self-contained brief; when sessions need to share intermediate artifacts, agree on a common file path or directory.

## Configuration

Override the `config` of the `codex-sessions` row in the profile's `cordis.patch.yml`:

| Key | Default | Description |
|---|---|---|
| `codexPath` | `codex` | Codex CLI used for the stdio fallback; a bare command name resolves through PATH (not started in daemon mode) |
| `maxSessions` | `100` | Session list limit (1–100; the Codex list page size) |
| `readTurns` | `20` | Default recent turns read by the page/tools (1–100) |
| `requestTimeoutMs` | `30000` | Per-request app-server RPC timeout (1s–120s) |
| `defaultCwd` | host cwd when DSH started | Initial value for **New session** and base directory for relative paths |

## Data and permissions

- The host first connects to the local Codex daemon's Unix WebSocket control socket (`~/.codex/app-server-control/app-server-control.sock`), so it can manage sessions running in Codex TUI or other clients. If the daemon is unavailable, it falls back to spawning `codex app-server --listen stdio://`. Both inherit the current user's `CODEX_HOME` and Codex login; the plugin never reads, stores, or prints credentials.
- `/codex-sessions/api/*` routes require DSH login and allow only the `owner` principal. POST accepts only `application/json` and validates same-origin `Origin`.
- The plugin never auto-approves and never bypasses Codex sandbox/permission policies; approval decisions come only from clicks in the page.
- The plugin manages local Codex sessions only. It can start new sessions, but it does not delete or archive sessions, change Codex config, or connect to remote Codex hosts.

## Known limitations

- Sessions are accessed through the shared Codex daemon first, so reading, steering, or interrupting a Codex TUI session normally works. If the daemon is not running and the plugin falls back to its own `codex app-server`, a session still locked by another Codex process may return busy on resume/send; use the running Codex daemon or end that session first.
- The default transcript budget is 300 items: **user messages and Codex answers are never dropped**. Older process items (reasoning/commands/tool calls) may be omitted with an explicit notice and a **Load full transcript** button. Full loading is capped at the latest 100 turns and 5000 items; even earlier content or very long single outputs may still be truncated, so check the original Codex session. The `codex_session_read` tool defaults to a 16k-character transcript; increase `maxChars`/`turns` or set `full=true` for more.
- Approval cards cover command/file-change/permission approval requests received on the current connection. Tool user-input questions, MCP elicitation, and similar complex interactions are rejected immediately with an error so Codex turns do not hang.
- The page updates by polling (2.5s list, 1.2s focused thread), not token-by-token streaming; streaming text updates at the polling interval.
- Pending approval indicators appear only while the **Codex sessions** page is open. Agent tool results report pending approvals, but there is no system-level notification.
- The session list shows at most the latest 100 sessions; older sessions remain available in the Codex client.
- There is no full-text search across historical sessions; filtering covers title, preview, cwd, model, and id.

## Development and verification

```bash
npm run check          # node --check for runtime and test files
npm test               # host harness + manager tests + client tests (no Codex process needed)
npm run test:live      # real local Codex daemon/stdio smoke; creates and deletes scratch threads
```

`tests/client-static.mjs` tests state and interaction logic with a lightweight React/DOM shim; it is not a browser rendering check. Visuals, real keyboard/focus behavior, and desktop title-bar spacing still need to be confirmed in a browser.

Internal interface contract: [CONTRACT.md](./CONTRACT.md). Protocol probe notes: [notes/PROTOCOL.md](./notes/PROTOCOL.md).

## Repository layout

```text
index.js                Host plugin: HTTP routes, agent tools, config, error mapping
client.js               Web UI: sidebar entry + React panel (no build step)
lib/codex-manager.js    Codex app-server manager: threads, turns, live output, approvals
lib/ws-unix-client.js   Dependency-free WebSocket-over-Unix client for the shared daemon
cordis.patch.yml        DSH bundle patch (inserts the plugin row on install)
locale/                 Plugin page title and description (zh / en)
icon.svg                Plugin icon
tests/                  Offline unit tests, mocked UI tests, live integration smoke
notes/                  Protocol probe, UX review, and development notes (historical)
CONTRACT.md             Internal layers, interfaces, and data-shape contract
```

## License

MIT; see [LICENSE](./LICENSE).
