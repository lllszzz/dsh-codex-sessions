# Codex Sessions plugin — internal contract

This file is the shared implementation contract for the DSH bundle in this
directory. It is not shipped in the npm file list. Keep the Host, Client, and
agent tools aligned with the shapes below.

Package / row / panel / client module id: `dsh-codex-sessions`.

## User outcome

From the DSH Web UI, a user can:

1. Open **Codex sessions** in the left sidebar (global panel, `main` key
   `codex-sessions`).
2. See local Codex sessions (title, cwd, model, status, last activity), search
   them, and inspect a session's turns and live output.
3. Send a message to one session, start a new Codex session in a chosen cwd,
   interrupt a running turn, and answer Codex approval prompts from the UI.
4. Select multiple sessions and send one instruction to all of them in
   parallel (broadcast composer), then watch their statuses and output.

The DSH agent gets tools to list/read/send/start/wait/interrupt Codex sessions,
so it can orchestrate several Codex sessions concurrently and relay results.

## Codex backend

The manager connects to this machine's shared Codex daemon first: WebSocket
over the Unix socket at
`$CODEX_HOME/app-server-control/app-server-control.sock`. The daemon speaks
JSON-RPC 2.0 over WebSocket and shares thread state/writer locks with other
Codex clients (TUI/IDE), so active sessions can be read, steered, or
interrupted. If the daemon socket is absent or the connection/initialize
fails, start a private `codex app-server --listen stdio://` child and use
newline-delimited JSON as a fallback. The manager must:

- send `initialize` with `clientInfo`
  `{ name: 'dsh-codex-sessions', title: 'DSH Codex sessions', version: '0.1.0' }`,
  then the `initialized` notification;
- match responses by id, buffer lines, tolerate notifications arriving before a
  response, and reject pending calls when the process exits;
- use `thread/list` for discovery, `thread/resume` (with
  `excludeTurns: true`) before `turn/start` on a cold thread, `turn/start` with
  `input: [{ type: 'text', text }]`, `turn/steer` with `expectedTurnId` when
  the target thread already has an active turn, `turn/interrupt`, and
  `thread/turns/list` + `thread/items/list` for history;
- track notifications (`thread/status/changed`, `thread/name/updated`,
  `thread/started`, `turn/started`, `item/started`, `item/completed`,
  `item/agentMessage/delta`, `item/commandExecution/outputDelta`,
  `turn/completed`, `error`, `thread/queue/changed`) to maintain live status,
  the active turn id per thread, and live text/output for in-progress items;
- never auto-approve a Codex server request. Record approval requests and wait
  for a UI decision through `resolveApproval`; `decline`/`cancel` deny. An
  unsupported or malformed server request must be rejected so the Codex turn
  does not hang;
- never print or persist the user's Codex credentials; do not read
  `~/.codex/config.toml` directly. Inherit `CODEX_HOME` and the parent env;
- shut the child down on `dispose()` and clear all timers.

The manager must not depend on DSH packages, so it can be unit-tested with
`node --test`.

### `lib/codex-manager.js` interface

`CodexSessionManager extends EventEmitter`:

```js
new CodexSessionManager({
  codexPath = 'codex',
  requestTimeoutMs = 30000,
  maxSessions = 100,
  readTurns = 20,
  env,              // optional override for the child env
})

await manager.start()                      // spawn + initialize; idempotent
await manager.dispose()                    // kill child, reject pending
manager.getStatus()                        // { ready, codexPath, activeThreads, pendingApprovals }

await manager.listThreads({ limit, cursor, archived = false, cwd } = {})
// -> { threads: SessionSummary[], nextCursor: string | null }

await manager.readThread(threadId, { turns = readTurns, full = false } = {})
// -> { thread: SessionSummary, turns: TurnView[], pendingApprovals: ApprovalView[] }
// Default budget 300 items: userMessage/agentMessage are never dropped; older
// process items are omitted and reported via TurnView.omittedItems. full=true
// raises the budget to 5000 items.

await manager.startThread({ cwd, text })
// -> { threadId, turnId, mode: 'new-turn', status: 'inProgress' }

await manager.sendMessage(threadId, text, { mode = 'auto' } = {})
// mode: 'auto' | 'steer' | 'new-turn'
// auto: steer when the thread has an active turn, otherwise resume+turn/start.
// -> { threadId, turnId, mode: 'steer' | 'new-turn', status }

await manager.sendMany(targets, { mode = 'auto' } = {})
// targets: [{ threadId, text }]; run concurrently, per-target result:
// -> [{ threadId, ok, mode?, turnId?, status?, error? }]

await manager.waitForThread(threadId, { timeoutMs = 60000, turnId = null } = {})
// Wait for the thread to have no active turn. If turnId is supplied, wait for
// that turn to complete. Does not start anything.
// -> { threadId, state, activeTurnId, completed, timedOut, error,
//      lastAgentMessage, pendingApprovals }

await manager.interrupt(threadId)
// -> { threadId, turnId, interrupted: boolean }

await manager.resolveApproval(requestId, decision)
// decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel'
// -> { ok: true, requestId, decision }

manager.getPendingApprovals(threadId?) // ApprovalView[]
```

`SessionSummary`:

```js
{
  id, name, preview, cwd, model, modelProvider,
  state: 'running' | 'idle' | 'not_loaded' | 'error',
  status: { type: 'active', activeFlags } | { type: 'idle' } |
          { type: 'notLoaded' } | { type: 'systemError' },
  loaded: boolean,
  running: boolean,
  activeTurnId: string | null,
  createdAt, updatedAt,                 // epoch seconds
  source, parentThreadId, gitBranch, gitSha
}
```

`TurnView`:

```js
{
  id, status: 'inProgress' | 'completed' | 'interrupted' | 'failed',
  startedAt, completedAt, error: { message } | null,
  items: ItemView[],
  totalItems, omittedItems    // omittedItems > 0 means older process items were trimmed
}
```

`ItemView` (normalized from Codex `ThreadItem`; keep text bounded):

```js
{ id, type: 'userMessage', text }
{ id, type: 'agentMessage', text, phase?, live? }
{ id, type: 'reasoning', summary, content }
{ id, type: 'commandExecution', command, cwd, status, exitCode?, output?, live? }
{ id, type: 'fileChange', status, changes: [{ path, kind }] }
{ id, type: 'mcpToolCall', server, tool, status, arguments?, result? }
{ id, type: 'dynamicToolCall', tool, status, arguments?, output? }
{ id, type: 'webSearch', query }
{ id, type: 'plan', text }
{ id, type: 'collabAgentToolCall', tool, status, receiverThreadIds, agentsStates? }
{ id, type: 'other', label, summary }
```

`ApprovalView`:

```js
{
  requestId, threadId, turnId, method,
  kind: 'command' | 'fileChange' | 'permissions' | 'userInput' | 'other',
  title, detail, params      // params is the bounded JSON payload for display
}
```

At most the latest 100 items of the selected thread need to reach the UI; keep
the payload bounded and state any truncation in the UI. Live agent text and
live command output must appear in `readThread()` while a turn is running.

## Host routes

All routes are under `/codex-sessions/api`, `auth: 'required'`, owner principal
only, JSON responses with `cache-control: no-store`. POST requires
`content-type: application/json` (reject 415 otherwise), rejects cross-site
`Origin` values that do not match the request `Host`, and accepts a missing
`Origin` for non-browser local API clients; a browser form cannot send
`application/json` without a preflight.

- `GET /codex-sessions/api/state?limit=100&archived=0`
  -> `{ ok: true, sessions, pendingApprovals, status: { ready, codexPath, activeThreads }, defaults: { defaultCwd, readTurns }, warnings: [] }`
- `GET /codex-sessions/api/thread?id=<id>&turns=20&full=0`
  -> `{ ok: true, thread, turns, pendingApprovals, truncated, full }`
  With `full=1`, `turns` defaults to 100 and items use the 5000-item budget.
- `POST /codex-sessions/api/send` `{ threadId, text, mode? }`
  -> `{ ok: true, result: { threadId, turnId, mode, status } }`
- `POST /codex-sessions/api/send-batch` `{ targets: [{ threadId, text }], mode? }`
  -> `{ ok: true, results: [{ threadId, ok, turnId?, mode?, status?, error? }] }`
- `POST /codex-sessions/api/start` `{ cwd, text }`
  -> `{ ok: true, result: { threadId, turnId, mode: 'new-turn', status } }`
- `POST /codex-sessions/api/interrupt` `{ threadId }`
  -> `{ ok: true, result: { threadId, turnId, interrupted } }`
- `POST /codex-sessions/api/approval` `{ requestId, decision }`
  -> `{ ok: true }`

Errors: HTTP 4xx/5xx with `{ ok: false, error: { code, message } }`. Codes:
`bad_request`, `forbidden`, `unauthorized`, `not_found`, `busy`, `not_ready`,
`codex_error`, `internal`.
Never leak config secrets or full environment values in error messages.

## Agent tools

Names (all call the same host manager as the UI; approval is UI-only):

- `codex_session_list` — `{ query?, cwd?, includeArchived?, limit? }` ->
  `{ sessions: SessionSummary[] }`; bounded table in `render`.
- `codex_session_read` — `{ threadId, turns?, maxChars?, full? }` ->
  `{ thread, turns, transcript, pendingApprovals, truncated }`; transcript
  bounded. User/agent messages are always included; `full=true` requests all
  items for the selected turns (up to 5000). `omittedItems` is noted in the
  transcript.
- `codex_session_send` — `{ targets: [{ threadId, text }], mode?, waitMs? }` ->
  `{ results, waited }`; concurrently sends; when `waitMs > 0`, waits for each
  target's turn/idle and includes post-wait `state` and `lastAgentMessage`.
- `codex_session_start` — `{ cwd, text, waitMs? }` ->
  `{ threadId, turnId, state?, lastAgentMessage? }`.
- `codex_session_wait` — `{ threadIds: string[], timeoutMs? }` ->
  `{ timedOut, threads: [{ threadId, state, activeTurnId, completed,
  lastAgentMessage, pendingApprovals }] }`.
- `codex_session_interrupt` — `{ threadId }` -> `{ threadId, turnId, interrupted }`.

Tool descriptions must state that sessions run independently and in parallel,
and that approval prompts are answered by the user in the Codex sessions page.
`codex_session_send` calls its targets concurrently; `waitMs` is capped at
180000. Use guidance that the agent should give each session a self-contained
brief and relay findings with follow-up sends when sessions must cooperate.

## Web UI

File: `client.js`, hand-written module-loader bundle:

```js
window.__ModuleLoader__.load({ id: 'dsh-codex-sessions', factory(require) { ... } })
```

- `inject: ['locale', 'slots']`.
- Register `sidebar.panellist` id `codex-sessions`, order 30, label
  `() => t('panel')`, component icon; and `main` key `codex-sessions`.
- Use only `--dsw-alias-*` theme tokens (`--dsw-alias-bg-base`,
  `--dsw-alias-bg-layer-1`, `--dsw-alias-bg-layer-2`,
  `--dsw-alias-bg-overlay`, `--dsw-alias-border-l1`, `--dsw-alias-border-l2`,
  `--dsw-alias-brand-primary`, `--dsw-alias-label-primary`,
  `--dsw-alias-label-secondary`, `--dsw-alias-state-error-primary`,
  `--dsw-alias-state-idle-primary`, `--dsw-alias-state-success-primary`,
  `--dsw-alias-state-warn-primary`). No hard-coded palette except artwork.
- Do not import `@deepseek-ai/dsh-client-ui-primitives` or any other DSH Client
  package. Use `require('react')` only.
- Text goes through `ctx.locale.register(NS, { zh, en })` and
  `ctx.locale.bind(NS)`; both Chinese and English dictionaries.
- Layout: header with title, readiness dot, refresh, search, "New session".
  Left list of sessions (title, cwd short, model, time, state pill, checkbox).
  Right pane: focused thread transcript + composer; with 2+ selected sessions,
  a parallel dispatch view that lists selected sessions and sends one message
  to all via `send-batch`. New-session panel with cwd + first message.
  Pending Codex approvals render as a card with Allow once / Allow for session
  / Deny buttons, clearly marked as a user-only decision.
- Poll `state` every 2500 ms, focused `thread` every 1200 ms; pause when
  `document.hidden`; avoid overlapping requests; manual refresh and refresh
  immediately after mutations. Show errors inline and recover.
- Must remain usable in light and dark themes, at narrow widths (~390px) and
  desktop. No iframe, no DOM writes outside the component, no `document.body`
  append except a portal if a modal truly needs it (prefer inline panels).
- Display thread IDs and cwd with copy-on-click optional. Never show secrets.

## Non-goals for v1

- No deleting or archiving Codex sessions, no edits to Codex config. (New
  sessions may be started through `thread/start`.)
- No auto-approval, no permission bypass.
- No remote Codex hosts; only this machine's `CODEX_HOME`.
- No historical search across Codex logs beyond the session metadata.
