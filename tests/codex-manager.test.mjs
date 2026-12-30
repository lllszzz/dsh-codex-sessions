#!/usr/bin/env node
// Unit + fake-server tests for lib/codex-manager.js.
//
// These tests never contact the real Codex daemon or user sessions: they spawn
// tests/fake-codex-server.mjs through the manager's stdio fallback transport
// (a temporary shell wrapper is the `codexPath`).
//
// Run: node dsh-plugins/codex-sessions/tests/codex-manager.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CodexSessionManager,
  MAX_ITEMS,
  appendBoundedTail,
  approvalKindForMethod,
  boundJsonValue,
  buildApprovalResponse,
  buildApprovalView,
  clampText,
  makeRpcError,
  mergeItemViews,
  normalizeItem,
  normalizeThread,
  normalizeThreadStatus,
  normalizeTurn,
  normalizeTurnStatus,
  trimTurnsToItemBudget,
  validateApprovalParams,
} from '../lib/codex-manager.js'

const FAKE_SERVER = fileURLToPath(new URL('./fake-codex-server.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function startFakeManager(extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-manager-test-'))
  const wrapper = path.join(tmpDir, 'fake-codex.sh')
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SERVER}" "$@"\n`)
  fs.chmodSync(wrapper, 0o755)
  const logPath = path.join(tmpDir, 'server-log.jsonl')
  const manager = new CodexSessionManager({
    codexPath: wrapper,
    transport: 'stdio',
    codexHome: path.join(tmpDir, 'codex-home'),
    requestTimeoutMs: 5000,
    env: { ...process.env, FAKE_CODEX_LOG: logPath },
    ...extra,
  })
  await manager.start()
  return {
    manager,
    tmpDir,
    logPath,
    readLog() {
      if (!fs.existsSync(logPath)) return []
      return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(Boolean)
    },
    async cleanup() {
      try { await manager.dispose() } catch { /* ignore */ }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

/* --------------------------------------------------------------------------
 * Pure helpers
 * ------------------------------------------------------------------------ */

test('clampText / appendBoundedTail keep payloads bounded', () => {
  assert.equal(clampText('short', 10), 'short')
  const long = clampText('x'.repeat(100), 30)
  assert.ok(long.length <= 30)
  assert.ok(long.includes('truncated'))
  const streamed = appendBoundedTail('a'.repeat(20), 'b'.repeat(20), 10)
  assert.ok(streamed.length < 40)
  assert.ok(streamed.endsWith('b'.repeat(10)))
})

test('boundJsonValue bounds strings, arrays, depth and size', () => {
  const out = boundJsonValue({ text: 'y'.repeat(1000), list: [1, 2, 3, 4, 5], nested: { deep: { deeper: { deepest: 'z' } } } }, { maxString: 10, maxArray: 2, maxDepth: 2, maxKeys: 5 })
  assert.equal(out.text.length, 10)
  assert.equal(out.list.length, 3) // 2 values + "…(N more)"
  assert.equal(typeof out.nested.deep, 'string')
  const huge = boundJsonValue({ blob: 'q'.repeat(5000) }, { maxBytes: 100 })
  assert.equal(huge.truncated, true)
  assert.ok(typeof huge.preview === 'string')
})

test('normalizeThreadStatus / state mapping', () => {
  assert.deepEqual(normalizeThreadStatus({ type: 'active', activeFlags: ['waitingOnApproval', 'x', 3] }), { type: 'active', activeFlags: ['waitingOnApproval', 'x'] })
  assert.deepEqual(normalizeThreadStatus({ type: 'active' }), { type: 'active', activeFlags: [] })
  assert.deepEqual(normalizeThreadStatus({ type: 'idle' }), { type: 'idle' })
  assert.deepEqual(normalizeThreadStatus({ type: 'notLoaded' }), { type: 'notLoaded' })
  assert.deepEqual(normalizeThreadStatus({ type: 'systemError' }), { type: 'systemError' })
  assert.deepEqual(normalizeThreadStatus(undefined), { type: 'notLoaded' })
})

test('normalizeThread -> SessionSummary shape', () => {
  const summary = normalizeThread({
    id: 't1',
    name: 'Title',
    preview: 'p'.repeat(900),
    cwd: '/work',
    model: 'm',
    modelProvider: 'provider',
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    createdAt: 10,
    updatedAt: 20,
    source: { custom: 'vscode' },
    parentThreadId: 'parent',
    gitInfo: { branch: 'main', sha: 'deadbeef' },
  }, { activeTurnId: 'turn-1' })
  assert.deepEqual(summary, {
    id: 't1',
    name: 'Title',
    preview: summary.preview,
    cwd: '/work',
    model: 'm',
    modelProvider: 'provider',
    state: 'running',
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    loaded: true,
    running: true,
    activeTurnId: 'turn-1',
    createdAt: 10,
    updatedAt: 20,
    source: 'vscode',
    parentThreadId: 'parent',
    gitBranch: 'main',
    gitSha: 'deadbeef',
  })
  assert.ok(summary.preview.length <= 500)
  const idle = normalizeThread({ id: 't2', status: { type: 'notLoaded' }, turns: [] })
  assert.equal(idle.state, 'not_loaded')
  assert.equal(idle.loaded, false)
  assert.equal(idle.activeTurnId, null)
})

test('normalizeItem covers every contract ItemView type', () => {
  const user = normalizeItem({ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'hello' }, { type: 'localImage', path: '/x.png' }] })
  assert.equal(user.text, 'hello\n[image: /x.png]')

  const agentLive = normalizeItem({ type: 'agentMessage', id: 'a', text: 'part', phase: 'commentary' }, { live: true })
  assert.equal(agentLive.text, 'part')
  assert.equal(agentLive.phase, 'commentary')
  assert.equal(agentLive.live, true)
  assert.equal('live' in normalizeItem({ type: 'agentMessage', id: 'a2', text: 'done' }), false)

  const reasoning = normalizeItem({ type: 'reasoning', id: 'r', summary: ['s1', 's2'], content: ['c1'] })
  assert.equal(reasoning.summary, 's1\ns2')
  assert.equal(reasoning.content, 'c1')

  const cmd = normalizeItem({ type: 'commandExecution', id: 'c', command: 'echo x', cwd: '/tmp', status: 'completed', aggregatedOutput: 'x\n', exitCode: 0 })
  assert.deepEqual({ command: cmd.command, cwd: cmd.cwd, status: cmd.status, exitCode: cmd.exitCode, output: cmd.output }, { command: 'echo x', cwd: '/tmp', status: 'completed', exitCode: 0, output: 'x\n' })
  assert.equal(normalizeItem({ type: 'commandExecution', id: 'c2', command: 'sleep 1', status: 'inProgress' }, { live: true }).live, true)

  const fileChange = normalizeItem({ type: 'fileChange', id: 'f', status: 'completed', changes: [{ path: '/a', kind: { type: 'add' }, diff: '+x' }] })
  assert.deepEqual(fileChange.changes, [{ path: '/a', kind: 'add' }])

  const mcp = normalizeItem({ type: 'mcpToolCall', id: 'm', server: 'srv', tool: 'tool', status: 'completed', arguments: { a: 1 }, result: { content: ['ok'] } })
  assert.equal(mcp.arguments, '{"a":1}')
  assert.ok(mcp.result.includes('ok'))

  const dynamic = normalizeItem({ type: 'dynamicToolCall', id: 'd', tool: 'dyn', status: 'completed', arguments: { q: 2 }, contentItems: [{ type: 'text', text: 'out' }] })
  assert.equal(dynamic.tool, 'dyn')
  assert.equal(dynamic.arguments, '{"q":2}')
  assert.equal(dynamic.output, 'out')

  assert.equal(normalizeItem({ type: 'webSearch', id: 'w', query: 'codex' }).query, 'codex')
  assert.equal(normalizeItem({ type: 'plan', id: 'p', text: 'plan text' }).text, 'plan text')
  const collab = normalizeItem({ type: 'collabAgentToolCall', id: 'ca', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['t2'], agentsStates: { t2: { status: 'running' } } })
  assert.deepEqual(collab.receiverThreadIds, ['t2'])
  assert.deepEqual(collab.agentsStates, { t2: { status: 'running' } })

  const other = normalizeItem({ type: 'contextCompaction', id: 'o' })
  assert.deepEqual(other, { id: 'o', type: 'other', label: 'contextCompaction', summary: 'Context compacted' })
  const unknown = normalizeItem({ type: 'mystery', id: 'x', text: 'hello' })
  assert.equal(unknown.type, 'other')
  assert.equal(unknown.label, 'mystery')
  assert.equal(unknown.summary, 'hello')
})

test('normalizeTurn / normalizeTurnStatus / turnError', () => {
  assert.equal(normalizeTurnStatus('inProgress'), 'inProgress')
  assert.equal(normalizeTurnStatus('interrupted'), 'interrupted')
  assert.equal(normalizeTurnStatus('failed'), 'failed')
  assert.equal(normalizeTurnStatus('weird', { completedAt: 5 }), 'completed')
  assert.equal(normalizeTurnStatus('weird'), 'inProgress')
  const turn = normalizeTurn({ id: 't', status: 'failed', startedAt: 1, completedAt: 2, error: { message: 'boom' }, items: [{ type: 'agentMessage', id: 'a', text: 'x' }] })
  assert.deepEqual({ id: turn.id, status: turn.status, startedAt: turn.startedAt, completedAt: turn.completedAt, error: turn.error, itemTypes: turn.items.map((i) => i.type) }, { id: 't', status: 'failed', startedAt: 1, completedAt: 2, error: { message: 'boom' }, itemTypes: ['agentMessage'] })
  assert.equal(normalizeTurn(null).status, 'failed')
})

test('mergeItemViews prefers live stream text/output, persisted terminal wins', () => {
  const liveAgent = { id: 'a', type: 'agentMessage', text: 'Hel', live: true }
  const persistedPending = { id: 'a', type: 'agentMessage', text: '' }
  assert.equal(mergeItemViews(liveAgent, persistedPending).text, 'Hel')
  assert.equal(mergeItemViews(liveAgent, persistedPending).live, true)

  const persistedDone = { id: 'a', type: 'agentMessage', text: 'Hello world' }
  const mergedDone = mergeItemViews({ id: 'a', type: 'agentMessage', text: 'Hello', live: true }, persistedDone)
  assert.equal(mergedDone.text, 'Hello world')
  assert.equal('live' in mergedDone, false)

  const liveCmd = { id: 'c', type: 'commandExecution', command: 'sleep 1', cwd: '/tmp', status: 'inProgress', output: 'line1\n', live: true }
  assert.equal(mergeItemViews(liveCmd, { id: 'c', type: 'commandExecution', command: 'sleep 1', cwd: '/tmp', status: 'inProgress' }).output, 'line1\n')
  const terminalCmd = { id: 'c', type: 'commandExecution', command: 'sleep 1', cwd: '/tmp', status: 'completed', exitCode: 0, output: 'line1\nline2\n' }
  const mergedCmd = mergeItemViews(liveCmd, terminalCmd)
  assert.equal(mergedCmd.status, 'completed')
  assert.equal(mergedCmd.exitCode, 0)
  assert.equal('live' in mergedCmd, false)
})

test('trimTurnsToItemBudget keeps only the latest items', () => {
  const turns = [
    { id: 't1', items: Array.from({ length: 60 }, (_, i) => ({ id: `a${i}` })) },
    { id: 't2', items: Array.from({ length: 60 }, (_, i) => ({ id: `b${i}` })) },
  ]
  const { turns: out, trimmed } = trimTurnsToItemBudget(turns, MAX_ITEMS)
  assert.equal(trimmed, true)
  // Latest 100 items globally: last 40 of t1 plus all 60 of t2.
  assert.equal(out[0].items.length, 40)
  assert.equal(out[0].items[0].id, 'a20')
  assert.equal(out[1].items.length, 60)
  assert.equal(out[1].items[0].id, 'b0')
  assert.equal(out[1].items.at(-1).id, 'b59')
  const small = trimTurnsToItemBudget([{ id: 't', items: [{ id: '1' }] }], MAX_ITEMS)
  assert.equal(small.trimmed, false)
  assert.equal(small.turns[0].items.length, 1)
})

test('trimTurnsToItemBudget never drops user/agent messages and reports omitted process items', () => {
  const items = []
  for (let i = 0; i < 30; i += 1) {
    items.push({ id: `u${i}`, type: 'userMessage', text: `ask ${i}` })
    items.push({ id: `a${i}`, type: 'agentMessage', text: `answer ${i}` })
    items.push({ id: `c${i}`, type: 'commandExecution', command: `cmd ${i}`, status: 'completed' })
  }
  const { turns: out, trimmed } = trimTurnsToItemBudget([
    { id: 't1', items },
    { id: 't2', items: [{ id: 'u-last', type: 'userMessage', text: 'last' }, { id: 'a-last', type: 'agentMessage', text: 'done' }] },
  ], 30)
  assert.equal(trimmed, true)
  const t1 = out[0]
  assert.equal(t1.totalItems, 90)
  assert.equal(t1.items.filter((item) => item.type === 'userMessage').length, 30, 'all user messages kept')
  assert.equal(t1.items.filter((item) => item.type === 'agentMessage').length, 30, 'all agent messages kept')
  assert.ok(t1.items.every((item) => item.type !== 'commandExecution'), 'process items omitted when protected items exceed budget')
  assert.equal(t1.omittedItems, 30)
  assert.equal(t1.items[0].id, 'u0', 'original order preserved')
  assert.equal(t1.items.at(-1).id, 'a29')
  const t2 = out[1]
  assert.equal(t2.items.length, 2)
  assert.equal(t2.omittedItems, 0)
  assert.equal(trimTurnsToItemBudget([{ id: 't', items: [] }], 10).trimmed, false)
})

test('approval view + response shapes (command, fileChange, legacy, permissions)', () => {
  assert.equal(approvalKindForMethod('item/commandExecution/requestApproval'), 'command')
  assert.equal(approvalKindForMethod('item/fileChange/requestApproval'), 'fileChange')
  assert.equal(approvalKindForMethod('execCommandApproval'), 'command')
  assert.equal(approvalKindForMethod('applyPatchApproval'), 'fileChange')
  assert.equal(approvalKindForMethod('item/permissions/requestApproval'), 'permissions')
  assert.equal(approvalKindForMethod('nope'), null)

  const cmdParams = {
    kind: 'command',
    threadId: 't1',
    turnId: 'turn1',
    itemId: 'item1',
    startedAtMs: 1,
    command: "/bin/bash -lc 'ls -la'",
    cwd: '/tmp',
    availableDecisions: ['accept', 'decline', 'cancel'],
  }
  const view = buildApprovalView('item/commandExecution/requestApproval', 7, cmdParams)
  assert.equal(view.requestId, '7') // Host requires a string requestId
  assert.equal(view.threadId, 't1')
  assert.equal(view.turnId, 'turn1')
  assert.equal(view.kind, 'command')
  assert.equal(view.method, 'item/commandExecution/requestApproval')
  assert.equal(view.title, 'Approve command')
  assert.ok(view.detail.includes('ls -la'))
  assert.equal(view.params.command, "/bin/bash -lc 'ls -la'")

  const fileView = buildApprovalView('item/fileChange/requestApproval', 'req-9', { threadId: 't2', turnId: 'turn2', itemId: 'i2', reason: 'patch' }, { changes: [{ path: '/a', kind: 'add' }] })
  assert.equal(fileView.requestId, 'req-9')
  assert.equal(fileView.kind, 'fileChange')
  assert.ok(fileView.detail.includes('add /a'))
  assert.deepEqual(fileView.params.changes, [{ path: '/a', kind: 'add' }])

  const legacyExec = buildApprovalView('execCommandApproval', 11, { conversationId: 't3', callId: 'c3', command: ['ls', '-la'], cwd: '/tmp', reason: null })
  assert.equal(legacyExec.threadId, 't3')
  assert.equal(legacyExec.kind, 'command')
  assert.ok(legacyExec.turnId === '')
  const legacyPatch = buildApprovalView('applyPatchApproval', 12, { conversationId: 't4', callId: 'c4', fileChanges: { '/x': { add: { content: 'x' } } } })
  assert.equal(legacyPatch.kind, 'fileChange')

  // Decision response shapes.
  assert.deepEqual(buildApprovalResponse('item/commandExecution/requestApproval', cmdParams, 'accept'), { result: { decision: 'accept' } })
  assert.deepEqual(buildApprovalResponse('item/commandExecution/requestApproval', cmdParams, 'acceptForSession'), { result: { decision: 'acceptForSession' } })
  assert.deepEqual(buildApprovalResponse('item/commandExecution/requestApproval', cmdParams, 'decline'), { result: { decision: 'decline' } })
  assert.deepEqual(buildApprovalResponse('item/commandExecution/requestApproval', cmdParams, 'cancel'), { result: { decision: 'cancel' } })
  assert.deepEqual(buildApprovalResponse('item/fileChange/requestApproval', {}, 'decline'), { result: { decision: 'decline' } })
  assert.deepEqual(buildApprovalResponse('execCommandApproval', {}, 'accept'), { result: { decision: 'approved' } })
  assert.deepEqual(buildApprovalResponse('execCommandApproval', {}, 'acceptForSession'), { result: { decision: 'approved_for_session' } })
  assert.deepEqual(buildApprovalResponse('execCommandApproval', {}, 'cancel'), { result: { decision: 'abort' } })
  assert.deepEqual(buildApprovalResponse('execCommandApproval', {}, 'decline'), { result: { decision: { denied: { rejection: 'Declined by user' } } } })
  assert.deepEqual(buildApprovalResponse('applyPatchApproval', {}, 'accept'), { result: { decision: 'approved' } })
  const permAccept = buildApprovalResponse('item/permissions/requestApproval', { permissions: { network: { enabled: true } } }, 'acceptForSession')
  assert.deepEqual(permAccept, { result: { permissions: { network: { enabled: true } }, scope: 'session' } })
  const permDecline = buildApprovalResponse('item/permissions/requestApproval', { permissions: { network: { enabled: true } } }, 'decline')
  assert.deepEqual(permDecline, { result: { permissions: {}, scope: 'turn' } })
})

test('malformed/unsupported server requests are identifiable for rejection', () => {
  assert.equal(approvalKindForMethod('item/tool/requestUserInput'), 'userInput')
  assert.equal(validateApprovalParams('item/commandExecution/requestApproval', { threadId: 't', turnId: 'u', command: 'echo' }), null)
  assert.ok(validateApprovalParams('item/commandExecution/requestApproval', {}).includes('threadId'))
  assert.ok(validateApprovalParams('item/commandExecution/requestApproval', null).includes('Invalid params'))
  assert.ok(validateApprovalParams('execCommandApproval', { command: ['ls'] }).includes('conversationId'))
  assert.ok(validateApprovalParams('item/fileChange/requestApproval', { turnId: 'x' }).includes('threadId'))
  assert.equal(approvalKindForMethod('item/tool/call'), null)
})

test('makeRpcError maps busy / not_found / no-active-turn', () => {
  assert.equal(makeRpcError('thread/resume', { code: -32600, message: 'thread t1 already has an active writer' }).code, 'busy')
  assert.equal(makeRpcError('thread/read', { code: -32600, message: 'thread not found: t9' }).code, 'not_found')
  const noActive = makeRpcError('turn/interrupt', { code: -32600, message: 'no active turn to interrupt' })
  assert.equal(noActive.code, 'bad_request')
  assert.equal(noActive.kind, 'no_active_turn')
  assert.equal(makeRpcError('turn/steer', { code: -32600, message: 'expected active turn id `a` but found `b`' }).kind, 'turn_mismatch')
  const generic = makeRpcError('turn/start', { code: -32000, message: 'boom' })
  assert.equal(generic.code, 'codex_error')
  assert.equal(generic.rpcCode, -32000)
})

/* --------------------------------------------------------------------------
 * Fake stdio app-server integration
 * ------------------------------------------------------------------------ */

test('fake server: handshake, listThreads, readThread old session + items/list fallback', async () => {
  const ctx = await startFakeManager()
  try {
    const { manager } = ctx
    assert.equal(manager.transport, 'stdio')
    assert.equal(manager.getStatus().ready, true)
    const listed = await manager.listThreads({ limit: 4, archived: false })
    assert.equal(listed.threads.length, 4)
    assert.equal(listed.nextCursor, 'cursor-2')
    const active = listed.threads.find((t) => t.id === 't-active')
    assert.equal(active.state, 'running')
    assert.equal(active.running, true)
    assert.equal(active.loaded, true)
    assert.equal(active.activeTurnId, null)
    assert.equal(listed.threads.find((t) => t.id === 't-old').state, 'not_loaded')

    const old = await manager.readThread('t-old', { turns: 5 })
    assert.equal(old.thread.id, 't-old')
    assert.equal(old.turns.length, 1)
    assert.deepEqual(old.turns[0].items.map((i) => i.type), ['userMessage', 'reasoning', 'commandExecution', 'agentMessage'])
    assert.equal(old.turns[0].items[2].output, 'hi\n')
    assert.equal(old.turns[0].items[3].text, 'old answer')
    assert.equal(old.truncated, false)

    // turns/list returns itemsView=summary + no items -> thread/items/list fallback.
    const fallback = await manager.readThread('t-summary', { turns: 5 })
    assert.equal(fallback.turns.length, 1)
    assert.equal(fallback.turns[0].items.length, 1)
    assert.equal(fallback.turns[0].items[0].type, 'agentMessage')
    assert.equal(fallback.turns[0].items[0].text, 'from items list')

    let missing = null
    try { await manager.readThread('t-missing') } catch (error) { missing = error }
    assert.equal(missing?.code, 'not_found')
  } finally {
    await ctx.cleanup()
  }
})

test('fake server: live agent delta readThread, waitForThread, follow-up, steer, interrupt', async () => {
  const ctx = await startFakeManager()
  try {
    const { manager } = ctx
    // startThread + live delta before completion
    const started = await manager.startThread({ cwd: '/tmp/fake-cwd', text: 'say hello' })
    assert.equal(started.mode, 'new-turn')
    assert.equal(started.status, 'inProgress')
    await sleep(30) // let item/started + first delta arrive (completion at 450 ms)
    const liveRead = await manager.readThread(started.threadId, { turns: 2 })
    const liveTurn = liveRead.turns.find((t) => t.id === started.turnId)
    assert.ok(liveTurn, 'active turn should be present in readThread')
    assert.equal(liveTurn.status, 'inProgress')
    const liveAgent = liveTurn.items.find((item) => item.type === 'agentMessage')
    assert.ok(liveAgent, 'live agentMessage item should be present')
    assert.equal(liveAgent.live, true)
    assert.equal(liveAgent.text, 'Hel')
    assert.equal(liveRead.thread.activeTurnId, started.turnId)

    const wait = await manager.waitForThread(started.threadId, { turnId: started.turnId, timeoutMs: 5000 })
    assert.equal(wait.completed, true)
    assert.equal(wait.timedOut, false)
    assert.equal(wait.state, 'idle')
    assert.equal(wait.activeTurnId, null)
    assert.equal(wait.lastAgentMessage, 'Hello')
    assert.deepEqual(wait.error, null)

    // Follow-up on the now-idle thread (resume + turn/start).
    const follow = await manager.sendMessage(started.threadId, 'again', { mode: 'auto' })
    assert.equal(follow.mode, 'new-turn')
    const followWait = await manager.waitForThread(started.threadId, { turnId: follow.turnId, timeoutMs: 5000 })
    assert.equal(followWait.completed, true)
    assert.equal(followWait.lastAgentMessage, 'Hello')

    // Auto steer on a thread that was already active (t-active from listThreads).
    await manager.listThreads({ limit: 4 })
    const steer = await manager.sendMessage('t-active', 'steer it', { mode: 'auto' })
    assert.equal(steer.mode, 'steer')
    assert.equal(steer.turnId, 'turn-active')
    const steerLog = ctx.readLog().find((entry) => entry.type === 'turn/steer')
    assert.ok(steerLog, 'turn/steer should have been sent')
    assert.equal(steerLog.params.expectedTurnId, 'turn-active')
    assert.deepEqual(steerLog.params.input, [{ type: 'text', text: 'steer it' }])
    const steerWait = await manager.waitForThread('t-active', { turnId: 'turn-active', timeoutMs: 5000 })
    assert.equal(steerWait.completed, true)
    assert.equal(steerWait.lastAgentMessage, 'STEERED')

    // Interrupt a hanging turn.
    const hang = await manager.sendMessage('t-active', 'HANG now', { mode: 'new-turn' })
    assert.equal(hang.mode, 'new-turn')
    const intr = await manager.interrupt('t-active')
    assert.deepEqual(intr, { threadId: 't-active', turnId: hang.turnId, interrupted: true })
    const intrWait = await manager.waitForThread('t-active', { turnId: hang.turnId, timeoutMs: 5000 })
    assert.equal(intrWait.completed, true)
    assert.equal(intrWait.state, 'idle')
    const second = await manager.interrupt('t-active')
    assert.equal(second.interrupted, false)
  } finally {
    await ctx.cleanup()
  }
})

test('fake server: approval pending + resolveApproval sends wire decision; unsupported request is rejected', async () => {
  const ctx = await startFakeManager()
  try {
    const { manager } = ctx
    const started = await manager.startThread({ cwd: '/tmp/fake-cwd', text: 'APPROVAL please' })
    // Wait for the pending approval to appear.
    let pending = []
    for (let i = 0; i < 100; i += 1) {
      pending = manager.getPendingApprovals(started.threadId)
      if (pending.length > 0) break
      await sleep(20)
    }
    assert.equal(pending.length, 1)
    const view = pending[0]
    assert.equal(typeof view.requestId, 'string')
    assert.equal(view.kind, 'command')
    assert.equal(view.method, 'item/commandExecution/requestApproval')
    assert.equal(view.title, 'Approve command')
    assert.equal(view.params.command, "/bin/bash -lc 'ls -la'")
    assert.equal(manager.getStatus().pendingApprovals.length, 1)
    assert.deepEqual(manager.getPendingApprovals('other-thread'), [])

    const resolved = await manager.resolveApproval(view.requestId, 'decline')
    assert.deepEqual(resolved, { ok: true, requestId: view.requestId, decision: 'decline' })
    assert.equal(manager.getPendingApprovals().length, 0)
    const wait = await manager.waitForThread(started.threadId, { turnId: started.turnId, timeoutMs: 5000 })
    assert.equal(wait.completed, true)
    assert.equal(wait.lastAgentMessage, 'REJECTED')

    // The fake server recorded the exact JSON-RPC response with the numeric raw id.
    let approvalLog = null
    for (let i = 0; i < 100; i += 1) {
      approvalLog = ctx.readLog().find((entry) => entry.type === 'approvalResponse')
      if (approvalLog) break
      await sleep(20)
    }
    assert.ok(approvalLog, 'approval response was not received by fake server')
    assert.equal(typeof approvalLog.response.id, 'number')
    assert.deepEqual(approvalLog.response.result, { decision: 'decline' })

    // resolveApproval errors
    await assert.rejects(() => manager.resolveApproval('99999', 'accept'), (error) => error.code === 'not_found')
    await assert.rejects(() => manager.resolveApproval(view.requestId, 'bogus'), (error) => error.code === 'bad_request')

    // Unsupported server request (requestUserInput) is rejected immediately so
    // the turn completes without hanging and nothing is left pending.
    const ui = await manager.sendMessage(started.threadId, 'USER_INPUT question', { mode: 'new-turn' })
    const uiWait = await manager.waitForThread(started.threadId, { turnId: ui.turnId, timeoutMs: 5000 })
    assert.equal(uiWait.completed, true)
    assert.equal(uiWait.pendingApprovals.length, 0)
    let uiLog = null
    for (let i = 0; i < 100; i += 1) {
      uiLog = ctx.readLog().find((entry) => entry.type === 'userInputResponse')
      if (uiLog) break
      await sleep(20)
    }
    assert.ok(uiLog, 'unsupported request response was not received')
    assert.ok(uiLog.response.error, 'unsupported request must receive a JSON-RPC error')
    assert.equal(uiLog.response.error.code, -32601)
  } finally {
    await ctx.cleanup()
  }
})

test('fake server: busy / unmaterialized thread handling and errors', async () => {
  const ctx = await startFakeManager()
  try {
    const { manager } = ctx
    // Resume conflicts map to busy.
    let busy = null
    try { await manager.sendMessage('t-busy', 'hi', { mode: 'new-turn' }) } catch (error) { busy = error }
    assert.equal(busy?.code, 'busy')
    assert.equal(busy?.kind, 'active_writer')

    // Newly created empty thread from another client cannot be resumed yet;
    // sendMessage must still deliver the first turn via turn/start.
    const created = await manager._call('thread/start', { cwd: '/tmp/fake-cwd', notify: false })
    const threadId = created.thread.id
    const sent = await manager.sendMessage(threadId, 'first message', { mode: 'new-turn' })
    assert.equal(sent.mode, 'new-turn')
    const wait = await manager.waitForThread(threadId, { turnId: sent.turnId, timeoutMs: 5000 })
    assert.equal(wait.completed, true)
    assert.equal(wait.lastAgentMessage, 'Hello')
  } finally {
    await ctx.cleanup()
  }
})

test('fake server: dispose rejects pending waiters and pending RPC calls, clears approvals', async () => {
  const ctx = await startFakeManager()
  try {
    const { manager } = ctx
    const hang = await manager.startThread({ cwd: '/tmp/fake-cwd', text: 'HANG forever' })
    const pendingWait = manager.waitForThread(hang.threadId, { turnId: hang.turnId, timeoutMs: 60000 })
    const pendingRpc = manager._call('thread/read', { threadId: 'never', includeTurns: false })
    // Attach catch handlers before dispose so node does not report unhandled rejections.
    const waitOutcome = pendingWait.then((value) => ({ value }), (error) => ({ error }))
    const rpcOutcome = pendingRpc.then((value) => ({ value }), (error) => ({ error }))
    await sleep(50)
    await manager.dispose()
    const waitResult = await waitOutcome
    assert.ok(waitResult.error, 'waitForThread should reject when disposed')
    assert.equal(waitResult.error.code, 'not_ready')
    const rpcResult = await rpcOutcome
    assert.ok(rpcResult.error, 'pending RPC should reject when disposed')
    assert.equal(rpcResult.error.code, 'not_ready')
    assert.equal(manager.getStatus().ready, false)
    await assert.rejects(() => manager.listThreads({ limit: 1 }), (error) => error.code === 'not_ready')
    await assert.rejects(() => manager.readThread('t-old'), (error) => error.code === 'not_ready')
    await assert.rejects(() => manager.sendMessage('t-idle', 'x'), (error) => error.code === 'not_ready')
  } finally {
    await ctx.cleanup()
  }
})
