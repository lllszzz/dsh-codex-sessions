#!/usr/bin/env node
// Minimal fake `codex app-server --listen stdio://` used by
// tests/codex-manager.test.mjs. It speaks newline-delimited JSON-RPC 2.0 and
// simulates just enough of the Codex protocol to test transport, normalization,
// live deltas, approvals, unsupported-request rejection and error mapping
// deterministically without touching the real Codex daemon or user sessions.

import fs from 'node:fs'

const logPath = process.env.FAKE_CODEX_LOG || ''
let nextId = 1
let serverRequestSeq = 1000
const pendingServerRequests = new Map()
const threads = new Map()
const activeTurns = new Map() // threadId -> turnId
let materializedSeq = 0

function log(entry) {
  if (!logPath) return
  try { fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`) } catch { /* ignore */ }
}

function write(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function notify(method, params) {
  write({ jsonrpc: '2.0', method, params })
}

function respond(id, result) {
  write({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } })
}

function serverRequest(method, params) {
  const id = serverRequestSeq++
  write({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => pendingServerRequests.set(id, resolve))
}

function makeThread(id, statusType = 'notLoaded', extra = {}) {
  return {
    id,
    name: `Fake ${id}`,
    preview: `preview ${id}`,
    cwd: '/tmp/fake-cwd',
    model: 'fake-model',
    modelProvider: 'fake-provider',
    status: statusType === 'active' ? { type: 'active', activeFlags: [] } : { type: statusType },
    ephemeral: false,
    createdAt: 1000,
    updatedAt: 2000,
    source: 'cli',
    parentThreadId: null,
    gitInfo: { branch: 'main', sha: 'abc123' },
    path: `/tmp/fake/${id}.jsonl`,
    turns: [],
    canAcceptDirectInput: statusType === 'active' ? true : null,
    ...extra,
  }
}

function setThreadStatus(threadId, statusType) {
  const thread = threads.get(threadId)
  if (!thread) return
  thread.status = statusType === 'active' ? { type: 'active', activeFlags: [] } : { type: statusType }
  notify('thread/status/changed', { threadId, status: thread.status })
}

function startTurn(threadId, turnId, prompt) {
  const thread = threads.get(threadId)
  if (thread) {
    thread.status = { type: 'active', activeFlags: [] }
    thread.preview = prompt
  }
  activeTurns.set(threadId, turnId)
  const turn = { id: turnId, status: 'inProgress', items: [], startedAt: 100, completedAt: null, error: null }
  notify('thread/status/changed', { threadId, status: { type: 'active', activeFlags: [] } })
  notify('turn/started', { threadId, turn })
  return turn
}

function finishTurn(threadId, turnId, status, items, error = null) {
  activeTurns.delete(threadId)
  const thread = threads.get(threadId)
  if (thread) {
    thread.status = { type: 'idle' }
    thread.turns = [{ id: turnId, status, items, startedAt: 100, completedAt: 200, error }]
  }
  notify('thread/status/changed', { threadId, status: { type: 'idle' } })
  notify('turn/completed', {
    threadId,
    turn: { id: turnId, status, items, startedAt: 100, completedAt: 200, error, itemsView: 'summary' },
  })
}

async function handleTurnStart(id, params) {
  const threadId = params.threadId
  const prompt = (params.input || []).map((part) => part.text || '').join('\n')
  const thread = threads.get(threadId)
  if (!thread) {
    respondError(id, -32600, `thread not found: ${threadId}`)
    return
  }
  thread.unmaterialized = false
  const turnId = `turn-${++nextId}`
  respond(id, { turn: { id: turnId, status: 'inProgress', items: [], startedAt: null, completedAt: null, error: null, itemsView: 'notLoaded' } })
  startTurn(threadId, turnId, prompt)

  if (prompt.includes('HANG')) {
    return // never completes; used by dispose / interrupt tests
  }

  if (prompt.includes('APPROVAL')) {
    const response = await serverRequest('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId,
      turnId,
      itemId: 'item-cmd-1',
      startedAtMs: Date.now(),
      environmentId: 'local',
      command: "/bin/bash -lc 'ls -la'",
      cwd: '/tmp/fake-cwd',
      availableDecisions: ['accept', 'decline', 'cancel'],
    })
    log({ type: 'approvalResponse', response })
    const decision = response?.result?.decision || 'decline'
    const status = decision === 'accept' || decision === 'acceptForSession' ? 'completed' : 'declined'
    const cmdItem = { type: 'commandExecution', id: 'item-cmd-1', command: "/bin/bash -lc 'ls -la'", cwd: '/tmp/fake-cwd', status, aggregatedOutput: status === 'completed' ? 'total 0\n' : null, exitCode: status === 'completed' ? 0 : null }
    notify('item/started', { threadId, turnId, item: { ...cmdItem, status: 'inProgress' } })
    notify('item/completed', { threadId, turnId, item: cmdItem })
    const agentItem = { type: 'agentMessage', id: 'item-agent-approval', text: status === 'completed' ? 'LS_RAN' : 'REJECTED' }
    notify('item/completed', { threadId, turnId, item: agentItem })
    finishTurn(threadId, turnId, 'completed', [cmdItem, agentItem])
    return
  }

  if (prompt.includes('USER_INPUT')) {
    const response = await serverRequest('item/tool/requestUserInput', {
      threadId,
      turnId,
      itemId: 'item-q1',
      isBlocking: true,
      questions: [{ id: 'q1', header: 'Q', question: 'What is your name?' }],
    })
    log({ type: 'userInputResponse', response })
    const agentItem = { type: 'agentMessage', id: 'item-agent-ui', text: 'handled' }
    notify('item/completed', { threadId, turnId, item: agentItem })
    finishTurn(threadId, turnId, 'completed', [agentItem])
    return
  }

  // Streaming agent message: delta "Hel" immediately, complete after 450 ms.
  const itemId = `item-agent-${nextId}`
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: itemId, text: '', phase: 'final_answer' } })
  notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: 'Hel' })
  setTimeout(() => {
    if (!activeTurns.has(threadId)) return
    notify('item/agentMessage/delta', { threadId, turnId, itemId, delta: 'lo' })
    const agentItem = { type: 'agentMessage', id: itemId, text: 'Hello', phase: 'final_answer' }
    notify('item/completed', { threadId, turnId, item: agentItem })
    finishTurn(threadId, turnId, 'completed', [agentItem])
  }, 450).unref?.()
}

function seed() {
  threads.set('t-old', makeThread('t-old', 'notLoaded'))
  threads.set('t-idle', makeThread('t-idle', 'idle'))
  const active = makeThread('t-active', 'active')
  active.turns = [{ id: 'turn-active', status: 'inProgress', items: [], startedAt: 100, completedAt: null, error: null }]
  threads.set('t-active', active)
  threads.set('t-summary', makeThread('t-summary', 'idle'))
  threads.set('t-busy', makeThread('t-busy', 'notLoaded'))
}
seed()

function threadReadResponse(threadId) {
  const thread = threads.get(threadId)
  if (!thread) return null
  return { ...thread, turns: [] }
}

let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString()
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) handleLine(line)
  }
})

async function handleLine(line) {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id !== undefined && msg.method === undefined) {
    // Response to one of our server requests.
    const resolver = pendingServerRequests.get(msg.id)
    if (resolver) {
      pendingServerRequests.delete(msg.id)
      resolver(msg)
    }
    return
  }
  if (msg.method === undefined) return
  const { id, method, params = {} } = msg
  if (id === undefined) return // client notification (initialized)
  switch (method) {
    case 'initialize':
      respond(id, { userAgent: 'fake-codex/0.0.1', codexHome: '/tmp/fake-home', platformFamily: 'unix', platformOs: 'linux' })
      break
    case 'thread/list': {
      const data = ['t-active', 't-idle', 't-old', 't-summary'].map((tid) => threadReadResponse(tid)).filter(Boolean)
      log({ type: 'thread/list', params })
      respond(id, { data, nextCursor: data.length >= (params.limit || 50) ? 'cursor-2' : null })
      break
    }
    case 'thread/read': {
      if (params.threadId === 'never') return // intentionally never answer (pending call test)
      const response = threadReadResponse(params.threadId)
      if (!response) respondError(id, -32600, `thread not found: ${params.threadId}`)
      else respond(id, { thread: response })
      break
    }
    case 'thread/turns/list': {
      if (params.threadId === 't-old') {
        respond(id, {
          data: [{
            id: 'turn-old-1',
            status: 'completed',
            startedAt: 10,
            completedAt: 20,
            error: null,
            itemsView: 'full',
            items: [
              { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'old question' }] },
              { type: 'reasoning', id: 'r1', summary: ['thinking'], content: ['long thought'] },
              { type: 'commandExecution', id: 'c1', command: 'echo hi', cwd: '/tmp', status: 'completed', aggregatedOutput: 'hi\n', exitCode: 0 },
              { type: 'agentMessage', id: 'a1', text: 'old answer', phase: 'final_answer' },
            ],
          }],
          nextCursor: null,
          backwardsCursor: null,
        })
      } else if (params.threadId === 't-summary') {
        respond(id, {
          data: [{ id: 'turn-summary-1', status: 'completed', startedAt: 1, completedAt: 2, error: null, itemsView: 'summary', items: [] }],
          nextCursor: null,
        })
      } else {
        const thread = threads.get(params.threadId)
        const activeTurnId = activeTurns.get(params.threadId)
        let data = []
        if (activeTurnId) {
          data = [{ id: activeTurnId, status: 'inProgress', startedAt: 100, completedAt: null, error: null, itemsView: 'notLoaded', items: [] }]
        } else if (thread && Array.isArray(thread.turns)) {
          data = thread.turns.map((turn) => ({ ...turn, itemsView: 'full' }))
        }
        respond(id, { data, nextCursor: null })
      }
      break
    }
    case 'thread/items/list': {
      if (params.threadId === 't-summary') {
        respond(id, {
          data: [{ turnId: 'turn-summary-1', item: { type: 'agentMessage', id: 'a-summary', text: 'from items list' } }],
          nextCursor: null,
        })
      } else {
        respond(id, { data: [], nextCursor: null })
      }
      break
    }
    case 'thread/resume': {
      const thread = threads.get(params.threadId)
      if (params.threadId === 't-busy') {
        respondError(id, -32600, `thread t-busy already has an active writer`)
      } else if (!thread) {
        respondError(id, -32600, `thread not found: ${params.threadId}`)
      } else if (thread.unmaterialized) {
        respondError(id, -32600, `no rollout found for thread id ${params.threadId}`)
      } else {
        respond(id, { thread: threadReadResponse(params.threadId), cwd: thread.cwd, model: thread.model, modelProvider: thread.modelProvider, approvalPolicy: 'on-request', sandbox: { type: 'dangerFullAccess' } })
      }
      break
    }
    case 'thread/start': {
      const threadId = `t-new-${++nextId}`
      const thread = makeThread(threadId, 'idle', { unmaterialized: true })
      threads.set(threadId, thread)
      if (params.notify !== false) notify('thread/started', { thread })
      respond(id, { thread, cwd: thread.cwd, model: thread.model, modelProvider: thread.modelProvider, approvalPolicy: 'on-request', sandbox: { type: 'dangerFullAccess' } })
      break
    }
    case 'turn/start': {
      await handleTurnStart(id, params)
      break
    }
    case 'turn/steer': {
      log({ type: 'turn/steer', params })
      respond(id, { turnId: params.expectedTurnId })
      const threadId = params.threadId
      const turnId = params.expectedTurnId
      setImmediate(() => {
        const agentItem = { type: 'agentMessage', id: `item-steer-${turnId}`, text: 'STEERED' }
        notify('item/completed', { threadId, turnId, item: agentItem })
        finishTurn(threadId, turnId, 'completed', [agentItem])
      })
      break
    }
    case 'turn/interrupt': {
      log({ type: 'turn/interrupt', params })
      const { threadId, turnId } = params
      if (!activeTurns.has(threadId) || activeTurns.get(threadId) !== turnId) {
        respondError(id, -32600, 'no active turn to interrupt')
        break
      }
      respond(id, {})
      finishTurn(threadId, turnId, 'interrupted', [], null)
      break
    }
    case 'thread/delete': {
      threads.delete(params.threadId)
      notify('thread/deleted', { threadId: params.threadId })
      respond(id, {})
      break
    }
    default:
      respondError(id, -32601, `fake server: unsupported method ${method}`)
  }
}
