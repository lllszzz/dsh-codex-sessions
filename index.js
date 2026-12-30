/**
 * dsh-codex-sessions — Host half.
 *
 * Owns one local `codex app-server` child per DSH Host and exposes it in two
 * ways over the same CodexSessionManager:
 *
 *   - `/codex-sessions/api/*` for the Web UI panel;
 *   - `codex_session_*` agent tools for parallel session orchestration.
 *
 * Approval prompts stay user-only: the UI posts a decision, the tools never
 * approve anything. The Codex child runs with the Host's own environment, so
 * it uses the existing Codex login and `CODEX_HOME`; this plugin never reads
 * or copies credentials.
 */

import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { CodexSessionManager } from './lib/codex-manager.js'

export const name = 'dsh-codex-sessions'
export const inject = ['tools', 'webServer']

const API_PREFIX = '/codex-sessions/api'
// Large enough for a 32-target batch of 100k-char messages even when most
// characters need JSON escaping.
const MAX_BODY_BYTES = 8 * 1024 * 1024
const MAX_TEXT_CHARS = 100_000
const MAX_BATCH_TARGETS = 32
const MAX_TOOL_TARGETS = 20
const MAX_WAIT_MS = 180_000
const CONFIG_KEYS = new Set([
  'codexPath',
  'maxSessions',
  'readTurns',
  'requestTimeoutMs',
  'defaultCwd',
])

/* --------------------------------------------------------------------------
 * Errors and small helpers
 * ------------------------------------------------------------------------ */

class HostError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'HostError'
    this.status = status
    this.code = code
  }
}

function badRequest(message) {
  return new HostError(400, 'bad_request', message)
}

function forbidden(message) {
  return new HostError(403, 'forbidden', message)
}

function notFound(message) {
  return new HostError(404, 'not_found', message)
}

function normalizeError(error) {
  if (error instanceof HostError) return error
  const message = error && typeof error.message === 'string' && error.message.length > 0
    ? error.message
    : String(error)
  const code = error && typeof error.code === 'string' ? error.code : ''
  if (code === 'not_found' || /unknown thread|thread.*not found|no such thread/i.test(message)) {
    return new HostError(404, 'not_found', message)
  }
  if (code === 'busy' || /already (?:has )?an? active turn|turn.*in progress|thread.*(?:locked|busy)|in use by another/i.test(message)) {
    return new HostError(409, 'busy', message)
  }
  if (code === 'not_ready' || /app-server.*(?:not ready|failed to start|exited)|cannot start .*app-server|ENOENT.*codex/i.test(message)) {
    return new HostError(503, 'not_ready', message)
  }
  return new HostError(500, 'codex_error', message)
}

function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number'
    ? Math.trunc(value)
    : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function expandHome(raw) {
  if (raw === '~') return os.homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2))
  return raw
}

/**
 * Lossless-JSON copy for route and tool results: drops undefined object keys,
 * turns missing array entries and non-finite numbers into null, and breaks
 * cycles. The Host rejects undefined/NaN/-0 in tool output, so every tool
 * result passes through here before returning.
 */
function jsonSafe(value, seen = new WeakSet()) {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (type !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) {
    const result = value.map((entry) => jsonSafe(entry, seen))
    seen.delete(value)
    return result
  }
  const result = {}
  for (const key of Object.keys(value)) {
    const entry = value[key]
    if (entry === undefined) continue
    result[key] = jsonSafe(entry, seen)
  }
  seen.delete(value)
  return result
}

function textBlock(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

function oneLine(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, Math.max(0, limit - 1))}…`
}

function truncateMiddle(text, maxChars) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  const marker = `\n\n[truncated ${value.length - maxChars} chars; showing the latest content]\n\n`
  if (maxChars <= marker.length + 200) return `${value.slice(0, 100)}…`
  const tail = maxChars - marker.length - 200
  return `${value.slice(0, 200)}${marker}${value.slice(-tail)}`
}

function formatEpoch(seconds) {
  if (!Number.isFinite(seconds)) return 'unknown'
  try {
    return new Date(seconds * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z')
  } catch {
    return 'unknown'
  }
}

function abortError() {
  const error = new Error('Tool call aborted')
  error.name = 'AbortError'
  return error
}

function awaitWithAbort(promise, signal) {
  if (!signal) return Promise.resolve(promise)
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** One lazy, shared start promise; a crashed child is retried on the next call. */
function createStarter(manager) {
  let startPromise
  return async function ensureStarted() {
    if (manager.getStatus?.().ready === true) return
    if (!startPromise) {
      startPromise = Promise.resolve()
        .then(() => manager.start())
        .catch((error) => {
          startPromise = undefined
          throw error
        })
    }
    await startPromise
    if (manager.getStatus?.().ready === false) {
      startPromise = undefined
      throw new HostError(503, 'not_ready', 'Codex app-server is not ready')
    }
  }
}

/* --------------------------------------------------------------------------
 * Config and input validation
 * ------------------------------------------------------------------------ */

function resolveConfig(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const unknown = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error(`dsh-codex-sessions: unknown config key(s): ${unknown.join(', ')}`)
  }
  const codexPath = config.codexPath ?? 'codex'
  if (typeof codexPath !== 'string' || codexPath.trim() === '') {
    throw new Error('dsh-codex-sessions: config.codexPath must be a non-empty string')
  }
  const maxSessions = clampInt(config.maxSessions, 1, 100, 100)
  const readTurns = clampInt(config.readTurns, 1, 100, 20)
  const requestTimeoutMs = clampInt(config.requestTimeoutMs, 1000, 120_000, 30_000)
  let defaultCwd = config.defaultCwd ?? process.cwd()
  if (typeof defaultCwd !== 'string' || defaultCwd.trim() === '') {
    throw new Error('dsh-codex-sessions: config.defaultCwd must be a non-empty string')
  }
  defaultCwd = path.resolve(expandHome(defaultCwd))
  return { codexPath, maxSessions, readTurns, requestTimeoutMs, defaultCwd }
}

/**
 * Load-time config validation in the StandardSchemaV1 shape the DSH Loader
 * reads (`runtime.Config['~standard'].validate`). Hand-written so the bundle
 * needs no extra dependency; `resolveConfig` remains the single source of
 * defaults and errors.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-codex-sessions',
    validate(value) {
      try {
        return { value: resolveConfig(value ?? {}) }
      } catch (error) {
        return {
          issues: [{ message: error && typeof error.message === 'string' ? error.message : String(error) }],
        }
      }
    },
  },
}

function requireObject(value, label = 'request body') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest(`${label} must be a JSON object`)
  }
  return value
}

function parseThreadId(value, label = 'threadId') {
  if (typeof value !== 'string') throw badRequest(`${label} must be a string`)
  const threadId = value.trim()
  if (threadId.length === 0 || threadId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(threadId)) {
    throw badRequest(`${label} is not a valid Codex thread id`)
  }
  return threadId
}

function parseText(value, label = 'text') {
  if (typeof value !== 'string') throw badRequest(`${label} must be a string`)
  if (value.trim().length === 0) throw badRequest(`${label} must not be empty`)
  if (value.length > MAX_TEXT_CHARS) {
    throw badRequest(`${label} is too long (limit ${MAX_TEXT_CHARS} characters)`)
  }
  return value.trim()
}

function parseMode(value) {
  if (value === undefined || value === null || value === '') return 'auto'
  if (value === 'auto' || value === 'steer' || value === 'new-turn') return value
  throw badRequest('mode must be one of auto, steer, new-turn')
}

function parseWaitMs(value, fallback = 0) {
  if (value === undefined || value === null) return fallback
  return clampInt(value, 0, MAX_WAIT_MS, fallback)
}

function parseTargets(raw, max) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw badRequest('targets must be a non-empty array of { threadId, text }')
  }
  if (raw.length > max) {
    throw badRequest(`targets has too many entries (limit ${max})`)
  }
  const seen = new Set()
  const targets = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw badRequest(`targets[${index}] must be an object`)
    }
    const threadId = parseThreadId(entry.threadId, `targets[${index}].threadId`)
    if (seen.has(threadId)) {
      throw badRequest(`targets contains duplicate threadId ${threadId}`)
    }
    seen.add(threadId)
    targets.push({ threadId, text: parseText(entry.text, `targets[${index}].text`) })
  }
  return targets
}

async function resolveStartCwd(raw, baseDir) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw badRequest('cwd must be a non-empty path')
  }
  if (raw.length > 4096) throw badRequest('cwd is too long')
  const expanded = expandHome(raw.trim())
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded)
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw badRequest(`cwd does not exist: ${resolved}`)
  }
  if (!info.isDirectory()) throw badRequest(`cwd is not a directory: ${resolved}`)
  return resolved
}

/* --------------------------------------------------------------------------
 * Codex manager calls shared by routes and tools
 * ------------------------------------------------------------------------ */

async function sendMany(manager, targets, mode) {
  if (typeof manager.sendMany === 'function') {
    const result = await manager.sendMany(targets, { mode })
    if (Array.isArray(result)) return result
  }
  const settled = await Promise.allSettled(
    targets.map((target) => manager.sendMessage(target.threadId, target.text, { mode })),
  )
  return settled.map((entry, index) => {
    const threadId = targets[index].threadId
    if (entry.status === 'fulfilled') {
      const value = entry.value && typeof entry.value === 'object' ? entry.value : {}
      return {
        threadId,
        ok: true,
        mode: value.mode ?? mode,
        turnId: value.turnId ?? null,
        status: value.status ?? 'inProgress',
      }
    }
    const error = normalizeError(entry.reason)
    return {
      threadId,
      ok: false,
      error: { code: error.code, message: error.message },
    }
  })
}

async function waitForThread(manager, threadId, options, signal) {
  try {
    const value = await awaitWithAbort(manager.waitForThread(threadId, options), signal)
    return value && typeof value === 'object' ? value : { threadId }
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    const normalized = normalizeError(error)
    return {
      threadId,
      state: 'error',
      activeTurnId: null,
      completed: false,
      timedOut: false,
      error: { code: normalized.code, message: normalized.message },
      lastAgentMessage: '',
      pendingApprovals: [],
    }
  }
}

/* --------------------------------------------------------------------------
 * Presentation helpers for tools
 * ------------------------------------------------------------------------ */

function pendingMessage(pendingApprovals) {
  const list = Array.isArray(pendingApprovals) ? pendingApprovals : []
  if (list.length === 0) return ''
  return [
    '',
    `Pending approval (${list.length}): user decision required in the DSH "Codex sessions" page:`,
    ...list.map((entry) => `- ${entry.title || entry.kind || entry.method || 'approval'} (${entry.threadId || 'unknown thread'})`),
  ].join('\n')
}

function renderSessions(sessions, truncated) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return 'No Codex sessions matched.'
  }
  const lines = [
    `Codex sessions (${sessions.length}${truncated ? ', more available' : ''}). Use the full thread id with codex_session_read/send/wait.`,
  ]
  for (const session of sessions) {
    const title = oneLine(session.name || session.preview || '(untitled)', 72)
    const parts = [
      String(session.id ?? '?'),
      `[${session.state ?? 'unknown'}]`,
      title,
      `cwd=${session.cwd ?? '?'}`,
      `model=${session.model || 'default'}`,
      `updated=${formatEpoch(session.updatedAt)}`,
    ]
    if (session.activeTurnId) parts.push(`activeTurn=${session.activeTurnId}`)
    lines.push(`- ${parts.join(' | ')}`)
  }
  return lines.join('\n')
}

function itemToTranscript(item, index) {
  if (!item || typeof item !== 'object') return `(${index + 1}) [unreadable item]`
  const type = item.type || 'other'
  const body = (value, limit = 4000) => truncateMiddle(String(value ?? ''), limit).trim()
  switch (type) {
    case 'userMessage':
      return `### User\n${body(item.text)}`
    case 'agentMessage':
      return `### Codex${item.live ? ' (streaming)' : ''}\n${body(item.text)}`
    case 'reasoning': {
      const summary = body(item.summary, 1500)
      const content = body(item.content, 3000)
      const text = [summary, content].filter(Boolean).join('\n')
      return `### Reasoning\n${text || '(empty)'}`
    }
    case 'commandExecution': {
      const output = body(item.output, 6000)
      const exit = item.exitCode === undefined || item.exitCode === null ? '' : `\nexit=${item.exitCode}`
      return `### Command (${item.status || 'unknown'})${item.live ? ' [live]' : ''}\n$ ${body(item.command, 2000)}${exit}\n${output}`.trim()
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes)
        ? item.changes.map((change) => `- ${change.kind || 'change'} ${change.path || '?'}`).join('\n')
        : ''
      return `### File changes (${item.status || 'unknown'})\n${changes || '(no changes)'}`
    }
    case 'mcpToolCall':
      return `### MCP tool ${item.server || '?'}/${item.tool || '?'} (${item.status || 'unknown'})\n${body(item.result ?? item.arguments, 4000)}`
    case 'dynamicToolCall':
      return `### Tool ${item.tool || '?'} (${item.status || 'unknown'})\n${body(item.output ?? item.arguments, 4000)}`
    case 'webSearch':
      return `### Web search\n${body(item.query, 2000)}`
    case 'plan':
      return `### Plan\n${body(item.text, 4000)}`
    case 'collabAgentToolCall':
      return `### Agent tool ${item.tool || '?'} (${item.status || 'unknown'})\nreceivers=${Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.join(', ') : 'none'}`
    case 'contextCompaction':
      return '### Context compacted'
    default:
      return `### ${item.label || type}${item.summary ? `\n${body(item.summary, 2000)}` : ''}`
  }
}

function formatTranscript(detail, maxChars) {
  const thread = detail && detail.thread ? detail.thread : {}
  const turns = Array.isArray(detail && detail.turns) ? detail.turns : []
  const lines = [
    `Thread: ${thread.name || '(untitled)'} [${thread.id ?? '?'}]`,
    `State: ${thread.state ?? 'unknown'}${thread.activeTurnId ? ` (activeTurn=${thread.activeTurnId})` : ''} | cwd=${thread.cwd ?? '?'} | model=${thread.model || 'default'}`,
    `Updated: ${formatEpoch(thread.updatedAt)}`,
  ]
  if (turns.length === 0) lines.push('', '(no turns)')
  for (const turn of turns) {
    lines.push('', `## Turn ${turn.id ?? '?'} — ${turn.status ?? 'unknown'}`)
    if (turn.error && turn.error.message) lines.push(`Error: ${turn.error.message}`)
    if (Number(turn.omittedItems) > 0) {
      lines.push(`(${turn.omittedItems} earlier process items omitted; call codex_session_read with full=true to include them.)`)
    }
    const items = Array.isArray(turn.items) ? turn.items : []
    if (items.length === 0) lines.push('(no items)')
    items.forEach((item, index) => {
      lines.push('', itemToTranscript(item, index))
    })
  }
  const pending = pendingMessage(detail && detail.pendingApprovals)
  const body = lines.join('\n')
  const budget = Math.max(200, maxChars - pending.length)
  return `${truncateMiddle(body, budget)}${pending}`
}

function renderSendResults(value) {
  const results = Array.isArray(value.results) ? value.results : []
  const lines = [`Dispatched ${results.length} Codex session(s) concurrently${value.waited ? ' and waited for completion' : ''}.`]
  for (const result of results) {
    const threadId = result.threadId || '?'
    if (!result.ok) {
      lines.push(`- ${threadId}: FAILED — ${result.error?.message || 'unknown error'}`)
      continue
    }
    const parts = [`turn=${result.turnId || '?'}`, `mode=${result.mode || '?'}`]
    if (result.mode === 'steer') parts.push('steeredActiveTurn=true')
    if (result.state) parts.push(`state=${result.state}`)
    if (result.timedOut) parts.push('timedOut=true')
    if (result.waitError?.message) parts.push(`waitError=${result.waitError.message}`)
    else if (result.error?.message) parts.push(`error=${result.error.message}`)
    lines.push(`- ${threadId}: sent (${parts.join(', ')})`)
    if (result.pendingApprovals?.length) {
      lines.push(`  pending approval: ${result.pendingApprovals.length} (user must decide in the Codex sessions page)`)
    }
    if (result.lastAgentMessage) {
      lines.push(`  latest Codex reply:\n${truncateMiddle(result.lastAgentMessage, 2000)}`)
    }
  }
  return lines.join('\n')
}

function renderThreadResult(value) {
  const lines = [
    `Codex session ${value.threadId || value.thread?.id || '?'}`,
    `State: ${value.state || value.thread?.state || 'unknown'}${value.activeTurnId || value.thread?.activeTurnId ? ` (activeTurn=${value.activeTurnId || value.thread.activeTurnId})` : ''}`,
  ]
  if (value.turnId) lines.push(`Turn: ${value.turnId} (${value.timedOut ? 'waited until timeout' : value.completed ? 'completed' : 'still running'})`)
  if (value.error?.message) lines.push(`Error: ${value.error.message}`)
  if (value.pendingApprovals?.length) {
    lines.push(`Pending approval (${value.pendingApprovals.length}): user must decide in the Codex sessions page.`)
  }
  if (value.lastAgentMessage) lines.push('Latest Codex reply:', truncateMiddle(value.lastAgentMessage, 3000))
  return lines.join('\n')
}

/* --------------------------------------------------------------------------
 * API handler
 * ------------------------------------------------------------------------ */

function sendJson(res, status, body) {
  if (res.headersSent) {
    res.end()
    return
  }
  const payload = JSON.stringify(jsonSafe(body))
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(payload)
}

async function readJsonBody(req) {
  const contentType = String(req.headers?.['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new HostError(415, 'bad_request', 'Content-Type must be application/json')
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      throw new HostError(413, 'bad_request', 'Request body is too large')
    }
    chunks.push(buffer)
  }
  if (chunks.length === 0) throw badRequest('Request body is required')
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw badRequest('Request body must be valid JSON')
  }
  return requireObject(parsed)
}

function assertSameOrigin(req) {
  const origin = req.headers?.origin
  if (!origin) return
  let parsed
  try {
    parsed = new URL(String(origin))
  } catch {
    throw forbidden('Invalid Origin header')
  }
  const host = req.headers?.host
  if (!host || parsed.host !== String(host)) {
    throw forbidden('Cross-origin requests are not allowed')
  }
}

function assertOwner(peer) {
  if (!peer) throw new HostError(401, 'unauthorized', 'Authentication is required')
  if (peer.signal?.aborted) throw new HostError(401, 'unauthorized', 'Connection is closed')
  if (peer.principal?.kind !== 'owner') {
    throw forbidden('Only the local owner may manage Codex sessions')
  }
}

/**
 * Build the prefix route handler. Exported for tests; `apply` wires it to the
 * Host WebServer. `deps` holds the shared manager, lazy starter, and defaults.
 */
export function createApiHandler(deps) {
  const { manager, ensureStarted, config } = deps
  const warnings = Array.isArray(deps.warnings) ? deps.warnings : []
  const defaultCwd = config.defaultCwd

  return async function handleCodexApi(req, res, peer) {
    try {
      assertOwner(peer)
      const url = new URL(req.url || '/', 'http://localhost')
      const suffix = url.pathname.startsWith(API_PREFIX)
        ? url.pathname.slice(API_PREFIX.length)
        : ''
      if (!suffix.startsWith('/') || suffix === '/') {
        throw notFound('Unknown Codex sessions endpoint')
      }
      const route = suffix.slice(1)
      const method = String(req.method || 'GET').toUpperCase()
      const knownRoutes = new Set(['state', 'thread', 'send', 'send-batch', 'start', 'interrupt', 'approval'])
      if (!knownRoutes.has(route)) throw notFound('Unknown Codex sessions endpoint')

      if (route === 'state') {
        if (method !== 'GET') throw new HostError(405, 'bad_request', 'Use GET')
        const limit = clampInt(url.searchParams.get('limit'), 1, config.maxSessions, config.maxSessions)
        const archived = ['1', 'true', 'yes'].includes(String(url.searchParams.get('archived') || '').toLowerCase())
        await ensureStarted()
        const listed = await manager.listThreads({ limit, archived })
        const stateWarnings = warnings.slice()
        if (listed?.nextCursor && (listed.threads?.length ?? 0) >= limit) {
          stateWarnings.push(`Showing the newest ${listed.threads.length} Codex sessions; older sessions are not listed.`)
        }
        sendJson(res, 200, {
          ok: true,
          sessions: listed?.threads ?? [],
          pendingApprovals: manager.getPendingApprovals?.() ?? [],
          status: {
            ...(manager.getStatus?.() ?? { ready: true, codexPath: config.codexPath, activeThreads: [], pendingApprovals: [] }),
            transport: manager.transport ?? null,
          },
          defaults: { defaultCwd, readTurns: config.readTurns },
          warnings: stateWarnings,
        })
        return
      }

      if (route === 'thread') {
        if (method !== 'GET') throw new HostError(405, 'bad_request', 'Use GET')
        const threadId = parseThreadId(url.searchParams.get('id'), 'id')
        const full = ['1', 'true', 'yes'].includes(String(url.searchParams.get('full') || '').toLowerCase())
        const turns = clampInt(url.searchParams.get('turns'), 1, 100, full ? 100 : config.readTurns)
        await ensureStarted()
        const detail = await manager.readThread(threadId, { turns, full })
        const pending = detail?.pendingApprovals ?? manager.getPendingApprovals?.(threadId) ?? []
        sendJson(res, 200, {
          ok: true,
          thread: detail?.thread ?? { id: threadId },
          turns: detail?.turns ?? [],
          pendingApprovals: pending,
          truncated: Boolean(detail?.truncated),
          full,
        })
        return
      }

      // Every remaining endpoint is a mutation.
      if (method !== 'POST') throw new HostError(405, 'bad_request', 'Use POST')
      assertSameOrigin(req)
      const body = await readJsonBody(req)

      if (route === 'send') {
        const threadId = parseThreadId(body.threadId)
        const text = parseText(body.text)
        const mode = parseMode(body.mode)
        await ensureStarted()
        const result = await manager.sendMessage(threadId, text, { mode })
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (route === 'send-batch') {
        const targets = parseTargets(body.targets, MAX_BATCH_TARGETS)
        const mode = parseMode(body.mode)
        await ensureStarted()
        const results = await sendMany(manager, targets, mode)
        sendJson(res, 200, { ok: true, results })
        return
      }

      if (route === 'start') {
        const text = parseText(body.text)
        const cwd = await resolveStartCwd(body.cwd, defaultCwd)
        await ensureStarted()
        const result = await manager.startThread({ cwd, text })
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (route === 'interrupt') {
        const threadId = parseThreadId(body.threadId)
        await ensureStarted()
        const result = await manager.interrupt(threadId)
        sendJson(res, 200, { ok: true, result })
        return
      }

      if (route === 'approval') {
        if (typeof body.requestId !== 'string' || body.requestId.trim() === '') {
          throw badRequest('requestId must be a non-empty string')
        }
        const decision = body.decision
        if (!['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision)) {
          throw badRequest('decision must be one of accept, acceptForSession, decline, cancel')
        }
        await ensureStarted()
        const result = await manager.resolveApproval(body.requestId.trim(), decision)
        sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) })
        return
      }

      throw notFound('Unknown Codex sessions endpoint')
    } catch (error) {
      const normalized = normalizeError(error)
      if (!res.headersSent) {
        sendJson(res, normalized.status, {
          ok: false,
          error: { code: normalized.code, message: oneLine(normalized.message, 800) },
        })
      } else {
        res.end()
      }
    }
  }
}

/* --------------------------------------------------------------------------
 * Agent tools
 * ------------------------------------------------------------------------ */

const SUMMARY_ITEM_SCHEMA = { type: 'object', additionalProperties: true }
const APPROVAL_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    requestId: { type: 'string' },
    threadId: { type: 'string' },
    turnId: { type: 'string' },
    method: { type: 'string' },
    kind: { type: 'string' },
    title: { type: 'string' },
    detail: { type: 'string' },
  },
  required: ['requestId'],
}

function sessionCwdOf(ctx, exec) {
  const fromHeader = exec?.agent?.session?.header?.cwd
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
  try {
    const session = exec?.agent?.session
    const workingDirectory = ctx?.get?.('workingDirectory')
    if (session && workingDirectory && typeof workingDirectory.get === 'function') {
      const cwd = workingDirectory.get(session)
      if (typeof cwd === 'string' && cwd.length > 0) return cwd
    }
  } catch {
    // fall through
  }
  return undefined
}

function toolFailure(error) {
  if (error && error.name === 'AbortError') return error
  const normalized = normalizeError(error)
  const wrapped = new Error(normalized.message)
  wrapped.code = normalized.code
  return wrapped
}

/**
 * Build the six `codex_session_*` definitions. Exported for tests; `apply`
 * registers them on `ctx.tools`.
 */
export function createToolDefinitions(deps) {
  const { manager, ensureStarted, config, ctx } = deps
  const defaultCwd = config.defaultCwd

  return [
    {
      name: 'codex_session_list',
      description:
        'List local Codex sessions on this machine (full thread id, title, cwd, model, running state, last update). ' +
        'Use it first to discover sessions for reading or parallel dispatch. Archived sessions are excluded unless includeArchived is true.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Case-insensitive substring filter over title, preview, cwd, model, and id.',
          },
          cwd: {
            type: 'string',
            description: 'Only return sessions whose working directory exactly matches this absolute path.',
          },
          includeArchived: {
            type: 'boolean',
            description: 'Include archived sessions (default false).',
          },
          limit: {
            type: 'integer',
            description: 'Maximum sessions to return (default 50, max 100).',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            sessions: { type: 'array', items: SUMMARY_ITEM_SCHEMA },
            truncated: { type: 'boolean' },
          },
          required: ['sessions'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(renderSessions(value?.sessions, value?.truncated))
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args, 'arguments')
          const limit = clampInt(input.limit, 1, 100, Math.min(50, config.maxSessions))
          const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : ''
          const fetchLimit = query.length > 0 ? config.maxSessions : limit
          let cwd
          if (input.cwd !== undefined) {
            if (typeof input.cwd !== 'string' || input.cwd.trim() === '') throw badRequest('cwd must be a non-empty string')
            cwd = path.resolve(expandHome(input.cwd.trim()))
          }
          const includeArchived = input.includeArchived === true
          await ensureStarted()
          let threads = []
          let truncated = false
          if (includeArchived) {
            const [active, archived] = await Promise.all([
              manager.listThreads({ limit: fetchLimit, archived: false, ...(cwd ? { cwd } : {}) }),
              manager.listThreads({ limit: fetchLimit, archived: true, ...(cwd ? { cwd } : {}) }),
            ])
            threads = [...(active?.threads ?? []), ...(archived?.threads ?? [])]
            truncated = Boolean(active?.nextCursor || archived?.nextCursor)
          } else {
            const listed = await manager.listThreads({ limit: fetchLimit, archived: false, ...(cwd ? { cwd } : {}) })
            threads = listed?.threads ?? []
            truncated = Boolean(listed?.nextCursor)
          }
          if (query.length > 0) {
            threads = threads.filter((session) => {
              const haystack = [
                session.id,
                session.name,
                session.preview,
                session.cwd,
                session.model,
                session.modelProvider,
              ].filter(Boolean).join(' ').toLowerCase()
              return haystack.includes(query)
            })
          }
          threads = [...threads].sort((a, b) => Number(b?.updatedAt || 0) - Number(a?.updatedAt || 0))
          if (threads.length > limit) {
            threads = threads.slice(0, limit)
            truncated = true
          }
          return jsonSafe({ sessions: threads, truncated })
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },

    {
      name: 'codex_session_read',
      description:
        'Read a Codex session: recent turns, normalized items, current live output while a turn is running, and any pending ' +
        'approval prompts. Returns a bounded transcript for the model. Pending approvals can only be answered by the user in the ' +
        'DSH "Codex sessions" page; do not try to approve them. User and agent messages are never dropped; older process items ' +
        'may be omitted by default. Set full=true (and optionally turns) when you need every item. Use after sending or waiting to inspect results.',
      parameters: {
        type: 'object',
        properties: {
          threadId: {
            type: 'string',
            description: 'Full Codex thread id from codex_session_list.',
          },
          turns: {
            type: 'integer',
            description: 'Recent turns to read (default 20, max 100).',
          },
          maxChars: {
            type: 'integer',
            description: 'Transcript character budget (default 16000, min 1000, max 100000). The tail is kept when over budget.',
          },
          full: {
            type: 'boolean',
            description: 'Return all items for the requested turns (up to 5000) instead of trimming older process items.',
          },
        },
        required: ['threadId'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            thread: SUMMARY_ITEM_SCHEMA,
            turns: { type: 'array', items: SUMMARY_ITEM_SCHEMA },
            transcript: { type: 'string' },
            pendingApprovals: { type: 'array', items: APPROVAL_SCHEMA },
            truncated: { type: 'boolean' },
          },
          required: ['thread', 'turns', 'transcript', 'pendingApprovals'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(value?.transcript || '(empty transcript)')
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args, 'arguments')
          const threadId = parseThreadId(input.threadId)
          const full = input.full === true
          const turns = clampInt(input.turns, 1, 100, full ? 100 : config.readTurns)
          const maxChars = clampInt(input.maxChars, 1000, 100_000, 16_000)
          await ensureStarted()
          const detail = await manager.readThread(threadId, { turns, full })
          const pendingApprovals = detail?.pendingApprovals ?? manager.getPendingApprovals?.(threadId) ?? []
          const transcript = formatTranscript({ ...detail, pendingApprovals }, maxChars)
          const value = jsonSafe({
            thread: detail?.thread ?? { id: threadId },
            turns: detail?.turns ?? [],
            transcript,
            pendingApprovals,
            truncated: transcript.length >= maxChars || Boolean(detail?.truncated),
          })
          if (exec?.signal?.aborted) throw abortError()
          return value
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },

    {
      name: 'codex_session_send',
      description:
        'Send instructions to one or more existing local Codex sessions. All targets are dispatched concurrently, so the ' +
        'sessions run in parallel. Use targets=[{threadId, text}] for one or many sessions; mode "auto" steers an already-running ' +
        'turn and otherwise starts a new turn. Set waitMs > 0 to wait up to that long for each target turn and receive its state and ' +
        'latest Codex reply. For cooperation, give each session a self-contained brief, then read results and send follow-ups. ' +
        'Approval prompts are answered only by the user in the DSH "Codex sessions" page, never by this tool.',
      parameters: {
        type: 'object',
        properties: {
          targets: {
            type: 'array',
            description: 'One or more {threadId, text} targets; threadIds must be unique. All are sent concurrently.',
            items: {
              type: 'object',
              properties: {
                threadId: { type: 'string', description: 'Full Codex thread id from codex_session_list.' },
                text: { type: 'string', description: 'Message or instruction for this session.' },
              },
              required: ['threadId', 'text'],
              additionalProperties: false,
            },
          },
          mode: {
            type: 'string',
            enum: ['auto', 'steer', 'new-turn'],
            description: 'auto (default) steers a running turn, otherwise creates a new turn; steer requires an active turn; new-turn always starts a fresh turn.',
          },
          waitMs: {
            type: 'integer',
            description: 'Wait up to this many milliseconds for each target turn to finish after sending (0 = return immediately, max 180000).',
          },
        },
        required: ['targets'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            results: { type: 'array', items: SUMMARY_ITEM_SCHEMA },
            waited: { type: 'boolean' },
          },
          required: ['results', 'waited'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(renderSendResults(value || {}))
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args, 'arguments')
          const targets = parseTargets(input.targets, MAX_TOOL_TARGETS)
          const mode = parseMode(input.mode)
          const waitMs = parseWaitMs(input.waitMs, 0)
          await ensureStarted()
          const results = await sendMany(manager, targets, mode)
          const waited = waitMs > 0
          if (waited) {
            await Promise.all(results.map(async (result) => {
              if (!result.ok) return
              const wait = await waitForThread(
                manager,
                result.threadId,
                { timeoutMs: waitMs, turnId: result.turnId ?? null },
                exec?.signal,
              )
              Object.assign(result, {
                state: wait.state ?? null,
                activeTurnId: wait.activeTurnId ?? null,
                completed: wait.completed ?? false,
                timedOut: wait.timedOut ?? false,
                lastAgentMessage: typeof wait.lastAgentMessage === 'string' ? wait.lastAgentMessage : '',
                pendingApprovals: Array.isArray(wait.pendingApprovals) ? wait.pendingApprovals : [],
              })
              if (wait.error?.message) {
                result.waitError = { code: wait.error.code || 'codex_error', message: wait.error.message }
              }
            }))
          }
          if (exec?.signal?.aborted) throw abortError()
          return jsonSafe({ results, waited })
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },

    {
      name: 'codex_session_start',
      description:
        'Start a new local Codex session in a chosen working directory and send the first message. Returns the new thread id; use ' +
        'waitMs > 0 to wait for the first turn and get its latest reply. Relative cwd resolves against the calling DSH session workspace ' +
        'when available, otherwise the plugin default. Use codex_session_list to see sessions you started.',
      parameters: {
        type: 'object',
        properties: {
          cwd: {
            type: 'string',
            description: 'Absolute path, or a path relative to the calling DSH session workspace / plugin default.',
          },
          text: {
            type: 'string',
            description: 'First message for the new Codex session.',
          },
          waitMs: {
            type: 'integer',
            description: 'Wait up to this many milliseconds for the first turn (0 = return immediately, max 180000).',
          },
        },
        required: ['cwd', 'text'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            threadId: { type: 'string' },
            turnId: { type: 'string' },
            mode: { type: 'string' },
            state: { type: 'string' },
            completed: { type: 'boolean' },
            timedOut: { type: 'boolean' },
            activeTurnId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            lastAgentMessage: { type: 'string' },
            pendingApprovals: { type: 'array', items: APPROVAL_SCHEMA },
            error: SUMMARY_ITEM_SCHEMA,
          },
          required: ['threadId', 'turnId'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(renderThreadResult({
            threadId: value.threadId,
            turnId: value.turnId,
            state: value.state,
            completed: value.completed,
            timedOut: value.timedOut,
            activeTurnId: value.activeTurnId,
            lastAgentMessage: value.lastAgentMessage,
            pendingApprovals: value.pendingApprovals,
            error: value.error,
          }))
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args, 'arguments')
          const baseCwd = sessionCwdOf(ctx, exec) ?? defaultCwd
          const cwd = await resolveStartCwd(input.cwd, baseCwd)
          const text = parseText(input.text)
          const waitMs = parseWaitMs(input.waitMs, 0)
          await ensureStarted()
          const started = await manager.startThread({ cwd, text })
          const result = jsonSafe({
            threadId: started.threadId,
            turnId: started.turnId,
            mode: started.mode ?? 'new-turn',
            state: 'running',
            activeTurnId: started.turnId ?? null,
            completed: false,
            timedOut: false,
          })
          if (waitMs > 0) {
            const wait = await waitForThread(
              manager,
              result.threadId,
              { timeoutMs: waitMs, turnId: result.turnId ?? null },
              exec?.signal,
            )
            result.state = wait.state ?? result.state
            result.activeTurnId = wait.activeTurnId ?? null
            result.completed = wait.completed ?? false
            result.timedOut = wait.timedOut ?? false
            result.lastAgentMessage = typeof wait.lastAgentMessage === 'string' ? wait.lastAgentMessage : ''
            result.pendingApprovals = Array.isArray(wait.pendingApprovals) ? wait.pendingApprovals : []
            if (wait.error?.message) result.error = { code: wait.error.code || 'codex_error', message: wait.error.message }
          }
          if (exec?.signal?.aborted) throw abortError()
          return result
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },

    {
      name: 'codex_session_wait',
      description:
        'Wait until one or more Codex sessions finish their current turns (or until timeout), then return each session state, active ' +
        'turn, pending approvals, and latest final Codex reply. Does not send anything. Use it after codex_session_send with waitMs=0 ' +
        'to collect parallel results.',
      parameters: {
        type: 'object',
        properties: {
          threadIds: {
            type: 'array',
            description: 'Full thread ids to wait for (1-20).',
            items: { type: 'string' },
          },
          timeoutMs: {
            type: 'integer',
            description: 'Maximum wait per thread in milliseconds (default 60000, max 180000).',
          },
        },
        required: ['threadIds'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            timedOut: { type: 'boolean' },
            threads: { type: 'array', items: SUMMARY_ITEM_SCHEMA },
          },
          required: ['timedOut', 'threads'],
          additionalProperties: true,
        },
        render(_args, value) {
          const threads = Array.isArray(value?.threads) ? value.threads : []
          if (threads.length === 0) return textBlock('No Codex sessions to wait for.')
          const lines = [`Waited for ${threads.length} Codex session(s)${value.timedOut ? '; at least one timed out' : '; all settled'}.`]
          for (const thread of threads) {
            lines.push(`- ${thread.threadId}: state=${thread.state || 'unknown'}${thread.timedOut ? ' timedOut=true' : ''}${thread.completed ? ' completed=true' : ''}`)
            if (thread.error?.message) lines.push(`  error: ${thread.error.message}`)
            if (thread.pendingApprovals?.length) lines.push(`  pending approval: ${thread.pendingApprovals.length} (user must decide in the Codex sessions page)`)
            if (thread.lastAgentMessage) lines.push(`  latest Codex reply:\n${truncateMiddle(thread.lastAgentMessage, 2500)}`)
          }
          return textBlock(lines.join('\n'))
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args, 'arguments')
          if (!Array.isArray(input.threadIds) || input.threadIds.length === 0) {
            throw badRequest('threadIds must be a non-empty array')
          }
          if (input.threadIds.length > MAX_TOOL_TARGETS) {
            throw badRequest(`threadIds has too many entries (limit ${MAX_TOOL_TARGETS})`)
          }
          const threadIds = input.threadIds.map((id, index) => parseThreadId(id, `threadIds[${index}]`))
          if (new Set(threadIds).size !== threadIds.length) throw badRequest('threadIds must be unique')
          const timeoutMs = clampInt(input.timeoutMs, 1000, MAX_WAIT_MS, 60_000)
          await ensureStarted()
          const threads = await Promise.all(threadIds.map(async (threadId) => {
            const wait = await waitForThread(manager, threadId, { timeoutMs }, exec?.signal)
            return jsonSafe({
              threadId,
              state: wait.state ?? 'unknown',
              activeTurnId: wait.activeTurnId ?? null,
              completed: wait.completed ?? false,
              timedOut: wait.timedOut ?? false,
              error: wait.error ?? null,
              lastAgentMessage: typeof wait.lastAgentMessage === 'string' ? wait.lastAgentMessage : '',
              pendingApprovals: Array.isArray(wait.pendingApprovals) ? wait.pendingApprovals : [],
            })
          }))
          if (exec?.signal?.aborted) throw abortError()
          return jsonSafe({ timedOut: threads.some((thread) => thread.timedOut), threads })
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },

    {
      name: 'codex_session_interrupt',
      description:
        'Interrupt the currently running turn of a local Codex session. Use when a session is stuck or its direction should stop. ' +
        'Returns whether a running turn was interrupted.',
      parameters: {
        type: 'object',
        properties: {
          threadId: {
            type: 'string',
            description: 'Full Codex thread id from codex_session_list.',
          },
        },
        required: ['threadId'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            threadId: { type: 'string' },
            turnId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            interrupted: { type: 'boolean' },
          },
          required: ['threadId', 'interrupted'],
          additionalProperties: true,
        },
        render(_args, value) {
          return textBlock(value?.interrupted
            ? `Interrupted turn ${value.turnId || '?'} in Codex session ${value.threadId}.`
            : `No running turn to interrupt in Codex session ${value?.threadId || '?'}.`)
        },
      },
      async execute(args, exec) {
        try {
          const input = requireObject(args, 'arguments')
          const threadId = parseThreadId(input.threadId)
          await ensureStarted()
          const result = await manager.interrupt(threadId)
          if (exec?.signal?.aborted) throw abortError()
          return jsonSafe({
            threadId,
            turnId: result?.turnId ?? null,
            interrupted: Boolean(result?.interrupted),
          })
        } catch (error) {
          throw toolFailure(error)
        }
      },
    },
  ]
}

/* --------------------------------------------------------------------------
 * Plugin entry
 * ------------------------------------------------------------------------ */

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const manager = new CodexSessionManager({
    codexPath: config.codexPath,
    requestTimeoutMs: config.requestTimeoutMs,
    maxSessions: config.maxSessions,
    readTurns: config.readTurns,
  })
  const ensureStarted = createStarter(manager)
  const warnings = []
  const noteWarning = (message) => {
    const text = oneLine(message, 500)
    if (!text || warnings.includes(text)) return
    warnings.push(text)
    if (warnings.length > 5) warnings.shift()
  }
  manager.on('transportWarning', (event) => {
    noteWarning(event && typeof event === 'object' ? event.message : event)
  })
  manager.on('transportError', (error) => {
    noteWarning(error && typeof error === 'object' ? error.message : error)
  })
  const deps = { manager, ensureStarted, config, ctx, warnings }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: createApiHandler(deps),
    }),
    'codex-sessions: HTTP API',
  )

  for (const definition of createToolDefinitions(deps)) {
    ctx.effect(
      () => ctx.tools.register(definition),
      `codex-sessions: ${definition.name}`,
    )
  }

  ctx.effect(
    () => () => {
      try {
        Promise.resolve(manager.dispose()).catch(() => {})
      } catch {
        // Dispose is best effort; the Host is shutting the fiber down.
      }
    },
    'codex-sessions: dispose Codex app-server',
  )
}
