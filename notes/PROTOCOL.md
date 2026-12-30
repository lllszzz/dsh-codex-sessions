# Codex app-server protocol findings (probed 2026-12-30)

Environment: `codex-cli 0.180.0` at `/usr/local/bin/codex`, Linux x86_64,
Node v24.24.0. Probes used the real `~/.codex` only to list/read existing
sessions; all prompt/turn tests used scratch threads under
`/tmp/dsh-codex-sessions-probe` and deleted them afterwards. No credentials
were read from or written to `~/.codex/config.toml`; nothing in this plugin
reads config.toml or prints the environment.

## Transports

Two app-server transports exist on this machine and both were verified:

1. **Shared daemon (default, preferred)** — WebSocket over a Unix socket at
   `$CODEX_HOME/app-server-control/app-server-control.sock` (here a symlink to
   `/tmp/codex-daemon-1000/<hash>`). URL form used by `ws`:
   `ws+unix://<socket>:/`; our dependency-free client in
   `lib/ws-unix-client.js` connects with a standard HTTP `GET /` upgrade over
   `node:net`. The daemon is a normal JSON-RPC 2.0 app-server: `initialize`
   returns `{userAgent, codexHome, platformFamily, platformOs}`; messages can
   be one JSON object per WebSocket text frame or newline-delimited within a
   frame; our client accepts both. `initialize` result observed as
   `userAgent: "codex-tui/0.180.0 ... (dsh-codex-sessions; 0.1.0)"` from the
   TUI-spawned daemon. Multiple connections are allowed.
2. **Stdio fallback** — spawn `codex app-server --listen stdio://` (newline-
   delimited JSON on stdin/stdout). Same protocol; used when the daemon socket
   is absent, fails to connect, or the initialize handshake fails. Verified
   working end to end (`transport: 'stdio'` and fallback path both exercised).

`codex app-server proxy` was not used (it failed against this daemon in the
task's quick test). The daemon's writer lock and thread state are shared across
clients of the same daemon; separate stdio app-server processes do not share
in-memory state (see "Active-thread conflicts").

## Handshake and core RPC shapes

- Client → `initialize {clientInfo: {name:'dsh-codex-sessions', title:'DSH Codex
  sessions', version:'0.1.0'}}`; server responds with the result above; then
  client → notification `initialized {}`. No capabilities/experimental API are
  needed for the methods used here. (`thread/queue/list` requires
  `experimentalApi`; not used.)
- `thread/list {limit, archived, cursor?, cwd?}` → `{data: Thread[],
  readStates, nextCursor, backwardsCursor}`. `sortKey` defaults to recency;
  `limit` is per page (e.g. 20 returned `nextCursor`).
- `thread/read {threadId, includeTurns:false}` → `{thread: Thread, readState}`.
  `includeTurns:true` still works for old sessions but emits a
  `deprecationNotice`: "Full-history hydration is deprecated for paginated
  threads; omit includeTurns ... page with thread/turns/list and
  thread/items/list."
- `thread/turns/list {threadId, limit, sortDirection:'desc', itemsView:'full'}`
  → `{data: ThreadListTurn[], nextCursor, backwardsCursor, itemsRevision}`.
  `data` is newest-first for `sortDirection:'desc'`; pass `nextCursor` as
  `cursor` to page older turns. Works for old on-disk sessions even when
  `thread/read` reports `status: {type:'notLoaded'}`. `itemsView:'full'` returns
  full items (including `commandExecution.aggregatedOutput` and reasoning
  content). `itemsView:'summary'`/`'notLoaded'` return less/empty items; our
  `readThread` falls back to `thread/items/list` when a turn's `itemsView` is
  not `full`.
- `thread/items/list {threadId, turnId?, limit, cursor?}` → `{data:
  [{turnId, item, startedAtMs, completedAtMs}], nextCursor}`; cursor-based
  pagination. Used as the `itemsView != 'full'` fallback (bounded to 5 pages).
- `thread/resume {threadId, excludeTurns:true}` → `{thread, cwd, model,
  modelProvider, approvalPolicy, sandbox, ...}`. On the daemon this also
  subscribes the connection to live notifications for that thread. On a cold
  stdio thread it loads it and works; on a live thread in another stdio process
  it fails `-32600 "thread <id> already has an active writer"`.
- `thread/start {cwd?}` → `{thread, cwd, model, modelProvider, approvalPolicy,
  sandbox, ...}`; default policy observed `approvalPolicy:'on-request'`,
  `sandbox:{type:'dangerFullAccess'}`. Creating a thread emits `thread/started`.
- `turn/start {threadId, input:[{type:'text', text}]}` → `{turn}`. The response
  `turn` can arrive before persistence (`items:[], itemsView:'notLoaded',
  status:'inProgress'`); `turn/started` notification follows (and may precede
  the response on a fast server; both orders handled).
- `turn/steer {threadId, expectedTurnId, input:[{type:'text', text}]}` →
  `{turnId}`. Err shapes: wrong id → `-32600 "expected active turn id `<x>` but
  found `<y>`"`; no active turn (race) → error containing "no active turn".
  A successful steer appends a `userMessage` item into the **same** turn;
  the running turn continues and the model processes the message after the
  in-flight step (observed: steer during `sleep 10` was answered after the
  command finished, one `turn/completed`).
- `turn/interrupt {threadId, turnId}` → `{}`; emits `turn/completed` with
  `turn.status:'interrupted'` (and `thread/status/changed` idle). Calling it
  again → `-32600 "no active turn to interrupt"`.
- `thread/delete {threadId}` → `{}`; emits `thread/deleted` and removes the
  rollout. Verified clean for scratch threads (including an empty one).
- `thread/resume` on a freshly created, empty thread returns `-32600 "no rollout
  found for thread id ..."`; `thread/turns/list` on it returns `-32600 "thread
  ... is not materialized yet; thread/turns/list is unavailable before first
  user message"`. `turn/start` works directly and materializes the thread
  (this is why `_startTurnOnThread` tolerates an unmaterialized resume error,
  then tries to subscribe again after `turn/start`). `thread/read` works before
  materialization.

### Sending while a turn is active

`turn/start` on a thread that already has an active turn is **not** rejected:
it returns the *active* turn id (same `turn.id`) and the new input is folded
into the active turn as an extra `userMessage` (no second `turn/started`/
`turn/completed` was observed; with a steer too, the active turn ended up with
two extra user messages). Therefore the manager uses the contract's
`mode:'auto'` rule: **steer when the thread has an active turn, otherwise
resume+turn/start**. `mode:'new-turn'` always calls turn/start (server folds
if active). If auto cannot resolve an active turn id (rare daemon lag), it
falls back to turn/start; explicit `mode:'steer'` with no active turn throws
`bad_request`.

### Thread/status/turn/item shapes observed

- `Thread.status`: `{type:'active', activeFlags:string[]}` |
  `{type:'idle'}` | `{type:'notLoaded'}` | `{type:'systemError'}`.
  `activeFlags` includes `waitingOnApproval`, `waitingOnUserInput` while an
  approval/user-input request is pending. On the daemon `thread/list` returns
  active/idle for daemon-loaded threads and `notLoaded` for others; an active
  thread has `canAcceptDirectInput:true` in `thread/read`. `thread/list` can
  lag for a brand-new thread on a second connection; `thread/read` and events
  are authoritative.
- `thread/status/changed` → `{threadId, status}`.
- `turn/started` → `{threadId, turn}`; `turn/completed` → `{threadId, turn}`
  (`turn.status`: `completed|interrupted|failed|inProgress`; `turn.error`:
  `{message,...}|null`; `turn.completedAt` epoch seconds). `turn.items` in
  notifications is often summary-only (e.g. only the final `agentMessage`), so
  the manager keeps live items separately and merges.
- `item/started`/`item/completed` → `{threadId, turnId, item, startedAtMs,
  completedAtMs?}`. `item` is a flat `ThreadItem`; lifecycle times
  (`startedAtMs`/`completedAtMs`) appear inside the item too.
- `item/agentMessage/delta` → `{threadId, turnId, itemId, delta}`
  (delta is often a few tokens, e.g. `"OK"`, `"```"`, `"text"`).
- `item/commandExecution/outputDelta` → `{threadId, turnId, itemId, delta}`.
  The first chunk can be absent from deltas; completed
  `commandExecution.aggregatedOutput` is authoritative (and `item/completed`
  has `status`, `exitCode`, `durationMs`, `cwd`, `command`).
- `item/reasoning/textDelta` is very chatty (68 events in a two-turn probe);
  per lead guidance the manager ignores reasoning/plan deltas for the live view
  and relies on `item/completed` plus persisted history for reasoning content.
- Other notifications seen and safely ignored/emitted raw: `thread/started`,
  `thread/name/updated`, `thread/closed`, `thread/deleted`,
  `thread/queue/changed`, `thread/tokenUsage/updated`,
  `account/rateLimits/updated`, `mcpServer/startupStatus/updated`,
  `configWarning`, `warning`, `deprecationNotice`, `remoteControl/...`.
- `serverRequest/resolved` → `{threadId, requestId}`; used to clear a pending
  approval resolved elsewhere (e.g. another Codex client on the shared daemon).

## readThread strategy

`readThread(threadId, {turns})`:

1. `thread/read {includeTurns:false}` for authoritative metadata/status.
2. If the thread appears active and our connection is not yet subscribed (e.g.
   an active TUI thread in the shared daemon), best-effort `thread/resume
   {excludeTurns:true}` to subscribe to live events (throttled, errors such as
   stdio `active writer` are ignored so reads still work).
3. `thread/turns/list {limit:turns, sortDirection:'desc', itemsView:'full'}`,
   reversed to chronological; `nextCursor != null` marks older turns omitted
   (`truncated`). On error (older servers) falls back to
   `thread/read {includeTurns:true}` and slices the last `turns` turns.
4. Per-turn `thread/items/list` fallback when `itemsView !== 'full'`.
5. Merge live state for the thread: persisted items + live items by id
   (`mergeItemViews`: live stream text/output while running; persisted terminal
   text/output/status wins once finished), append live-only items (e.g. a
   running `commandExecution` or a steer `userMessage`), append the active turn
   placeholder if the persisted page has not caught up, and overlay live turn
   status/error/completion. Live `commandExecution` output is accumulated from
   `outputDelta`; live `agentMessage` text from `agentMessage/delta`. Both
   carry `live:true` while in progress.
6. `activeTurnId` is derived from tracked state or an `inProgress` turn found in
   persisted history; `thread/read` itself does not expose an active turn id
   (it only has thread status), so `readThread`/`sendMessage` scan
   `thread/turns/list` for `status:'inProgress'` when needed.
7. Bound payload: per-field limits (see `lib/codex-manager.js` constants:
   agent/user text 8k, reasoning 4k, command 2k, output 8k, tool payload 4k,
   other summary 1k). The display budget is 300 items by default (`full=true`
   raises it to 5000): all `userMessage` and `agentMessage` items are always
   kept; remaining budget goes to the newest process items (reasoning, commands,
   tools, file changes). Each turn reports `totalItems`/`omittedItems`, and
   `trimmed` is folded into `truncated`. (Live retention still uses
   `MAX_ITEMS=100`.)
8. Returns `{thread, turns, pendingApprovals, truncated}`; `truncated` is an
   extra field the Host route already consumes (`detail?.truncated`).

Live-read verification: in the real probe `readThread` observed an in-progress
turn with `commandExecution {status:'inProgress', live:true}` while a shell
command was running, and an in-progress `agentMessage {live:true, text:"..."}`
while the model streamed. In fake-server tests the exact delta accumulation is
deterministic (`Hel` → `Hello`).

## Approvals

Server requests are JSON-RPC requests (have `id`); observed ids are **numbers**
(`0`, `1`, `2`, ...; the daemon used higher numbers like `13`/`17`), while the
Host API requires a string `requestId`. The manager exposes
`ApprovalView.requestId = String(rawId)` and stores the raw id internally so
the response uses the original numeric/string JSON-RPC id.

Recorded pending (never auto-approved): `item/commandExecution/requestApproval`
(command), `item/fileChange/requestApproval` (fileChange),
`item/permissions/requestApproval` (permissions), and legacy
`execCommandApproval` / `applyPatchApproval`. All other server requests
(`item/tool/requestUserInput`, `mcpServer/elicitation/request`,
`item/tool/call`, auth/attestation, unknown) are rejected immediately with a
JSON-RPC error so the turn does not hang (matches README "Known limitations");
malformed params for a supported method are rejected with `-32602`.

Observed params:

- `item/commandExecution/requestApproval`:
  `{kind:'command'|'writeStdin'|'humanCommand', threadId, turnId, itemId,
  startedAtMs, environmentId, command, cwd, commandActions,
  proposedExecpolicyAmendment, availableDecisions?}`; a sandbox-retry prompt
  adds `approvalId:"sandbox-retry:<uuid>"` and `reason:"command failed; retry
  without sandbox?"`. Example `availableDecisions: ["accept",
  {acceptWithExecpolicyAmendment:{execpolicy_amendment:["ls","-la"]}},
  "cancel"]`; `decline` was accepted by the server even when not listed and
  caused `commandExecution.status:'declined'` without erroring the turn.
- `item/fileChange/requestApproval`: `{threadId, turnId, itemId,
  startedAtMs, reason, grantRoot}`. The `fileChange` item (with `changes:
  [{path, kind:{type:'add'}, diff}]`) is streamed via `item/started` before the
  request; the manager enriches `detail`/`params.changes` from the live item.
- `item/permissions/requestApproval`: `{cwd, environmentId, itemId,
  permissions, reason, startedAtMs, threadId, turnId}`.

Wire responses (`buildApprovalResponse`):

| method | accept | acceptForSession | decline | cancel |
|---|---|---|---|---|
| `item/commandExecution/requestApproval` | `{decision:'accept'}` | `{decision:'acceptForSession'}` | `{decision:'decline'}` | `{decision:'cancel'}` |
| `item/fileChange/requestApproval` | `{decision:'accept'}` | `{decision:'acceptForSession'}` | `{decision:'decline'}` | `{decision:'cancel'}` |
| `execCommandApproval` | `{decision:'approved'}` | `{decision:'approved_for_session'}` | `{decision:{denied:{rejection:'Declined by user'}}}` | `{decision:'abort'}` |
| `applyPatchApproval` | same as `execCommandApproval` | | | |
| `item/permissions/requestApproval` | `{permissions: requested, scope:'turn'}` | `{permissions: requested, scope:'session'}` | `{permissions:{}, scope:'turn'}` | `{permissions:{}, scope:'turn'}` |

Real probe results (through the manager, untrusted/read-only scratch thread):
decline kept the approval pending until answered, then returned
`{ok:true, requestId:"17", decision:'decline'}`; the turn completed with
`commandExecution.status:'declined'` and a normal agent follow-up; accept
produced a first approval for the sandboxed attempt and a second sandbox-retry
approval, both answered, ending with `commandExecution.status:'completed',
exitCode:0, aggregatedOutput` non-empty (95 bytes).

## Active-thread conflicts / transport limitations

- **Shared daemon**: a second connection can `thread/resume {excludeTurns:true}`
  a turn that is active in another connection (e.g. TUI/IDE) and then receives
  all live notifications (`thread/started`, status changes, item events,
  `item/commandExecution/outputDelta`, `item/agentMessage/delta`,
  `turn/completed`), and `turn/steer` succeeds and appends to the active turn.
  This is the primary supported path for active user sessions.
- **Separate stdio app-server process**: another process that holds a thread
  loaded/active has the writer lock. From a second stdio process:
  - `thread/list`/`thread/read` show `status:{type:'notLoaded'}` for the thread.
  - `thread/resume` → `-32600 "thread <id> already has an active writer"`
    (this also persisted after the turn completed while the other process kept
    the thread loaded; `thread/unsubscribe` did not release it; only process
    exit did).
  - `turn/steer`/`turn/start`/`turn/interrupt` on an unloaded thread →
    `-32600 "thread not found: <id>"`; `thread/delete` can also fail with the
    active-writer error while another process holds it.
  - `thread/turns/list` still reads persisted history, but while another process
    is mid-turn it can report the incomplete turn as `status:'interrupted'`
    with only the items persisted so far and no live data.
  - The manager maps the active-writer message to error code `busy` (Host maps
    to HTTP 409) and thread-not-found to `not_found` (404).
- **Empty/new threads**: see unmaterialized behavior above; `thread/list` may
  lag for a brand-new thread on a second daemon connection; events/read are
  authoritative.
- Polling cadence: UI polling is the Host's concern; `waitForThread` waits on
  manager events and reconciles via `thread/turns/list` every ~2.5s while a
  turn is active / every ~0.7s when resolution is needed. `thread/queue/*`
  requires the experimental capability and is not used; `thread/queue/changed`
  is treated as a benign notification.

## Deviations / design notes vs CONTRACT.md

- **Transport is daemon-first** (per lead direction): WebSocket over
  `$CODEX_HOME/app-server-control/app-server-control.sock`, stdio fallback via
  `codex app-server --listen stdio://`. No `ws` dependency: `lib/ws-unix-client.js`
  is a minimal RFC 6455 client (masked text frames, ping/pong, close,
  continuation, handshake validation) over `node:net`/`node:crypto`.
- **`getStatus()` shape**: returns `{ready, codexPath, activeThreads, pendingApprovals}`
  where `activeThreads` is a `string[]` of thread ids and `pendingApprovals` is
  an `ApprovalView[]` (matches `tests/host-harness.mjs` fake manager and the
  Host route default). CONTRACT.md did not specify types; if counts were
  intended, this is the deviation to note.
- **`ApprovalView.requestId` is a string** (`String(rawId)`), because Host
  validation requires a string requestId; `resolveApproval` accepts that string
  and replies with the original raw numeric/string JSON-RPC id.
- **`resolveApproval`/`waitForThread` error shapes**: `sendMany` per-target
  `error` is `{code, message}`, `waitForThread.error` is `{code, message}|null`
  (matches Host code at `index.js` lines ~340, 960).
- **`readThread` returns an extra `truncated` boolean** (Host route already
  reads `detail?.truncated`); `resume` errors for unmaterialized threads are
  tolerated in `_startTurnOnThread`.
- **Unsupported server requests are rejected** (including
  `item/tool/requestUserInput` and `mcpServer/elicitation/request`) rather than
  recorded as `userInput`/`other` pending approvals, so no turn hangs waiting on
  a question the approval card cannot answer (README documents this behavior).
  `buildApprovalView`/`buildApprovalResponse` still know those kinds/methods as
  pure helpers for forward compatibility.
- **Normalized `ItemView` fields**: `fileChange.changes[].kind` is normalized to
  a string (raw is `{type:'add'}`); `mcpToolCall.arguments/result` and
  `dynamicToolCall.arguments` are bounded JSON **strings** (Host transcript
  renders them with `String(...)`); `dynamicToolCall.output` is derived from
  `contentItems`/`output`; unknown item types become
  `{id, type:'other', label: raw.type, summary}`; `reasoning` is
  `{summary:string, content:string}`; `collabAgentToolCall.agentsStates` is a
  bounded object.
- **`codexPath`** is used only by the stdio fallback; daemon transport ignores
  it. `transport: 'auto'|'daemon'|'stdio'`, `codexHome`, `daemonSocketPath`,
  `daemonConnectTimeoutMs` are optional constructor extensions beyond the
  contract signature (defaults preserve the contract behavior). `codexHome`
  resolves from `env.CODEX_HOME` / `process.env.CODEX_HOME` / `~/.codex`.
- **No delete/archive API** is exposed by the manager (non-goal); the probe and
  tests call `thread/delete` only for scratch-thread cleanup.
- `thread/resume` is used before `turn/start` only when the manager is not
  already subscribed/loaded (started threads are live; cold/old threads are
  resumed). Active threads are also resumed best-effort for read subscription.

## Verification commands and results

```bash
cd dsh-codex-sessions
node --check lib/codex-manager.js
node --check lib/ws-unix-client.js
node --check tests/codex-manager.test.mjs
node --check tests/fake-codex-server.mjs
node --test tests/codex-manager.test.mjs  # 17/17 tests pass (pure helpers + fake stdio server)
node notes/probe.mjs                    # 15/15 checks pass against the real daemon + stdio fallback
```

Last probe run (`node notes/probe.mjs`): transport=daemon; 15/15 PASS —
handshake/getStatus, listThreads + readThread on an old session, concurrent
turns with live command read (`cmdLive=true`), live agentMessage delta
(`live=true`), follow-up, auto steer (`mode=steer`, 2 userMessages in the turn),
interrupt (turn status `interrupted`, second interrupt `interrupted:false`),
sendMany broadcast (2 targets), real approval pending + decline/accept, wait
idle, scratch cleanup, dispose (`not_ready` after), stdio fallback
(`transport=stdio`, start/read/wait/delete/dispose), daemon-first selection.

Sample observed JSON shapes (real daemon):

```jsonc
// initialize result
{"userAgent":"codex-tui/0.180.0 ... (dsh-codex-sessions; 0.1.0)","codexHome":"/home/<user>/.codex","platformFamily":"unix","platformOs":"linux"}

// thread/list item (abridged)
{"id":"01a2c...","name":"...","preview":"...","cwd":"/path/to/workspace","model":"<model>","modelProvider":"<provider>","status":{"type":"notLoaded"},"createdAt":1798611308,"updatedAt":1798612077,"source":"vscode","parentThreadId":null,"gitInfo":{"sha":"...","branch":"main"},"path":"...jsonl","cliVersion":"0.180.0"}

// thread/turns/list itemsView=full turn (abridged)
{"id":"01a2c...","status":"completed","startedAt":1798612142,"completedAt":1798612149,"durationMs":7715,"itemsView":"full","items":[{"type":"userMessage","id":"...","content":[{"type":"text","text":"..."}]},{"type":"reasoning","id":"...","summary":[],"content":["..."]},{"type":"commandExecution","id":"call_00_...","command":"/bin/bash -lc \"...\"","cwd":"/tmp/...","status":"completed","aggregatedOutput":"probe-A-1\nprobe-A-2\nprobe-A-3\n","exitCode":0,"durationMs":3864},{"type":"agentMessage","id":"...","text":"```text\nprobe-A-1\n...\n```","phase":"final_answer"}]}

// item/commandExecution/requestApproval params (real)
{"kind":"command","threadId":"...","turnId":"...","itemId":"call_00_...","startedAtMs":1798612230244,"environmentId":"local","command":"/bin/bash -lc 'ls -la'","cwd":"/tmp/dsh-codex-sessions-probe/scratch-a","commandActions":[{"type":"listFiles","command":"ls -la","path":null}],"proposedExecpolicyAmendment":["ls","-la"],"availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["ls","-la"]}},"cancel"]}

// item/fileChange/requestApproval params (real)
{"threadId":"...","turnId":"...","itemId":"call_00_...","startedAtMs":1798612239947,"reason":null,"grantRoot":null}

// item/fileChange item (real)
{"type":"fileChange","id":"call_00_...","changes":[{"path":"/tmp/dsh-codex-sessions-probe/scratch-b/approval-test.txt","kind":{"type":"add"},"diff":"hello\n"}],"status":"completed"}
```

## Cleanup

- Scratch threads created by probes were all deleted via `thread/delete`, and
  `/tmp/dsh-codex-sessions-probe` was removed.
- Pre-existing user sessions were only listed/read; they were never created,
  prompted, resumed/steered, interrupted, or deleted by this probe work.

## Unresolved / not verified empirically

- `thread/items/list` cursor pagination across multiple pages was not exercised
  against a >100-item turn in the real daemon (the single-page shape was
  observed in an early read probe and the manager's cursor loop is covered by
  the fake server); the manager caps it at 5 pages × 100 items.
- `item/permissions/requestApproval`, `item/tool/requestUserInput`,
  `mcpServer/elicitation/request`, and the legacy `execCommandApproval`/
  `applyPatchApproval` requests were not triggered by real Codex turns here;
  their wire shapes and responses come from `codex app-server
  generate-json-schema` (v0.180.0) and unit tests. Legacy approval methods are
  emitted only for legacy client APIs, not `turn/start`.
- `thread/queue/*` requires the experimental API capability and was not
  enabled; only `thread/queue/changed` notifications were observed/ignored.
- The shared-daemon resume/steer behavior was verified on scratch threads only,
  not against the 4 live user TUI sessions (by design).
