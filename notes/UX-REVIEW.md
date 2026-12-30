# UX / integration review — dsh-codex-sessions

Reviewer: `ux-reviewer` (task-3). Read-only review: no plugin source edited, no
profile/session mutated, no browser/server started.

## Snapshot reviewed

Files changed during this review (ui-builder/protocol-prober were still
editing), so line references are for this snapshot:

- `client.js` sha256 `672322a8…` mtime 2026-12-30 14:47:15 (+0800), 4730 lines
- `index.js` sha256 `988842ae…` mtime 14:43:15
- `lib/codex-manager.js` sha256 `83ec5201…`
- `CONTRACT.md` mtime 14:48:28, `README.md` mtime 14:50:40
- `tests/client-static.mjs` 2002 lines, 25 tests

## What was verified

- `node --check` on `client.js`, `index.js`, `lib/codex-manager.js`,
  `lib/ws-unix-client.js` → all exit 0.
- `node tests/host-harness.mjs` → 35 checks passed.
- `node tests/client-static.mjs` → 25 tests passed.
- Read-only `cordis_inspect` against the running 0.4.0-rc.2 Web GUI:
  - `Slots.listSubTree('sidebar.panellist')`: occupant `codex-sessions`,
    order 30, active; order is after plugins(0), schedules(10),
    opentandem-phone(20).
  - `Slots.listSubTree('main')`: keyed occupant `codex-sessions`, active.
  - `Theme.listTokens`: exactly the 13 `--dsw-alias-*` tokens used by
    `client.js` are live; `--dsw-specific-sidebar-fill` is also live (unused).
  - `Tool.listTools`: all six `codex_session_*` tools present with the same
    descriptions/schemas as `index.js`.
  - `Config.listConfigs(name="dsh-codex-sessions")`: one entry, `status:
    "absent"` (no Host `Config` schema).
- Source/wire review of client ↔ Host routes ↔ manager shapes, DSH locale/slot/
  layout conventions, and `tests/client-static.mjs` coverage.

## Not verified

- No rendered page, CSS/layout, light/dark contrast, 390 px behaviour, actual
  keyboard/focus/IME, screen-reader output, real click/scroll behaviour, or
  real module-loader HMR. The page is auth-gated and no browser control is
  available.
- `tests/client-static.mjs` uses a custom mini React/DOM shim
  (`tests/client-static.mjs:66-273`, `:760-860`) and a fake fetch; its
  "runtime:" cases are unit-level state-logic tests, **not** browser
  verification. Per `dsh-doc` `verification.md`, visual verification remains
  unavailable.
- No live Codex prompt/send/start/interrupt/approval was exercised. Real
  daemon/stdio Codex integration is covered only by task-1's protocol work
  (`notes/PROTOCOL.md`, `tests/codex-manager.test.mjs`), not by this review.

## Blockers

None found in the reviewed scope. Installation is live and both slot
occupants and all six tools register in the running Host; the Host route
registration is in the same effect path that runs before tool registration, so
a route registration failure would have prevented the live tools.

## Should-fix

### S1. Live streaming text/output is head-clipped in the UI, freezing newest content
- Host keeps the **tail** of live streams up to 32 000 chars:
  `lib/codex-manager.js:65` (`LIVE_ACCUM_CAP`), `:113-116`
  (`appendBoundedTail`), live accumulation at `:2021-2023`, `:2050-2059`,
  `:2505-2528` (`_liveTurnToView`), `:2632-2643`.
- Client clips from the **start** at 12 000 chars and appends "content too
  long": `client.js:35` (`MAX_TEXT`), `:595-608` (`clipText`/`clipForDisplay`),
  used at `:2987` (command output) and `:3140` (agent message).
- Effect: once a streaming agent message or command output exceeds 12k, the
  UI shows the first 12k of the retained tail and stops showing new progress
  until the item completes; the truncation note is also directionally wrong
  for live output.
- Fix: tail-clip live items (`item.live === true`) keeping the last
  `MAX_TEXT` chars with a leading notice, or cap Host live accumulation to
  `MAX_TEXT` (≤12k) so the client never head-clips; make the "older/newer
  truncated" wording direction-aware.

### S2. Draft text can be lost while a send is in flight; busy state is global
- Composer textarea stays editable while `busy` (`client.js:3209-3246`;
  textarea at `:3221-3233` only disables the button `:3238-3243`).
- On success, the whole draft is deleted: `client.js:4288-4300`
  (`delete next[targetId]`). Dispatch clears the whole draft on `allOk` at
  `:4463`. Text typed after pressing Send (or while the request is in flight)
  is silently discarded.
- Tests only cover retention on failure and clearing on success without edits
  (`tests/client-static.mjs:1230-1296`, `:1473-1530`).
- Also `sending`/`interrupting` are single component-level booleans
  (`client.js:3780-3784` area) used for whichever session is focused; switching
  sessions mid-send shows the other session's composer as "Sending…" and
  disables its Send/Interrupt controls.
- Fix: capture the sent text and only clear the draft when the current draft
  still equals it (or `readOnly`/disable the textarea while sending); key
  `sending`/`interrupting` by thread id so other sessions are unaffected.

### S3. Focused-thread status merge keeps stale "running / awaiting approval" state
- `mergeSession(base=list, fresh=thread)` at `client.js:849-864`:
  `merged.running = fresh.running || base.running` (`:859`),
  `merged.activeTurnId = fresh.activeTurnId || base.activeTurnId` (`:860`),
  and `activeFlags` is only overwritten when the fresh array is non-empty
  (`:857`).
- Used for `focusedSummary` (`client.js:4070-4077`), which drives the
  ThreadPane pill, running hint, and Interrupt button (`:3332`, `:3341`,
  `:3371-3380`).
- Effect: up to one list poll (2.5 s) after a turn completes, the focused pane
  can still show Running / Awaiting approval (even with no approval card) and
  an Interrupt button; clicking it yields "no active turn".
- Fix: treat the thread summary as authoritative when present: copy
  `running`, `activeTurnId`, and `activeFlags` (including empty arrays) from
  `fresh`, or stamp which snapshot is newer and merge accordingly.

### S4. Dispatch results survive selection changes
- `dispatchResults`/`dispatchError` are only cleared on a new send
  (`client.js:4416`) or text edit (`:4388-4390`); selection handlers
  (`handleToggleSelect` `:4139-4147`, `handleSelectAll` `:4149-4163`,
  `handleClearSelection` `:4165`) do not reset them.
- `DispatchPane` renders any result for a currently selected session and
  computes its summary from them (`client.js:3674-3707`).
- Effect: deselect all and reselect the same two sessions (or clear selection
  and return) and the old per-session results and "Sent to all 2 sessions"
  summary reappear as if the current selection had just been dispatched.
- Fix: clear results/error when the selected-id set changes, or tag results
  with a selection signature and only render results for that signature.

### S5. Pending approvals are invisible outside the Codex sessions page
- Only `sidebar.panellist` icon and `main` are registered (`client.js:4714-4724`).
  Approval list and polling live inside `CodexSessionsPage`
  (`client.js:3752+`), which the layout renders only while its `main` key is
  selected. No `sidebar.panellist.trailing` badge or other global indicator is
  registered.
- Effect: a background Codex turn that blocks on an approval can sit waiting
  while the user is on Conversation/Plugins with no visible cue; the user must
  remember to open Codex sessions to discover it. (Inside the page the tray,
  per-row approvals pill and ThreadPane pill are clear and user-only is
  labelled.)
- Fix: register `sidebar.panellist.trailing` for `codex-sessions` with the
  pending-approval count, backed by a small shared poll/store owned by `apply`
  (or a Host push/event), so the badge is live while the panel is unmounted.

### S6. Main-panel top clearance is missing for macOS/Windows desktop
- `.dcs-header` uses fixed top padding `20px` (`client.js:1727-1733`; mobile
  override `:2567`). No `--dsh-frame-top-clearance` usage anywhere in
  `client.js`.
- DSH management pages seed their heading outside the titlebar:
  `dsh-client-ui-schedule` `TaskManagerPage.module.css` and
  `dsh-client-ui-plugin-manager` use
  `[data-platform=darwin] … { padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px)) }`;
  `AppFrame.module.css` publishes `--dsh-frame-top-clearance` (48px on darwin,
  caption height on Windows) and applies drawer-mode top padding for global
  panels.
- Effect (source-level; not visually observed): on desktop builds the page
  title/readiness/actions can start under the traffic lights/leading seat or
  under the caption bar. Plain Web docs have no clearance, so browser Web is
  unaffected.
- Fix: add a desktop-scoped top padding using
  `var(--dsh-frame-top-clearance, 0px)` (and align heading top inset with the
  28px host management-page convention).

### S7. No Host `Config` schema; `maxSessions` range disagrees across code and docs
- `cordis.patch.yml:3-4` claims "Config keys are validated by the Host
  plugin's Config schema", but `index.js` exports no `Config` (only `apply`,
  `name`, `inject`; `:22-23`, `:1224`). Live `Config.listConfigs` reports
  `status: "absent"`.
- `resolveConfig` (`index.js:206-225`) manually validates and **throws** on an
  unknown key (`:209-211`), which happens during plugin activation; Plugin
  Manager has no schema to render/edit these fields.
- `maxSessions` clamps `1..500` (`index.js:216`), README documents `1–100`
  (`README.md:55`), and the manager itself caps list pages at 100
  (`lib/codex-manager.js:66`, `:1192`). With `maxSessions: 200`, the state route
  asks for 200 (`index.js:591`), manager returns at most 100, and the client's
  `STATE_LIMIT = 1000` comment (`client.js:29-33`) plus `warnings: []` silently
  hide the cap. `codex_session_list` also advertises `limit` max 200
  (`index.js:766-769`).
- Fix: export a StandardSchemaV1 `Config` (e.g. like
  `dsh-plugins/escalate/host.js:265-273`) so Plugin Manager can show/validate
  the five keys, and align the `maxSessions` range (use 1–100 everywhere or
  raise the manager/page cap and surface truncation).

### S8. `warnings` is always empty; daemon→stdio fallback is invisible
- `/state` hardcodes `warnings: []` (`index.js:601`), while the manager emits
  `transportWarning` when the Codex daemon socket exists but fails and it falls
  back to a private stdio app-server (`lib/codex-manager.js:1089-1092`).
  `apply` (`index.js:1224-1261`) never subscribes to that event.
- The client already renders up to 4 warnings as notices
  (`client.js:4521-4533`).
- Effect: users cannot tell whether sessions are on the shared daemon or a
  private app-server, even though the fallback is exactly the case where
  active TUI sessions may return `busy` (README known limitation).
- Fix: in `apply`, subscribe to `transportWarning`/`transportError` and expose
  a bounded latest-warning list in `/state` (and optionally `transport` in
  `status`); clear/hide on reconnect.

### S9. POST `Origin` absent is allowed; CONTRACT says it should be rejected
- `assertSameOrigin` returns immediately when `Origin` is missing
  (`index.js:543-546`); origin is otherwise matched against `Host`
  (`:547-556`).
- `CONTRACT.md:172-173` says POST "rejects cross-site `Origin` values that do
  not match the request `Host` (or are absent)".
- Browser UI always sends `Origin` on same-origin POST, so enforcing this
  breaks nothing in the UI; `tests/host-harness.mjs` normal POSTs omit Origin,
  and `tests/live-smoke.mjs` sends Origin, so tests would need Origin headers
  added for same-origin calls.
- Risk is low today because of the JSON content-type requirement and lack of
  CORS, but it is a contract deviation and a CSRF hardening gap. Fix: require a
  matching `Origin` on mutations (or explicitly document the deviation and
  rely on the JSON/`Sec-Fetch-Site` checks).

### S10. Focus is lost on pane/view transitions and approval removal
- Single-pane mode hides the list via `display: none` (`client.js:2566-2567`);
  `handleFocusSession`/`handleOpenDispatch`/`handleOpenNew` (`:4125-4137`,
  `:4167-4184`) switch panes without moving focus, so the focused row/button
  can become hidden and focus falls to `body`.
- Closing the new-session inline panel (`handleCloseNew :4186-4192`, X button
  `:3549-3556`) and resolving an approval (card unmounts at `:4357-4370`
  refresh) also remove the focused element with no focus restore.
- Fix: move focus to the back button / pane heading on narrow pane switches;
  restore focus to the triggering control on close; after approval removal move
  focus to the next approval card or the approvals/list heading.

## Nice-to-have

- **N1 — Batch limit not reflected in UI**: client can select/send >32
  sessions, Host rejects the whole batch at 32 (`index.js:28`, `:639`;
  manager `MAX_TOOL_TARGETS=20` for tools `index.js:29`). The error detail is
  shown at least. Disable/segment above 32 or state the limit.
- **N2 — Approval 404 mapping**: resolving a stale/already-resolved approval
  returns `not_found` (`lib/codex-manager.js:1490-1492`), which
  `describeError` maps to "session does not exist" (`client.js:1148`), so the
  card shows "Approval failed · session does not exist". Use a dedicated
  approval code/message and optimistically drop the card on 404.
- **N3 — Accessibility polish**: approval tray is not a live region and cards
  are unnamed `<article>`s (`client.js:2673`, `:2750-2777`); transcript is
  `role="log"` with 1.2 s polling (`:3447`) and may re-announce streaming —
  test with a screen reader and consider `aria-relevant`/`aria-live` policy.
  Copy-id feedback changes visible text only while `aria-label` stays "Copy
  session ID" (`:4246-4270`, `:3384-3388`); announce "Copied" politely.
  Select-all has no `indeterminate` state (`:2886-2898`).
- **N4 — Minor state/feedback**: initial state failure with no focused session
  shows "Cannot load transcript" (list load failed) and header "Connection
  failed" rather than mapping `not_ready` (`client.js:3304-3311`, `:4489-4506`);
  new-session X button is not disabled while `busy` (`:3549-3556`) and an
  in-flight start can later yank the view; closing New session loses an
  unsaved draft on reopen; "New session" header label could read "New Codex
  session" to distinguish DSH's sidebar New Session.
- **N5 — Docs drift**: `CONTRACT.md:27-31` still specifies one stdio child per
  Host, while implementation and README (`README.md:62`) are daemon-first;
  CONTRACT error-code list (`CONTRACT.md:190-192`) omits `forbidden` (used at
  `index.js:58`, `:560-562`, handled at `client.js:1146`); README
  `maxSessions` range (see S7). Update CONTRACT to record the daemon-first
  transport and the actual mutation limits.
- **N6 — Query/body limits**: `MAX_BODY_BYTES` is 2 MB (`index.js:26`) while a
  32-target batch may carry 32 × 100k chars (`MAX_TEXT_CHARS` `:27`, `:246`),
  yielding a 413 with no per-target detail; cap per-target text for batches or
  raise the body limit.
- **N7 — Performance**: every 1.2 s thread poll replaces the memo tree and
  re-renders all transcript items with no `React.memo`/identity preservation;
  on 100-item transcripts this is needless work. Keep the previous normalized
  structure when unchanged or memoize rows.
- **N8 — Test-harness framing**: keep `tests/client-static.mjs` as unit tests,
  but label its "runtime:" results clearly as mocked-shim tests; do not count
  them as page/visual verification (see "Not verified").

## Lead resolution (after review)

Applied after the snapshot above; all test suites were re-run afterwards.

- Fixed S1: live streaming text/output keeps the newest tail and shows a
  localized "newest part only" note.
- Fixed S2: in-flight draft loss for single send and broadcast; send/interrupt
  busy state is tracked per thread, so switching sessions no longer shows the
  wrong composer as busy.
- Fixed S3: focused thread summary is authoritative for `running`,
  `activeTurnId`, and `activeFlags`, including clearing a stale approval flag.
- Fixed S4: dispatch results/error clear when the selected set changes; an
  in-flight broadcast result is ignored if the selection changed before it
  returned.
- Fixed S6: macOS desktop frame top clearance for the page header.
- Fixed S7: `maxSessions` range aligned to 1–100; `/state` default is 100 and
  warns when older sessions are not listed; a StandardSchemaV1 `Config` export
  adds load-time validation (the inspect API reports it as `unsupported`
  because StandardSchemaV1 is not projectable to JSON Schema).
- Fixed S8: daemon→stdio transport warnings are collected and returned in
  `/state` warnings; status includes `transport`.
- Fixed S9: contract documents daemon-first transport, absent-Origin behavior,
  and the `forbidden`/`unauthorized` error codes.
- Fixed N2/N4/N6: approval 404 removes a stale card; new-session close is
  disabled while starting; body limit raised to 8 MB for large batches.
- Fixed N5/N8: README/CONTRACT docs updated; README labels client-static tests
  as mocked state/interaction tests and notes the browser-verification gap.

Remaining known limitations (not fixed in v1): global approval badge outside
the page (`S5`), focus restoration across pane/panel switches (`S10`), and the
minor a11y/perf nice-to-haves (`N1`, `N3`, `N7`). The page still has not been
visually verified in a browser from this environment.
