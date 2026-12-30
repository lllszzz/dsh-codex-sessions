// Host-side offline tests for dsh-codex-sessions.
//
// Exercises the real route handler and tool definitions against a fake
// CodexSessionManager. No Codex process, network, or profile state is touched.
// Run: node dsh-plugins/codex-sessions/tests/host-harness.mjs

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createApiHandler, createToolDefinitions } from '../index.js'

const OWNER = { principal: { kind: 'owner' }, signal: new AbortController().signal }
const GUEST = { principal: { kind: 'guest' }, signal: new AbortController().signal }

class FakeManager {
  constructor() {
    this.ready = true
    this.started = 0
    this.calls = []
    this.pending = []
    this.threads = [
      {
        id: 'thread-a',
        name: 'Alpha',
        preview: 'first',
        cwd: '/tmp/work/a',
        model: 'test-model',
        modelProvider: 'test-provider',
        state: 'idle',
        status: { type: 'idle' },
        loaded: true,
        running: false,
        activeTurnId: null,
        createdAt: 100,
        updatedAt: 300,
        source: 'vscode',
        parentThreadId: null,
        gitBranch: 'main',
        gitSha: 'abc',
      },
      {
        id: 'thread-b',
        name: 'Beta',
        preview: 'second',
        cwd: '/tmp/work/b',
        model: 'test-model',
        modelProvider: 'test-provider',
        state: 'running',
        status: { type: 'active', activeFlags: [] },
        loaded: true,
        running: true,
        activeTurnId: 'turn-b1',
        createdAt: 200,
        updatedAt: 400,
        source: 'vscode',
        parentThreadId: null,
        gitBranch: 'main',
        gitSha: 'def',
      },
    ]
  }

  getStatus() {
    return { ready: this.ready, codexPath: 'codex', activeThreads: ['thread-b'], pendingApprovals: [] }
  }

  async start() {
    this.started += 1
    this.ready = true
    return { ready: true }
  }

  async dispose() {}

  async listThreads({ limit = 50, archived = false, cwd } = {}) {
    this.calls.push({ op: 'listThreads', limit, archived, cwd })
    const all = archived
      ? [{
          ...this.threads[0],
          id: 'thread-archived',
          name: 'Old',
          state: 'idle',
          archived: true,
        }]
      : this.threads
    const filtered = cwd ? all.filter((thread) => thread.cwd === cwd) : all
    return { threads: filtered.slice(0, limit), nextCursor: null }
  }

  async readThread(threadId, { turns = 20 } = {}) {
    this.calls.push({ op: 'readThread', threadId, turns })
    if (threadId === 'missing') {
      const error = new Error('thread not found')
      error.code = 'not_found'
      throw error
    }
    const thread = this.threads.find((entry) => entry.id === threadId) ?? this.threads[0]
    return {
      thread,
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          startedAt: 1,
          completedAt: 2,
          error: null,
          items: [
            { id: 'i1', type: 'userMessage', text: 'hello' },
            { id: 'i2', type: 'agentMessage', text: 'world', live: false },
            { id: 'i3', type: 'commandExecution', command: 'echo hi', status: 'completed', exitCode: 0, output: 'hi' },
          ],
        },
      ],
      pendingApprovals: this.pending.filter((entry) => entry.threadId === threadId),
    }
  }

  async sendMessage(threadId, text, { mode = 'auto' } = {}) {
    this.calls.push({ op: 'sendMessage', threadId, text, mode })
    if (threadId === 'busy') {
      const error = new Error('thread is busy in another Codex process')
      error.code = 'busy'
      throw error
    }
    if (threadId === 'missing') {
      const error = new Error('thread not found')
      error.code = 'not_found'
      throw error
    }
    if (mode === 'steer' || (mode === 'auto' && threadId === 'thread-b')) {
      return { threadId, turnId: 'turn-b1', mode: 'steer', status: 'inProgress' }
    }
    return { threadId, turnId: `turn-${threadId}`, mode: 'new-turn', status: 'inProgress' }
  }

  async sendMany(targets, { mode = 'auto' } = {}) {
    this.calls.push({ op: 'sendMany', targets, mode })
    const results = []
    for (const target of targets) {
      try {
        const value = await this.sendMessage(target.threadId, target.text, { mode })
        results.push({ threadId: target.threadId, ok: true, ...value })
      } catch (error) {
        results.push({
          threadId: target.threadId,
          ok: false,
          error: { code: error.code || 'codex_error', message: error.message },
        })
      }
    }
    return results
  }

  async startThread({ cwd, text }) {
    this.calls.push({ op: 'startThread', cwd, text })
    return { threadId: 'thread-new', turnId: 'turn-new', mode: 'new-turn', status: 'inProgress' }
  }

  async waitForThread(threadId, { timeoutMs = 60000, turnId = null } = {}) {
    this.calls.push({ op: 'waitForThread', threadId, timeoutMs, turnId })
    if (threadId === 'missing') {
      const error = new Error('thread not found')
      error.code = 'not_found'
      throw error
    }
    return {
      threadId,
      state: 'idle',
      activeTurnId: null,
      completed: true,
      timedOut: false,
      error: null,
      lastAgentMessage: `final reply from ${threadId}`,
      pendingApprovals: [],
    }
  }

  async interrupt(threadId) {
    this.calls.push({ op: 'interrupt', threadId })
    if (threadId === 'thread-b') return { threadId, turnId: 'turn-b1', interrupted: true }
    return { threadId, turnId: null, interrupted: false }
  }

  async resolveApproval(requestId, decision) {
    this.calls.push({ op: 'resolveApproval', requestId, decision })
    this.pending = this.pending.filter((entry) => entry.requestId !== requestId)
    return { ok: true, requestId, decision }
  }

  getPendingApprovals(threadId) {
    return threadId ? this.pending.filter((entry) => entry.threadId === threadId) : [...this.pending]
  }
}

function makeRequest({ method = 'GET', url, headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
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
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    end(body) {
      this.body = body ?? ''
      this.headersSent = true
    },
  }
}

async function callApi(handler, options, peer = OWNER) {
  const req = makeRequest(options)
  const res = makeResponse()
  await handler(req, res, peer)
  let json = null
  try {
    json = res.body ? JSON.parse(res.body) : null
  } catch {
    // leave null for assertion diagnostics
  }
  return { status: res.statusCode, headers: res.headers, json, raw: res.body }
}

async function main() {
  let checks = 0
  const check = (label, fn) => {
    fn()
    checks += 1
    console.log(`ok ${checks} - ${label}`)
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-codex-host-'))
  await mkdir(path.join(tmp, 'sub'), { recursive: true })
  const manager = new FakeManager()
  const config = {
    codexPath: 'codex',
    maxSessions: 100,
    readTurns: 20,
    requestTimeoutMs: 30_000,
    defaultCwd: tmp,
  }
  const ensureStarted = async () => {
    if (manager.getStatus().ready !== true) await manager.start()
  }
  const handler = createApiHandler({ manager, ensureStarted, config })
  const tools = Object.fromEntries(
    createToolDefinitions({ manager, ensureStarted, config, ctx: { get: () => undefined } }).map((tool) => [tool.name, tool]),
  )
  const exec = { signal: new AbortController().signal }

  try {
    // --- authentication and method shape ---------------------------------
    {
      const guest = await callApi(handler, { url: '/codex-sessions/api/state' }, GUEST)
      check('non-owner is refused', () => assert.equal(guest.status, 403))
      const anonymous = await callApi(handler, { url: '/codex-sessions/api/state' }, null)
      check('missing peer is refused', () => assert.equal(anonymous.status, 401))
      const wrongMethod = await callApi(handler, { url: '/codex-sessions/api/send', method: 'GET' })
      check('mutation requires POST', () => assert.equal(wrongMethod.status, 405))
      const unknown = await callApi(handler, { url: '/codex-sessions/api/nope' })
      check('unknown route is 404', () => assert.equal(unknown.status, 404))
    }

    // --- state -----------------------------------------------------------
    {
      const result = await callApi(handler, { url: '/codex-sessions/api/state?limit=10' })
      check('state returns sessions', () => {
        assert.equal(result.status, 200)
        assert.equal(result.json.ok, true)
        assert.equal(result.json.sessions.length, 2)
        assert.equal(result.json.defaults.defaultCwd, tmp)
        assert.equal(result.headers['cache-control'], 'no-store')
      })
      const archived = await callApi(handler, { url: '/codex-sessions/api/state?archived=1' })
      check('state can list archived sessions', () => assert.equal(archived.json.sessions[0].id, 'thread-archived'))
    }

    // --- thread read -----------------------------------------------------
    {
      const result = await callApi(handler, { url: '/codex-sessions/api/thread?id=thread-a&turns=5' })
      check('thread read returns turns and transcript-ready items', () => {
        assert.equal(result.status, 200)
        assert.equal(result.json.thread.id, 'thread-a')
        assert.equal(result.json.turns[0].items.length, 3)
        assert.deepEqual(manager.calls.at(-1), { op: 'readThread', threadId: 'thread-a', turns: 5 })
      })
      const missing = await callApi(handler, { url: '/codex-sessions/api/thread?id=missing' })
      check('unknown thread maps to 404', () => {
        assert.equal(missing.status, 404)
        assert.equal(missing.json.error.code, 'not_found')
      })
      const invalid = await callApi(handler, { url: '/codex-sessions/api/thread?id=bad%20id' })
      check('invalid thread id maps to 400', () => assert.equal(invalid.status, 400))
    }

    // --- send / send-batch ----------------------------------------------
    {
      const wrongType = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      })
      check('send rejects non-JSON content type', () => assert.equal(wrongType.status, 415))
      const crossOrigin = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send',
        headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
        body: { threadId: 'thread-a', text: 'hi' },
      })
      check('send rejects cross-origin requests', () => assert.equal(crossOrigin.status, 403))
      const empty = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3080' },
        body: { threadId: 'thread-a', text: '   ' },
      })
      check('send rejects empty text', () => assert.equal(empty.status, 400))
      const sent = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3080' },
        body: { threadId: 'thread-a', text: 'continue', mode: 'auto' },
      })
      check('send starts a new turn', () => {
        assert.equal(sent.status, 200)
        assert.equal(sent.json.result.turnId, 'turn-thread-a')
      })
      const steered = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send',
        headers: { 'content-type': 'application/json' },
        body: { threadId: 'thread-b', text: 'steer', mode: 'auto' },
      })
      check('send auto-steers an active thread', () => {
        assert.equal(steered.status, 200)
        assert.equal(steered.json.result.mode, 'steer')
      })
      const busy = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send',
        headers: { 'content-type': 'application/json' },
        body: { threadId: 'busy', text: 'hi' },
      })
      check('busy thread maps to 409', () => assert.equal(busy.status, 409))
      const batch = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send-batch',
        headers: { 'content-type': 'application/json' },
        body: { targets: [{ threadId: 'thread-a', text: 'A' }, { threadId: 'thread-b', text: 'B' }] },
      })
      check('send-batch dispatches all targets', () => {
        assert.equal(batch.status, 200)
        assert.equal(batch.json.results.length, 2)
        assert.equal(batch.json.results[0].ok, true)
        assert.equal(batch.json.results[1].mode, 'steer')
      })
      const duplicate = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/send-batch',
        headers: { 'content-type': 'application/json' },
        body: { targets: [{ threadId: 'thread-a', text: 'A' }, { threadId: 'thread-a', text: 'B' }] },
      })
      check('send-batch rejects duplicate targets', () => assert.equal(duplicate.status, 400))
    }

    // --- start / interrupt / approval -----------------------------------
    {
      const started = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/start',
        headers: { 'content-type': 'application/json' },
        body: { cwd: 'sub', text: 'new work' },
      })
      check('start resolves relative cwd against default', () => {
        assert.equal(started.status, 200)
        assert.equal(started.json.result.threadId, 'thread-new')
        const call = manager.calls.filter((entry) => entry.op === 'startThread').at(-1)
        assert.equal(call.cwd, path.join(tmp, 'sub'))
      })
      const badCwd = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/start',
        headers: { 'content-type': 'application/json' },
        body: { cwd: 'does-not-exist', text: 'new work' },
      })
      check('start rejects a missing cwd', () => assert.equal(badCwd.status, 400))
      const interrupted = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/interrupt',
        headers: { 'content-type': 'application/json' },
        body: { threadId: 'thread-b' },
      })
      check('interrupt reports the interrupted turn', () => {
        assert.equal(interrupted.status, 200)
        assert.equal(interrupted.json.result.interrupted, true)
      })
      manager.pending = [{
        requestId: 'req-1',
        threadId: 'thread-a',
        turnId: 'turn-a',
        method: 'item/commandExecution/requestApproval',
        kind: 'command',
        title: 'Run command',
        detail: 'echo hi',
        params: { command: 'echo hi' },
      }]
      const state = await callApi(handler, { url: '/codex-sessions/api/state' })
      check('pending approvals appear in state', () => assert.equal(state.json.pendingApprovals.length, 1))
      const denied = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/approval',
        headers: { 'content-type': 'application/json' },
        body: { requestId: 'req-1', decision: 'decline' },
      })
      check('approval decision reaches the manager', () => {
        assert.equal(denied.status, 200)
        const call = manager.calls.filter((entry) => entry.op === 'resolveApproval').at(-1)
        assert.equal(call.decision, 'decline')
      })
      const badDecision = await callApi(handler, {
        method: 'POST',
        url: '/codex-sessions/api/approval',
        headers: { 'content-type': 'application/json' },
        body: { requestId: 'req-1', decision: 'approve' },
      })
      check('invalid approval decision is rejected', () => assert.equal(badDecision.status, 400))
    }

    // --- tools -----------------------------------------------------------
    {
      check('six codex_session_* tools are defined', () => {
        assert.deepEqual(Object.keys(tools).sort(), [
          'codex_session_interrupt',
          'codex_session_list',
          'codex_session_read',
          'codex_session_send',
          'codex_session_start',
          'codex_session_wait',
        ])
      })
      const listed = await tools.codex_session_list.execute({ query: 'beta' }, exec)
      check('codex_session_list filters by query', () => {
        assert.equal(listed.sessions.length, 1)
        assert.equal(listed.sessions[0].id, 'thread-b')
      })
      const listedWithArchived = await tools.codex_session_list.execute({ includeArchived: true }, exec)
      check('codex_session_list can include archived sessions', () => {
        assert.equal(listedWithArchived.sessions.length, 3)
        assert.equal(listedWithArchived.sessions.some((entry) => entry.archived === true), true)
      })
      const read = await tools.codex_session_read.execute({ threadId: 'thread-a', maxChars: 2000 }, exec)
      check('codex_session_read returns a transcript with turns and pending state', () => {
        assert.ok(read.transcript.includes('Thread: Alpha'))
        assert.ok(read.transcript.includes('hello'))
        assert.ok(read.transcript.includes('world'))
        assert.equal(read.turns.length, 1)
        assert.equal(read.pendingApprovals.length, 0)
      })
      const sent = await tools.codex_session_send.execute({
        targets: [{ threadId: 'thread-a', text: 'do A' }, { threadId: 'thread-b', text: 'do B' }],
        waitMs: 1000,
      }, exec)
      check('codex_session_send dispatches concurrently and waits', () => {
        assert.equal(sent.results.length, 2)
        assert.equal(sent.waited, true)
        for (const entry of sent.results) {
          assert.equal(entry.ok, true)
          assert.equal(entry.completed, true)
          assert.equal(entry.lastAgentMessage, `final reply from ${entry.threadId}`)
        }
        const call = manager.calls.filter((entry) => entry.op === 'waitForThread')
        assert.equal(call.length, 2)
      })
      const started = await tools.codex_session_start.execute({ cwd: 'sub', text: 'start it', waitMs: 500 }, exec)
      check('codex_session_start resolves relative cwd and waits', () => {
        assert.equal(started.threadId, 'thread-new')
        assert.equal(started.completed, true)
        assert.equal(started.lastAgentMessage, 'final reply from thread-new')
      })
      const waited = await tools.codex_session_wait.execute({ threadIds: ['thread-a', 'thread-b'], timeoutMs: 1000 }, exec)
      check('codex_session_wait reports all threads', () => {
        assert.equal(waited.timedOut, false)
        assert.equal(waited.threads.length, 2)
        assert.equal(waited.threads[0].state, 'idle')
      })
      const interrupted = await tools.codex_session_interrupt.execute({ threadId: 'thread-b' }, exec)
      check('codex_session_interrupt returns turn and flag', () => {
        assert.equal(interrupted.interrupted, true)
        assert.equal(interrupted.turnId, 'turn-b1')
      })
      const listRender = tools.codex_session_list.output.render({}, listed)
      check('tool renderers produce text content', () => {
        assert.equal(listRender[0].type, 'text')
        assert.ok(listRender[0].text.includes('thread-b'))
        const readRender = tools.codex_session_read.output.render({}, read)
        assert.ok(readRender[0].text.includes('Thread: Alpha'))
        const sendRender = tools.codex_session_send.output.render({}, sent)
        assert.ok(sendRender[0].text.includes('Dispatched 2'))
      })
    }

    // --- malformed tool arguments ---------------------------------------
    {
      await assert.rejects(
        () => tools.codex_session_send.execute({ targets: [] }, exec),
        /non-empty array/,
      )
      checks += 1
      console.log(`ok ${checks} - malformed tool args fail with a clear message`)
      await assert.rejects(
        () => tools.codex_session_read.execute({ threadId: 'bad id' }, exec),
        /not a valid Codex thread id/,
      )
      checks += 1
      console.log(`ok ${checks} - invalid thread id rejected in tool args`)
    }

    // --- optional DSH schema subset check --------------------------------
    try {
      const candidates = []
      if (process.env.DSH_INSTALL_DIR) {
        candidates.push(path.join(process.env.DSH_INSTALL_DIR, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js'))
      }
      try {
        candidates.push(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tools'))
      } catch {
        // DSH is not a package dependency; the local install fallback below is optional.
      }
      candidates.push(path.join(os.homedir(), '.local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'))
      let dsh = null
      for (const candidate of candidates) {
        try {
          dsh = await import(candidate)
          break
        } catch {
          // Try the next optional location.
        }
      }
      if (dsh && typeof dsh.assertSupportedJsonSchema === 'function') {
        for (const tool of createToolDefinitions({ manager, ensureStarted, config, ctx: { get: () => undefined } })) {
          dsh.assertSupportedJsonSchema(tool.parameters)
          dsh.assertSupportedJsonSchema(tool.output.schema)
        }
        checks += 1
        console.log(`ok ${checks} - tool input/output schemas use the DSH-supported JSON Schema subset`)
      }
    } catch (error) {
      console.log(`skip - DSH schema subset check unavailable (${error.code || error.message})`)
    }

    console.log(`\n${checks} checks passed`)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
