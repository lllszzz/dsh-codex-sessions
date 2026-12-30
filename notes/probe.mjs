#!/usr/bin/env node
/**
 * Integration probe for lib/codex-manager.js against the real local Codex
 * app-server (shared daemon when available, stdio fallback otherwise).
 *
 * Safety:
 *  - Only scratch threads are created, always under /tmp/dsh-codex-sessions-probe.
 *  - Existing user sessions are only listed/read (metadata + counts), never
 *    prompted, steered, interrupted or deleted.
 *  - Every scratch thread created here is deleted in `finally`, and the
 *    scratch directories are removed.
 *
 * Run: node dsh-plugins/codex-sessions/notes/probe.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CodexSessionManager, MAX_ITEMS } from '../lib/codex-manager.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRATCH_ROOT = '/tmp/dsh-codex-sessions-probe'
const SCRATCH_A = path.join(SCRATCH_ROOT, 'scratch-a')
const SCRATCH_B = path.join(SCRATCH_ROOT, 'scratch-b')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const results = []
const createdThreads = new Set()
const managers = []

function check(name, fn) {
  try {
    const info = fn()
    results.push({ name, ok: true, info })
    console.log(`PASS  ${name}${info ? ` — ${info}` : ''}`)
    return true
  } catch (error) {
    results.push({ name, ok: false, info: error.message })
    console.log(`FAIL  ${name} — ${error.message}`)
    return false
  }
}

async function checkAsync(name, fn) {
  try {
    const info = await fn()
    results.push({ name, ok: true, info })
    console.log(`PASS  ${name}${info ? ` — ${info}` : ''}`)
    return true
  } catch (error) {
    results.push({ name, ok: false, info: `${error.code ? `[${error.code}] ` : ''}${error.message}` })
    console.log(`FAIL  ${name} — ${error.code ? `[${error.code}] ` : ''}${error.message}`)
    return false
  }
}

function track(threadId) {
  if (typeof threadId === 'string' && threadId) createdThreads.add(threadId)
  return threadId
}

function findTurn(turns, turnId) {
  return turns.find((turn) => turn.id === turnId) || null
}

async function pollReadLive(manager, threadId, predicate, timeoutMs = 12000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await manager.readThread(threadId, { turns: 5 })
    const hit = predicate(last)
    if (hit) return { hit, snapshot: last }
    await sleep(intervalMs)
  }
  return { hit: null, snapshot: last }
}

async function cleanupThreads(manager) {
  for (const threadId of [...createdThreads]) {
    try {
      // Best-effort: stop any still-active scratch turn, then delete the thread.
      try {
        const state = manager.getStatus().activeThreads.includes(threadId)
        if (state) await manager.interrupt(threadId).catch(() => {})
      } catch { /* ignore */ }
      await manager._call('thread/delete', { threadId })
      createdThreads.delete(threadId)
    } catch (error) {
      console.log(`WARN  cleanup failed for scratch thread ${threadId}: ${error.code || ''} ${error.message}`)
    }
  }
}

async function testApprovalFlow(manager, label) {
  // Create a scratch thread with a prompt-requiring approval policy via raw RPC.
  // The manager still owns the turn, so the approval server request is routed
  // to the manager's connection exactly like a UI-driven interaction.
  const created = await manager._call('thread/start', {
    cwd: SCRATCH_A,
    approvalPolicy: 'untrusted',
    sandbox: 'read-only',
  })
  const threadId = track(created.thread.id)
  const prompt = 'Run the shell command `ls -la` and then reply with exactly LS_RAN.'

  // --- decline path ---
  const declined = await manager.sendMessage(threadId, prompt, { mode: 'new-turn' })
  let declinedPendingView = null
  let declinedCompleted = null
  const declineDeadline = Date.now() + 45000
  let pendingWhileWaiting = 0
  while (Date.now() < declineDeadline) {
    await sleep(250)
    const pending = manager.getPendingApprovals(threadId)
    if (pending.length > 0) {
      pendingWhileWaiting = Math.max(pendingWhileWaiting, pending.length)
      const view = pending[0]
      if (!declinedPendingView) {
        declinedPendingView = view
        // Give the request a moment and prove it stays pending until answered.
        await sleep(250)
        assert.ok(manager.getPendingApprovals(threadId).length >= 1, 'approval was not kept pending')
        const resolved = await manager.resolveApproval(view.requestId, 'decline')
        assert.deepEqual(resolved, { ok: true, requestId: view.requestId, decision: 'decline' })
      }
    }
    const wait = await manager.waitForThread(threadId, { turnId: declined.turnId, timeoutMs: 60 })
    if (wait.completed) { declinedCompleted = wait; break }
  }
  assert.ok(declinedPendingView, `${label}: decline path never observed a pending approval`)
  assert.equal(typeof declinedPendingView.requestId, 'string')
  assert.equal(declinedPendingView.kind, 'command')
  assert.equal(declinedPendingView.method, 'item/commandExecution/requestApproval')
  assert.equal(declinedPendingView.title, 'Approve command')
  assert.ok(typeof declinedPendingView.detail === 'string' && declinedPendingView.detail.includes('ls -la'))
  assert.ok(typeof declinedPendingView.params.command === 'string' && declinedPendingView.params.command.includes('ls -la'))
  assert.ok(declinedPendingView.threadId === threadId)
  assert.ok(declinedCompleted, `${label}: declined approval turn did not complete`)
  assert.equal(declinedCompleted.pendingApprovals.length, 0)
  const declinedRead = await manager.readThread(threadId, { turns: 5 })
  const declinedTurn = findTurn(declinedRead.turns, declined.turnId)
  assert.ok(declinedTurn && declinedTurn.status === 'completed')
  const declinedCmd = declinedTurn.items.find((item) => item.type === 'commandExecution')
  assert.ok(declinedCmd && declinedCmd.status === 'declined', 'declined command item status')

  // --- accept path (may need a second approval for sandbox retry) ---
  const accepted = await manager.sendMessage(threadId, prompt, { mode: 'new-turn' })
  const acceptedSeen = []
  let acceptedCompleted = null
  const acceptDeadline = Date.now() + 45000
  while (Date.now() < acceptDeadline) {
    await sleep(250)
    for (const view of manager.getPendingApprovals(threadId)) {
      acceptedSeen.push({ requestId: view.requestId, kind: view.kind, method: view.method })
      await manager.resolveApproval(view.requestId, 'accept')
    }
    const wait = await manager.waitForThread(threadId, { turnId: accepted.turnId, timeoutMs: 60 })
    if (wait.completed) { acceptedCompleted = wait; break }
  }
  assert.ok(acceptedSeen.length >= 1, `${label}: accept path never observed a pending approval`)
  assert.ok(acceptedCompleted, `${label}: accepted approval turn did not complete`)
  const acceptedRead = await manager.readThread(threadId, { turns: 5 })
  const acceptedTurn = findTurn(acceptedRead.turns, accepted.turnId)
  assert.ok(acceptedTurn && acceptedTurn.status === 'completed')
  const acceptedCmd = acceptedTurn.items.find((item) => item.type === 'commandExecution')
  assert.ok(acceptedCmd && acceptedCmd.status === 'completed', 'accepted command item status')
  assert.equal(acceptedCmd.exitCode, 0)
  assert.ok(typeof acceptedCmd.output === 'string' && acceptedCmd.output.length > 0)

  return {
    threadId,
    pendingWhileWaiting,
    decline: {
      requestId: declinedPendingView.requestId,
      kind: declinedPendingView.kind,
      command: declinedPendingView.params.command,
      itemStatus: declinedCmd.status,
      lastAgentMessage: declinedCompleted.lastAgentMessage.slice(0, 90),
    },
    accept: {
      approvals: acceptedSeen.length,
      commandStatus: acceptedCmd.status,
      exitCode: acceptedCmd.exitCode,
      outputBytes: acceptedCmd.output.length,
    },
  }
}

async function runMain() {
  fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true })
  fs.mkdirSync(SCRATCH_A, { recursive: true })
  fs.mkdirSync(SCRATCH_B, { recursive: true })

  console.log('=== CodexSessionManager integration probe ===')
  console.log(`scratch root: ${SCRATCH_ROOT}`)
  console.log(`manager source: ${path.join(HERE, '..', 'lib', 'codex-manager.js')}`)

  const manager = new CodexSessionManager({ transport: 'auto', readTurns: 20, requestTimeoutMs: 30000 })
  managers.push(manager)
  await manager.start()
  const transport = manager.transport
  console.log(`started: transport=${transport} ready=${manager.getStatus().ready}`)

  await checkAsync('handshake + getStatus', async () => {
    const status = manager.getStatus()
    assert.equal(status.ready, true)
    assert.equal(typeof status.codexPath, 'string')
    assert.ok(Array.isArray(status.activeThreads))
    assert.ok(Array.isArray(status.pendingApprovals))
    return `transport=${transport} activeThreads=${status.activeThreads.length}`
  })

  let oldSession = null
  await checkAsync('listThreads + readThread on an existing (old) session', async () => {
    const listed = await manager.listThreads({ limit: 20 })
    assert.ok(Array.isArray(listed.threads))
    assert.ok(listed.threads.length > 0)
    for (const thread of listed.threads) {
      for (const key of ['id', 'name', 'preview', 'cwd', 'model', 'modelProvider', 'state', 'status', 'loaded', 'running', 'activeTurnId', 'createdAt', 'updatedAt', 'source', 'parentThreadId', 'gitBranch', 'gitSha']) {
        assert.ok(key in thread, `SessionSummary missing ${key}`)
      }
      assert.ok(['running', 'idle', 'not_loaded', 'error'].includes(thread.state))
    }
    // Prefer a not-loaded old session so we don't subscribe to a live user session.
    oldSession = listed.threads.find((thread) => thread.state === 'not_loaded') || listed.threads[0]
    const detail = await manager.readThread(oldSession.id, { turns: 3 })
    assert.equal(detail.thread.id, oldSession.id)
    assert.ok(Array.isArray(detail.turns))
    assert.ok(Array.isArray(detail.pendingApprovals))
    assert.equal(typeof detail.truncated, 'boolean')
    for (const turn of detail.turns) {
      assert.ok(['inProgress', 'completed', 'interrupted', 'failed'].includes(turn.status))
      assert.ok(Array.isArray(turn.items))
    }
    return `listed=${listed.threads.length} nextCursor=${listed.nextCursor ? 'yes' : 'no'} oldThreadTurns=${detail.turns.length} oldItems=${detail.turns.reduce((n, t) => n + t.items.length, 0)} truncated=${detail.truncated}`
  })

  // ---------- concurrent threads + live read ----------
  let threadA = null
  let threadB = null
  const turnA = null
  await checkAsync('concurrent turns: start long turn on A, short turn on B, live command read while A runs', async () => {
    const startedA = await manager.startThread({
      cwd: SCRATCH_A,
      text: 'Run this exact shell command using your shell tool and wait for it to finish: printf "LIVE_A_1\\n"; sleep 2; printf "LIVE_A_2\\n"; sleep 2; printf "LIVE_A_3\\n". Then reply with its output.',
    })
    threadA = track(startedA.threadId)
    assert.equal(startedA.mode, 'new-turn')
    assert.equal(startedA.status, 'inProgress')
    assert.equal(typeof startedA.threadId, 'string')
    assert.equal(typeof startedA.turnId, 'string')

    // While A's turn is running, read it until the live command item appears.
    const live = await pollReadLive(manager, threadA, (snapshot) => {
      const active = snapshot.turns.find((turn) => turn.id === startedA.turnId)
      if (!active || active.status !== 'inProgress') return null
      const cmd = active.items.find((item) => item.type === 'commandExecution')
      if (!cmd) return null
      return { activeStatus: active.status, cmdStatus: cmd.status, cmdLive: cmd.live === true, output: cmd.output || '', threadActiveTurnId: snapshot.thread.activeTurnId }
    }, 15000, 100)
    assert.ok(live.hit, 'did not observe live commandExecution item in readThread while running')
    assert.equal(live.hit.activeStatus, 'inProgress')
    assert.equal(live.hit.cmdLive, true, 'live command item should be marked live while running')
    assert.equal(live.hit.threadActiveTurnId, startedA.turnId, 'readThread should expose activeTurnId for the running turn')

    // Start a second turn on another thread while A is still active.
    const startedB = await manager.startThread({ cwd: SCRATCH_B, text: 'Reply with exactly OK and nothing else.' })
    threadB = track(startedB.threadId)
    const waitB = await manager.waitForThread(threadB, { turnId: startedB.turnId, timeoutMs: 30000 })
    assert.equal(waitB.completed, true)
    assert.equal(waitB.timedOut, false)
    assert.ok(waitB.lastAgentMessage.includes('OK'))

    // Prove overlap: A is still running after B finished.
    const aStillActive = await pollReadLive(manager, threadA, (snapshot) => {
      const active = snapshot.turns.find((turn) => turn.id === startedA.turnId)
      return active && active.status === 'inProgress' ? { activeStatus: active.status } : null
    }, 3000, 100)
    assert.ok(aStillActive.hit, 'A should still be inProgress after B completed (concurrent turns)')

    const waitA = await manager.waitForThread(threadA, { turnId: startedA.turnId, timeoutMs: 30000 })
    assert.equal(waitA.completed, true)
    assert.equal(waitA.timedOut, false)
    assert.ok(waitA.lastAgentMessage.includes('LIVE_A_3'))
    const afterA = await manager.readThread(threadA, { turns: 3 })
    const turnViewA = findTurn(afterA.turns, startedA.turnId)
    assert.ok(turnViewA && turnViewA.status === 'completed')
    const cmdA = turnViewA.items.find((item) => item.type === 'commandExecution')
    assert.ok(cmdA && cmdA.status === 'completed')
    assert.equal(cmdA.exitCode, 0)
    assert.ok(cmdA.output.includes('LIVE_A_1') && cmdA.output.includes('LIVE_A_3'))
    return `A=${startedA.threadId.slice(0, 8)} B=${startedB.threadId.slice(0, 8)} A-live(cmdLive=${live.hit.cmdLive}, outputDuringRun=${JSON.stringify(live.hit.output.slice(0, 30))}) B-finished-while-A-active=true`
  })

  // ---------- live agentMessage deltas (best effort; deterministic coverage in unit tests) ----------
  await checkAsync('live agentMessage delta visible in readThread while streaming', async () => {
    assert.ok(threadB)
    const sent = await manager.sendMessage(threadB, 'Write three short sentences about why the sky is blue. Do not use any tools.', { mode: 'auto' })
    let caught = null
    const deadline = Date.now() + 25000
    while (Date.now() < deadline) {
      const snapshot = await manager.readThread(threadB, { turns: 5 })
      const active = snapshot.turns.find((turn) => turn.id === sent.turnId)
      if (active) {
        const liveMsg = active.items.find((item) => item.type === 'agentMessage' && item.live === true && item.text.length > 0)
        if (liveMsg) { caught = { length: liveMsg.text.length, snippet: liveMsg.text.slice(0, 40) }; break }
      }
      const done = await manager.waitForThread(threadB, { turnId: sent.turnId, timeoutMs: 80 })
      if (done.completed) break
      await sleep(80)
    }
    const wait = await manager.waitForThread(threadB, { turnId: sent.turnId, timeoutMs: 30000 })
    assert.equal(wait.completed, true)
    assert.ok(wait.lastAgentMessage.length > 0)
    return caught
      ? `caught live agentMessage live=true length=${caught.length} text=${JSON.stringify(caught.snippet)}`
      : 'live agent item not caught during polling (stream finished between polls); agentText streams are covered deterministically by tests/codex-manager.test.mjs'
  })

  // ---------- follow-up on idle thread ----------
  await checkAsync('follow-up on completed thread (resume + turn/start)', async () => {
    const follow = await manager.sendMessage(threadA, 'Reply with exactly FOLLOWUP_OK and nothing else.', { mode: 'auto' })
    assert.equal(follow.mode, 'new-turn')
    assert.equal(follow.status, 'inProgress')
    const wait = await manager.waitForThread(threadA, { turnId: follow.turnId, timeoutMs: 30000 })
    assert.equal(wait.completed, true)
    assert.ok(wait.lastAgentMessage.includes('FOLLOWUP_OK'))
    return `turn=${follow.turnId.slice(0, 8)} mode=${follow.mode} last=${JSON.stringify(wait.lastAgentMessage.slice(0, 40))}`
  })

  // ---------- steer an active turn ----------
  await checkAsync('sendMessage auto while active -> turn/steer with expectedTurnId', async () => {
    const longSend = await manager.sendMessage(threadA, 'Run this exact shell command using your shell tool and wait: sleep 8; printf "STEER_BASE_DONE\\n". Then reply with its output.', { mode: 'auto' })
    assert.equal(longSend.mode, 'new-turn')
    const active = await pollReadLive(manager, threadA, (snapshot) => {
      const turn = snapshot.turns.find((t) => t.id === longSend.turnId)
      if (turn && turn.status === 'inProgress' && turn.items.some((item) => item.type === 'commandExecution')) return { status: turn.status }
      return null
    }, 15000, 100)
    assert.ok(active.hit, 'long turn did not become active with a command item')

    const steer = await manager.sendMessage(threadA, 'Reply with exactly STEER_OK and nothing else.', { mode: 'auto' })
    assert.equal(steer.mode, 'steer')
    assert.equal(steer.turnId, longSend.turnId)
    assert.equal(steer.status, 'inProgress')
    const wait = await manager.waitForThread(threadA, { turnId: longSend.turnId, timeoutMs: 30000 })
    assert.equal(wait.completed, true)
    assert.ok(wait.lastAgentMessage.includes('STEER_OK'))
    const after = await manager.readThread(threadA, { turns: 5 })
    const turn = findTurn(after.turns, longSend.turnId)
    assert.ok(turn && turn.status === 'completed')
    const userMsgs = turn.items.filter((item) => item.type === 'userMessage')
    assert.ok(userMsgs.length >= 2, 'steer should append a second userMessage inside the active turn')
    assert.ok(userMsgs.some((item) => item.text.includes('STEER_OK')))
    return `turn=${steer.turnId.slice(0, 8)} mode=${steer.mode} userMessagesInTurn=${userMsgs.length}`
  })

  // ---------- interrupt ----------
  await checkAsync('interrupt active turn + waitForThread + second interrupt', async () => {
    const longSend = await manager.sendMessage(threadA, 'Run this exact shell command using your shell tool and wait: sleep 25; printf "LONG_DONE\\n". Then reply with its output.', { mode: 'auto' })
    assert.equal(longSend.mode, 'new-turn')
    const active = await pollReadLive(manager, threadA, (snapshot) => {
      const turn = snapshot.turns.find((t) => t.id === longSend.turnId)
      if (turn && turn.status === 'inProgress' && turn.items.some((item) => item.type === 'commandExecution')) return { status: turn.status }
      return null
    }, 15000, 100)
    assert.ok(active.hit, 'long turn did not become active')
    const intr = await manager.interrupt(threadA)
    assert.equal(intr.threadId, threadA)
    assert.equal(intr.turnId, longSend.turnId)
    assert.equal(intr.interrupted, true)
    const wait = await manager.waitForThread(threadA, { turnId: longSend.turnId, timeoutMs: 15000 })
    assert.equal(wait.completed, true)
    assert.equal(wait.timedOut, false)
    assert.equal(wait.state, 'idle')
    assert.equal(wait.activeTurnId, null)
    const second = await manager.interrupt(threadA)
    assert.equal(second.interrupted, false)
    const after = await manager.readThread(threadA, { turns: 5 })
    const turn = findTurn(after.turns, longSend.turnId)
    assert.ok(turn && turn.status === 'interrupted')
    return `turn=${intr.turnId.slice(0, 8)} interrupted=${intr.interrupted} turnStatus=${turn.status} secondInterrupt=${second.interrupted}`
  })

  // ---------- sendMany broadcast ----------
  await checkAsync('sendMany broadcast to A and B concurrently', async () => {
    const batch = await manager.sendMany([
      { threadId: threadA, text: 'Reply with exactly BATCH_OK and nothing else.' },
      { threadId: threadB, text: 'Reply with exactly BATCH_OK and nothing else.' },
    ], { mode: 'auto' })
    assert.equal(batch.length, 2)
    for (const entry of batch) {
      assert.equal(entry.ok, true)
      assert.equal(entry.mode, 'new-turn')
      assert.equal(typeof entry.turnId, 'string')
      assert.equal(entry.status, 'inProgress')
    }
    const waits = await Promise.all(batch.map((entry) => manager.waitForThread(entry.threadId, { turnId: entry.turnId, timeoutMs: 30000 })))
    for (const wait of waits) {
      assert.equal(wait.completed, true)
      assert.equal(wait.timedOut, false)
      assert.ok(wait.lastAgentMessage.includes('BATCH_OK'))
    }
    return `targets=${batch.length} modes=${batch.map((b) => b.mode).join(',')} allCompleted=true`
  })

  // ---------- approvals ----------
  await checkAsync('real approval pending + resolveApproval decline/accept (untrusted read-only scratch thread)', async () => {
    const info = await testApprovalFlow(manager, 'main')
    return JSON.stringify(info)
  })

  // ---------- wait timeout (does not start anything) ----------
  await checkAsync('waitForThread timeout on an idle thread returns immediately completed', async () => {
    const wait = await manager.waitForThread(threadB, { timeoutMs: 2000 })
    assert.equal(wait.completed, true)
    assert.equal(wait.timedOut, false)
    assert.equal(wait.state, 'idle')
    assert.equal(typeof wait.lastAgentMessage, 'string')
    assert.ok(Array.isArray(wait.pendingApprovals))
    return `completed=${wait.completed} state=${wait.state}`
  })

  // Cleanup daemon-managed threads before disposing the manager.
  await checkAsync('cleanup scratch threads via thread/delete', async () => {
    const count = createdThreads.size
    await cleanupThreads(manager)
    assert.equal(createdThreads.size, 0)
    return `deleted=${count}`
  })

  // ---------- dispose ----------
  await checkAsync('dispose daemon transport and reject calls when not ready', async () => {
    assert.equal(manager.getStatus().ready, true)
    await manager.dispose()
    assert.equal(manager.getStatus().ready, false)
    let rejected = false
    try { await manager.listThreads({ limit: 1 }) } catch (error) { rejected = error.code === 'not_ready' }
    assert.equal(rejected, true, 'listThreads after dispose should reject with not_ready')
    return 'ready=false, calls reject not_ready'
  })

  // ---------- stdio fallback ----------
  await checkAsync('stdio fallback transport: start, list, startThread, read, wait, cleanup, dispose', async () => {
    const stdioManager = new CodexSessionManager({ transport: 'stdio', readTurns: 5, requestTimeoutMs: 15000 })
    managers.push(stdioManager)
    await stdioManager.start()
    assert.equal(stdioManager.transport, 'stdio')
    assert.equal(stdioManager.getStatus().ready, true)
    const listed = await stdioManager.listThreads({ limit: 3 })
    assert.ok(Array.isArray(listed.threads))
    const started = await stdioManager.startThread({ cwd: SCRATCH_B, text: 'Reply with exactly STDIO_OK and nothing else.' })
    const stdioThread = track(started.threadId)
    assert.equal(started.mode, 'new-turn')
    const wait = await stdioManager.waitForThread(stdioThread, { turnId: started.turnId, timeoutMs: 30000 })
    assert.equal(wait.completed, true)
    assert.ok(wait.lastAgentMessage.includes('STDIO_OK'))
    const detail = await stdioManager.readThread(stdioThread, { turns: 3 })
    assert.ok(detail.turns.some((turn) => turn.id === started.turnId && turn.status === 'completed'))
    await stdioManager._call('thread/delete', { threadId: stdioThread })
    createdThreads.delete(stdioThread)
    await stdioManager.dispose()
    assert.equal(stdioManager.getStatus().ready, false)
    return `transport=stdio thread=${stdioThread.slice(0, 8)} last=${JSON.stringify(wait.lastAgentMessage.slice(0, 30))} cleaned=true`
  })

  // If the daemon manager was used, also verify daemon-first preference explicitly.
  await checkAsync('daemon-first selection when socket exists (observed on main manager)', async () => {
    const socketPath = manager.daemonSocketPath
    const exists = fs.existsSync(socketPath)
    if (exists && transport !== 'daemon') {
      throw new Error(`daemon socket exists at ${socketPath} but manager chose ${transport}`)
    }
    return exists ? `transport=${transport} socket=${path.basename(socketPath)}` : `no daemon socket; transport=${transport}`
  })

  await checkAsync('MAX_ITEMS payload bound constant', async () => {
    assert.equal(MAX_ITEMS, 100)
    return `MAX_ITEMS=${MAX_ITEMS}`
  })
}

let fatal = null
try {
  await runMain()
} catch (error) {
  fatal = error
  console.log(`FATAL ${error.code ? `[${error.code}] ` : ''}${error.message}`)
  if (error.stack) console.log(error.stack.split('\n').slice(0, 5).join('\n'))
} finally {
  // Best-effort cleanup even after a fatal error.
  for (const manager of managers) {
    try {
      if (manager.getStatus().ready) await cleanupThreads(manager)
    } catch { /* ignore */ }
    try { await manager.dispose() } catch { /* ignore */ }
  }
  try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }) } catch { /* ignore */ }
}

const failed = results.filter((entry) => !entry.ok)
console.log('')
console.log(`=== ${results.length - failed.length}/${results.length} checks passed${fatal ? ' (fatal error)' : ''} ===`)
if (fatal) process.exitCode = 1
else if (failed.length > 0) process.exitCode = 1
