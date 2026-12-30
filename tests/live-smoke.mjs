// Live integration smoke for dsh-codex-sessions.
//
// Reads existing sessions (read-only), then creates its own scratch threads in
// /tmp/dsh-codex-sessions-probe, exercises start / broadcast / wait / read /
// interrupt through the real Host routes and agent tools, deletes only those
// scratch threads, and disposes the manager. Requires a running Codex daemon
// (or falls back to a private stdio app-server) and a working Codex config.
//
// Run: node dsh-plugins/codex-sessions/tests/live-smoke.mjs

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'

import { CodexSessionManager } from '../lib/codex-manager.js'
import { createApiHandler, createToolDefinitions } from '../index.js'

const OWNER = { principal: { kind: 'owner' }, signal: new AbortController().signal }
const SCRATCH_CWD = '/tmp/dsh-codex-sessions-probe'
const PROMPT_TIMEOUT_MS = 90_000

function makeRequest({ method = 'GET', url, headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080', ...headers }
  return req
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    headersSent: false,
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    end(body) { this.body = body ?? ''; this.headersSent = true },
  }
}

async function callApi(handler, options) {
  const req = makeRequest(options)
  const res = makeResponse()
  await handler(req, res, OWNER)
  let json = null
  try { json = res.body ? JSON.parse(res.body) : null } catch { /* diagnostics only */ }
  return { status: res.statusCode, json, raw: res.body }
}

const post = (handler, route, body) => callApi(handler, {
  method: 'POST',
  url: `/codex-sessions/api/${route}`,
  headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3080' },
  body,
})

let checks = 0
function check(label, fn) {
  fn()
  checks += 1
  console.log(`ok ${checks} - ${label}`)
}

async function main() {
  await mkdir(SCRATCH_CWD, { recursive: true })
  const manager = new CodexSessionManager({ requestTimeoutMs: 45_000, readTurns: 20 })
  const config = {
    codexPath: 'codex',
    maxSessions: 100,
    readTurns: 20,
    requestTimeoutMs: 45_000,
    defaultCwd: SCRATCH_CWD,
  }
  const ensureStarted = async () => { await manager.start() }
  const handler = createApiHandler({ manager, ensureStarted, config })
  const tools = Object.fromEntries(
    createToolDefinitions({ manager, ensureStarted, config, ctx: { get: () => undefined } }).map((tool) => [tool.name, tool]),
  )
  const exec = { signal: new AbortController().signal }
  const scratchIds = []
  let exitCode = 0
  try {
    await manager.start()
    console.log(`transport: ${manager.transport}`)
    check('manager starts on the local daemon or stdio', () => assert.ok(manager.getStatus().ready))

    // --- read-only state and existing history ----------------------------
    const state = await callApi(handler, { url: '/codex-sessions/api/state?limit=20' })
    check('GET /state returns local Codex sessions', () => {
      assert.equal(state.status, 200)
      assert.equal(state.json.ok, true)
      assert.ok(state.json.sessions.length > 0)
      assert.ok(state.json.defaults.defaultCwd)
    })
    const idle = state.json.sessions.find((entry) => entry.state === 'idle' && entry.id !== '')
    if (idle) {
      const detail = await callApi(handler, { url: `/codex-sessions/api/thread?id=${encodeURIComponent(idle.id)}&turns=2` })
      check('GET /thread returns normalized turns for an existing session', () => {
        assert.equal(detail.status, 200)
        assert.equal(detail.json.thread.id, idle.id)
        assert.ok(Array.isArray(detail.json.turns))
        for (const turn of detail.json.turns) {
          for (const item of turn.items) {
            assert.equal(typeof item.type, 'string')
            assert.equal(typeof item.id, 'string')
          }
        }
      })
    } else {
      console.log('skip - no idle existing session to read')
    }
    const listed = await tools.codex_session_list.execute({ limit: 10 }, exec)
    check('codex_session_list lists sessions through the real manager', () => {
      assert.ok(listed.sessions.length > 0)
      assert.equal(typeof listed.sessions[0].state, 'string')
    })

    // --- start two scratch sessions, then broadcast to both ---------------
    const started = await Promise.all([
      post(handler, 'start', { cwd: SCRATCH_CWD, text: 'Reply with exactly ALPHA_OK and nothing else.' }),
      post(handler, 'start', { cwd: SCRATCH_CWD, text: 'Reply with exactly BETA_OK and nothing else.' }),
    ])
    for (const result of started) {
      assert.equal(result.status, 200)
      scratchIds.push(result.json.result.threadId)
    }
    check('POST /start creates two independent scratch sessions', () => {
      assert.equal(new Set(scratchIds).size, 2)
    })
    const waitedFirst = await tools.codex_session_wait.execute({ threadIds: scratchIds, timeoutMs: PROMPT_TIMEOUT_MS }, exec)
    check('codex_session_wait collects both initial replies', () => {
      assert.equal(waitedFirst.timedOut, false)
      for (const thread of waitedFirst.threads) {
        assert.equal(thread.state, 'idle')
        assert.match(thread.lastAgentMessage, /(ALPHA_OK|BETA_OK)/, JSON.stringify(waitedFirst))
      }
    })

    const broadcast = await post(handler, 'send-batch', {
      targets: scratchIds.map((threadId) => ({ threadId, text: 'Now reply with exactly BROADCAST_OK and nothing else.' })),
      mode: 'auto',
    })
    check('POST /send-batch dispatches the same instruction to both sessions', () => {
      assert.equal(broadcast.status, 200)
      assert.equal(broadcast.json.results.length, 2)
      for (const result of broadcast.json.results) {
        assert.equal(result.ok, true)
        assert.equal(result.mode, 'new-turn')
      }
    })
    const waitedSecond = await tools.codex_session_wait.execute({ threadIds: scratchIds, timeoutMs: PROMPT_TIMEOUT_MS }, exec)
    check('both parallel turns complete with the broadcast reply', () => {
      assert.equal(waitedSecond.timedOut, false)
      for (const thread of waitedSecond.threads) {
        assert.equal(thread.lastAgentMessage, 'BROADCAST_OK')
      }
    })

    // --- read back through the agent tool and route ----------------------
    const read = await tools.codex_session_read.execute({ threadId: scratchIds[0], turns: 5, maxChars: 8000 }, exec)
    check('codex_session_read returns the scratch transcript', () => {
      assert.ok(read.transcript.includes('ALPHA_OK'))
      assert.ok(read.transcript.includes('BROADCAST_OK'))
      assert.equal(read.pendingApprovals.length, 0)
    })
    const routeRead = await callApi(handler, { url: `/codex-sessions/api/thread?id=${scratchIds[0]}&turns=5` })
    check('GET /thread returns both turns for the scratch session', () => {
      assert.equal(routeRead.status, 200)
      assert.equal(routeRead.json.turns.length, 2)
      const types = new Set(routeRead.json.turns.flatMap((turn) => turn.items.map((item) => item.type)))
      assert.ok(types.has('userMessage'))
      assert.ok(types.has('agentMessage'))
    })

    // --- interrupt a long-running scratch turn ---------------------------
    const longTurn = await post(handler, 'send', {
      threadId: scratchIds[1],
      text: 'Run the shell command `sleep 20` once, then reply exactly SLEPT. Do nothing else.',
      mode: 'auto',
    })
    check('POST /send starts the long turn', () => {
      assert.equal(longTurn.status, 200)
      assert.equal(longTurn.json.result.mode, 'new-turn')
    })
    await new Promise((resolve) => setTimeout(resolve, 800))
    const interrupted = await post(handler, 'interrupt', { threadId: scratchIds[1] })
    check('POST /interrupt reports the interrupted turn', () => {
      assert.equal(interrupted.status, 200)
      assert.equal(interrupted.json.result.interrupted, true)
    })
    const afterInterrupt = await tools.codex_session_wait.execute({ threadIds: [scratchIds[1]], timeoutMs: PROMPT_TIMEOUT_MS }, exec)
    check('interrupted session settles back to idle', () => {
      assert.equal(afterInterrupt.timedOut, false)
      assert.equal(afterInterrupt.threads[0].state, 'idle')
    })

    // --- cleanup: only the scratch threads created above ------------------
    for (const threadId of scratchIds) {
      try { await manager._call('thread/delete', { threadId }) } catch { /* archive is the fallback */ }
    }
    console.log(`cleaned up ${scratchIds.length} scratch thread(s)`)
  } catch (error) {
    exitCode = 1
    console.error('LIVE SMOKE FAILED:', error && error.stack ? error.stack : error)
    for (const threadId of scratchIds) {
      try { await manager._call('thread/delete', { threadId }) } catch { /* best effort */ }
    }
  } finally {
    await manager.dispose()
    await rm(SCRATCH_CWD, { recursive: true, force: true })
  }
  if (exitCode === 0) console.log(`\n${checks} live checks passed`)
  process.exitCode = exitCode
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
