/**
 * CodexSessionManager — standalone, dependency-free client for the local Codex
 * app-server protocol (JSON-RPC 2.0).
 *
 * Transport strategy (daemon first, stdio fallback):
 *   1. Try the shared Codex daemon at
 *      `<codexHome>/app-server-control/app-server-control.sock`, which speaks
 *      WebSocket over a Unix domain socket. This is the live app-server used
 *      by the Codex TUI/IDE, so active sessions keep their writer and can be
 *      inspected/steered from here.
 *   2. If the socket is missing or fails to connect/initialize, spawn
 *      `codex app-server --listen stdio://` and use newline-delimited JSON on
 *      stdin/stdout.
 *
 * The manager intentionally imports no DSH or third-party packages so it can
 * be unit-tested with `node --test` and reused outside the Host.
 *
 * Events (all optional for consumers; the Host polls state over HTTP):
 *   'ready'            ({ transport })             after initialize handshake
 *   'notification'     (method, params, raw)       every server notification
 *   'approval'         (ApprovalView)              new pending approval
 *   'approvalResolved' ({ requestId, threadId, decision })  resolved/cleared
 *   'thread'           (SessionSummary)            thread summary changed
 *   'turn'             (threadId, TurnView)        turn started/completed
 *   'item'             (threadId, TurnView, ItemView) item started/completed
 *   'threads'          ({ threads, nextCursor })   listThreads result
 *   'unsupportedRequest' ({ method })              rejected server request
 *   'transportWarning' ({ message })               daemon unavailable → stdio
 *   'transportError'   (Error)                     transport-level failure
 *   'stderr'           (string tail)               stdio child stderr, bounded
 *   'close'            ('daemon' | 'stdio')        transport closed
 *   'exit'             (code, signal)              stdio child exited
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

import { WsUnixClient } from './ws-unix-client.js'

export const CLIENT_INFO = Object.freeze({
  name: 'dsh-codex-sessions',
  title: 'DSH Codex sessions',
  version: '0.1.0',
})

// Live-item retention and legacy item-page cap. Keep this at 100 for backward
// compatibility with the protocol probes; readThread uses its own, larger
// display budget below.
export const MAX_ITEMS = 100
/** Default item budget for one readThread response (protected items are never dropped). */
export const DEFAULT_READ_ITEMS = 300
/** Item budget when the caller explicitly asks for the full transcript. */
export const FULL_READ_ITEMS = 5000
export const MAX_AGENT_TEXT = 8000
export const MAX_USER_TEXT = 8000
export const MAX_REASONING = 4000
export const MAX_COMMAND = 2000
export const MAX_OUTPUT = 8000
export const MAX_TOOL_PAYLOAD = 4000
export const MAX_ITEM_SUMMARY = 1000
export const MAX_PREVIEW = 500
export const MAX_NAME = 300
export const MAX_APPROVAL_DETAIL = 2000
export const MAX_APPROVAL_PARAMS_BYTES = 12000
export const MAX_TURN_ITEMS = FULL_READ_ITEMS
export const MAX_LIVE_TURNS = 6
export const MAX_COMPLETED_TURNS = 30
export const LIVE_ACCUM_CAP = 32000
export const MAX_LIST_LIMIT = 100
export const MAX_WAIT_TIMEOUT_MS = 600000
export const DEFAULT_LIMIT = 50

/* --------------------------------------------------------------------------
 * Small generic helpers
 * ------------------------------------------------------------------------ */

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function makeError(message, code = 'codex_error', extra = {}) {
  const error = new Error(String(message))
  error.code = code
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) error[key] = value
  }
  return error
}

export function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * Bound a string, marking truncation. Keeps the start (most useful for
 * messages/commands/reasoning).
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
export function clampText(value, max) {
  const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  if (!Number.isFinite(max) || max <= 0) return ''
  if (text.length <= max) return text
  const suffix = '\n…[truncated]'
  if (max <= suffix.length + 8) return text.slice(0, Math.max(0, max - 1)) + '…'
  return text.slice(0, max - suffix.length) + suffix
}

/**
 * Keep the latest tail of a streamed string (used for live command output and
 * long streaming agent text so the newest progress stays visible).
 */
export function appendBoundedTail(existing, delta, max) {
  const combined = `${existing || ''}${delta || ''}`
  if (combined.length <= max) return combined
  return `…[truncated]\n${combined.slice(combined.length - max)}`
}

export function safeStringify(value) {
  const seen = new WeakSet()
  try {
    const text = JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') return val.toString()
      if (typeof val === 'function' || typeof val === 'symbol') return undefined
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[circular]'
        seen.add(val)
      }
      return val
    })
    if (typeof text === 'string') return text
  } catch { /* fall through */ }
  try { return String(value) } catch { return '' }
}

export function stringifyBounded(value, max = MAX_TOOL_PAYLOAD) {
  if (typeof value === 'string') return clampText(value, max)
  return clampText(safeStringify(value), max)
}

/**
 * Deep-clone JSON-like data while bounding strings, arrays, object keys and
 * depth. Returns a plain display-safe object; huge payloads collapse to
 * `{ truncated: true, preview }`.
 * @param {unknown} value
 * @param {{maxString?: number, maxArray?: number, maxKeys?: number, maxDepth?: number, maxBytes?: number}} [options]
 */
export function boundJsonValue(value, options = {}) {
  const maxString = options.maxString ?? 2000
  const maxArray = options.maxArray ?? 20
  const maxKeys = options.maxKeys ?? 30
  const maxDepth = options.maxDepth ?? 4
  const maxBytes = options.maxBytes ?? MAX_APPROVAL_PARAMS_BYTES
  const seen = new WeakSet()
  const walk = (val, depth) => {
    if (val === null || val === undefined) return null
    const type = typeof val
    if (type === 'string') return clampText(val, maxString)
    if (type === 'number') return Number.isFinite(val) ? val : null
    if (type === 'boolean') return val
    if (type !== 'object') return null
    if (depth >= maxDepth) return clampText(safeStringify(val), Math.min(maxString, 1000))
    if (seen.has(val)) return '[circular]'
    seen.add(val)
    let out
    if (Array.isArray(val)) {
      out = val.slice(0, maxArray).map((entry) => walk(entry, depth + 1))
      if (val.length > maxArray) out.push(`…(${val.length - maxArray} more)`)
    } else {
      out = {}
      const keys = Object.keys(val)
      for (const key of keys.slice(0, maxKeys)) out[key] = walk(val[key], depth + 1)
      if (keys.length > maxKeys) out['…'] = `${keys.length - maxKeys} more keys`
    }
    seen.delete(val)
    return out
  }
  const sanitized = walk(value, 0)
  const text = safeStringify(sanitized)
  if (text.length > maxBytes) {
    return { truncated: true, preview: clampText(text, maxBytes) }
  }
  return sanitized
}

function toNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function stringOrEmpty(value) {
  return typeof value === 'string' ? value : ''
}

function expandHome(raw) {
  const value = String(raw ?? '')
  if (value === '~') return os.homedir()
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2))
  return value
}

function normalizeThreadIdInput(threadId, label = 'threadId') {
  if (typeof threadId !== 'string' || threadId.trim().length === 0) {
    throw makeError(`${label} must be a non-empty string`, 'bad_request')
  }
  const id = threadId.trim()
  if (id.length > 256) throw makeError(`${label} is too long`, 'bad_request')
  return id
}

function normalizeTextInput(text, label = 'text') {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw makeError(`${label} must be a non-empty string`, 'bad_request')
  }
  return text
}

function normalizeModeInput(mode) {
  if (mode === undefined || mode === null || mode === '') return 'auto'
  if (mode === 'auto' || mode === 'steer' || mode === 'new-turn') return mode
  throw makeError('mode must be one of auto, steer, new-turn', 'bad_request')
}

function approvalKey(rawId) {
  return `${typeof rawId}:${String(rawId)}`
}

// A freshly created thread that has no user message yet is "not materialized":
// thread/resume returns "no rollout found" and thread/turns/list returns
// "... is not materialized yet". turn/start materializes it directly, so a
// failed resume on such a thread must not block sending the first message.
function isUnmaterializedThreadError(error) {
  const message = String(error?.message || '').toLowerCase()
  return message.includes('no rollout found')
    || message.includes('not materialized')
    || message.includes('before first user message')
}

/* --------------------------------------------------------------------------
 * Pure normalizers (unit-testable)
 * ------------------------------------------------------------------------ */

export function normalizeThreadStatus(status) {
  if (isRecord(status)) {
    switch (status.type) {
      case 'active': {
        const flags = Array.isArray(status.activeFlags)
          ? status.activeFlags.filter((flag) => typeof flag === 'string')
          : []
        return { type: 'active', activeFlags: flags }
      }
      case 'idle':
        return { type: 'idle' }
      case 'systemError':
        return { type: 'systemError' }
      case 'notLoaded':
      default:
        return { type: 'notLoaded' }
    }
  }
  if (status === 'active' || status === 'idle' || status === 'systemError') {
    return status === 'active' ? { type: 'active', activeFlags: [] } : { type: status }
  }
  return { type: 'notLoaded' }
}

export function stateForThreadStatus(status) {
  const type = isRecord(status) ? status.type : status
  if (type === 'active') return 'running'
  if (type === 'idle') return 'idle'
  if (type === 'systemError') return 'error'
  return 'not_loaded'
}

function normalizeSource(source) {
  if (typeof source === 'string') return source
  if (isRecord(source)) {
    if (typeof source.custom === 'string') return source.custom
    if (source.subAgent !== undefined) return 'subAgent'
  }
  return null
}

/**
 * Normalize a Codex `Thread` wire object into the contract `SessionSummary`.
 * @param {Record<string, any>} thread
 * @param {{activeTurnId?: string|null, loaded?: boolean, status?: any}} [options]
 */
export function normalizeThread(thread, options = {}) {
  const t = isRecord(thread) ? thread : {}
  const status = normalizeThreadStatus(options.status ?? t.status)
  const state = stateForThreadStatus(status)
  const loaded = typeof options.loaded === 'boolean' ? options.loaded : status.type !== 'notLoaded'
  const running = status.type === 'active'
  const activeTurnId = running
    ? (typeof options.activeTurnId === 'string' && options.activeTurnId ? options.activeTurnId : null)
    : null
  return {
    id: typeof t.id === 'string' ? t.id : t.id != null ? String(t.id) : '',
    name: typeof t.name === 'string' ? clampText(t.name, MAX_NAME) : null,
    preview: typeof t.preview === 'string' ? clampText(t.preview, MAX_PREVIEW) : '',
    cwd: typeof t.cwd === 'string' ? clampText(t.cwd, 1000) : '',
    model: typeof t.model === 'string' ? t.model : null,
    modelProvider: typeof t.modelProvider === 'string' ? t.modelProvider : null,
    state,
    status,
    loaded,
    running,
    activeTurnId,
    createdAt: toNumberOrNull(t.createdAt),
    updatedAt: toNumberOrNull(t.updatedAt),
    source: normalizeSource(t.source),
    parentThreadId: typeof t.parentThreadId === 'string' ? t.parentThreadId : null,
    gitBranch: isRecord(t.gitInfo) && typeof t.gitInfo.branch === 'string' ? t.gitInfo.branch : null,
    gitSha: isRecord(t.gitInfo) && typeof t.gitInfo.sha === 'string' ? t.gitInfo.sha : null,
  }
}

function emptySummary(threadId) {
  return {
    id: typeof threadId === 'string' ? threadId : '',
    name: null,
    preview: '',
    cwd: '',
    model: null,
    modelProvider: null,
    state: 'not_loaded',
    status: { type: 'notLoaded' },
    loaded: false,
    running: false,
    activeTurnId: null,
    createdAt: null,
    updatedAt: null,
    source: null,
    parentThreadId: null,
    gitBranch: null,
    gitSha: null,
  }
}

export function cloneSummary(summary) {
  const s = isRecord(summary) ? summary : emptySummary('')
  return {
    ...s,
    status: isRecord(s.status)
      ? { type: s.status.type === 'active' ? 'active' : s.status.type, ...(s.status.type === 'active' ? { activeFlags: Array.isArray(s.status.activeFlags) ? [...s.status.activeFlags] : [] } : {}) }
      : { type: 'notLoaded' },
  }
}

function cloneTurnView(turn) {
  const t = isRecord(turn) ? turn : {}
  return {
    id: typeof t.id === 'string' ? t.id : '',
    status: normalizeTurnStatus(t.status, t),
    startedAt: toNumberOrNull(t.startedAt),
    completedAt: toNumberOrNull(t.completedAt),
    error: turnError(t.error),
    items: Array.isArray(t.items) ? t.items.map((item) => cloneItemView(item)) : [],
  }
}

function cloneItemView(item) {
  if (!isRecord(item)) return { id: '', type: 'other', label: 'item', summary: '' }
  const copy = { ...item }
  if (Array.isArray(copy.changes)) copy.changes = copy.changes.map((c) => (isRecord(c) ? { ...c } : c))
  if (Array.isArray(copy.receiverThreadIds)) copy.receiverThreadIds = [...copy.receiverThreadIds]
  if (isRecord(copy.agentsStates)) copy.agentsStates = { ...copy.agentsStates }
  return copy
}

export function normalizeTurnStatus(rawStatus, rawTurn) {
  if (typeof rawStatus === 'string') {
    if (rawStatus === 'inProgress' || rawStatus === 'completed' || rawStatus === 'interrupted' || rawStatus === 'failed') {
      return rawStatus
    }
    if (rawStatus === 'in_progress') return 'inProgress'
  }
  if (isRecord(rawTurn) && rawTurn.completedAt !== undefined && rawTurn.completedAt !== null) return 'completed'
  return 'inProgress'
}

export function turnError(rawError) {
  if (rawError === undefined || rawError === null) return null
  if (typeof rawError === 'string') {
    const message = clampText(rawError, 1000)
    return message ? { message } : null
  }
  if (!isRecord(rawError)) return null
  let message = ''
  if (typeof rawError.message === 'string' && rawError.message) message = rawError.message
  else if (typeof rawError.codexErrorInfo === 'string' && rawError.codexErrorInfo) message = rawError.codexErrorInfo
  else if (isRecord(rawError.codexErrorInfo) && typeof rawError.codexErrorInfo.type === 'string') message = rawError.codexErrorInfo.type
  if (!message) message = 'Turn failed'
  return { message: clampText(message, 1000) }
}

function isTerminalItemStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'declined'
}

function normalizeChangeKind(kind) {
  if (typeof kind === 'string' && kind) return kind
  if (isRecord(kind)) {
    if (typeof kind.type === 'string' && kind.type) return kind.type
    if (kind.type !== undefined && kind.type !== null) return String(kind.type)
  }
  return 'update'
}

function userInputPartToText(part) {
  if (typeof part === 'string') return part
  if (!isRecord(part)) return ''
  switch (part.type) {
    case 'text':
      return typeof part.text === 'string' ? part.text : ''
    case 'localImage':
      return `[image: ${stringOrEmpty(part.path)}]`
    case 'image':
      return '[image]'
    case 'localAudio':
      return `[audio: ${stringOrEmpty(part.path)}]`
    case 'audio':
      return '[audio]'
    case 'skill':
    case 'mention':
      return `[${part.type}: ${stringOrEmpty(part.name || part.path)}]`
    default:
      if (typeof part.text === 'string') return part.text
      return ''
  }
}

function contentItemsToText(contentItems) {
  if (!Array.isArray(contentItems)) return ''
  const parts = []
  for (const entry of contentItems) {
    if (typeof entry === 'string') { parts.push(entry); continue }
    if (!isRecord(entry)) continue
    if (typeof entry.text === 'string') parts.push(entry.text)
    else if (typeof entry.type === 'string') parts.push(`[${entry.type}]`)
  }
  return parts.join('\n')
}

function summarizeOtherItem(raw) {
  const rawType = typeof raw.type === 'string' ? raw.type : 'unknown'
  switch (rawType) {
    case 'contextCompaction':
      return 'Context compacted'
    case 'hookPrompt': {
      if (Array.isArray(raw.fragments)) {
        const text = raw.fragments
          .map((fragment) => (isRecord(fragment) && typeof fragment.text === 'string' ? fragment.text : ''))
          .filter(Boolean)
          .join('\n')
        if (text) return clampText(text, MAX_ITEM_SUMMARY)
        return `Hook prompt (${raw.fragments.length} fragments)`
      }
      return 'Hook prompt'
    }
    case 'functionCallOutput':
      return clampText(`Tool output: ${stringifyBounded(raw.output, 900)}`, MAX_ITEM_SUMMARY)
    case 'subAgentActivity':
      return clampText([raw.kind, raw.agentPath, raw.agentThreadId].filter((v) => typeof v === 'string' && v).join(' · '), MAX_ITEM_SUMMARY)
    case 'imageView':
      return clampText(stringOrEmpty(raw.path), MAX_ITEM_SUMMARY)
    case 'sleep':
      return `Sleep ${raw.durationMs ?? '?'} ms`
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return clampText(typeof raw.review === 'string' ? raw.review : '', MAX_ITEM_SUMMARY)
    case 'imageGeneration':
      return clampText([raw.status, raw.savedPath, raw.revisedPrompt].filter((v) => typeof v === 'string' && v).join(' · '), MAX_ITEM_SUMMARY)
    default: {
      for (const key of ['text', 'summary', 'query', 'command', 'path', 'status']) {
        if (typeof raw[key] === 'string' && raw[key]) return clampText(raw[key], MAX_ITEM_SUMMARY)
      }
      return clampText(safeStringify(raw), MAX_ITEM_SUMMARY)
    }
  }
}

/**
 * Normalize a Codex `ThreadItem` (or `ThreadListItem`) into the contract
 * `ItemView`. Text, output and tool payloads are bounded.
 * @param {unknown} raw
 * @param {{live?: boolean}} [options]
 */
export function normalizeItem(raw, options = {}) {
  const live = options.live === true
  if (!isRecord(raw)) {
    return { id: '', type: 'other', label: 'item', summary: clampText(safeStringify(raw), MAX_ITEM_SUMMARY) }
  }
  const id = typeof raw.id === 'string' ? raw.id : raw.id != null ? String(raw.id) : ''
  const rawType = typeof raw.type === 'string' ? raw.type : 'unknown'
  switch (rawType) {
    case 'userMessage': {
      const content = Array.isArray(raw.content) ? raw.content : []
      const text = content.map(userInputPartToText).filter((part) => part.length > 0).join('\n')
      return {
        id,
        type: 'userMessage',
        text: clampText(text || (typeof raw.text === 'string' ? raw.text : ''), MAX_USER_TEXT),
      }
    }
    case 'agentMessage': {
      const out = {
        id,
        type: 'agentMessage',
        text: clampText(typeof raw.text === 'string' ? raw.text : '', MAX_AGENT_TEXT),
      }
      if (typeof raw.phase === 'string' && raw.phase) out.phase = raw.phase
      if (live || raw.live === true) out.live = true
      return out
    }
    case 'reasoning': {
      const summary = Array.isArray(raw.summary)
        ? raw.summary.filter((s) => typeof s === 'string').join('\n')
        : typeof raw.summary === 'string' ? raw.summary : ''
      const content = Array.isArray(raw.content)
        ? raw.content.filter((s) => typeof s === 'string').join('\n')
        : typeof raw.content === 'string' ? raw.content : ''
      return {
        id,
        type: 'reasoning',
        summary: clampText(summary, MAX_REASONING),
        content: clampText(content, MAX_REASONING),
      }
    }
    case 'commandExecution': {
      const out = {
        id,
        type: 'commandExecution',
        command: clampText(typeof raw.command === 'string' ? raw.command : '', MAX_COMMAND),
        cwd: clampText(typeof raw.cwd === 'string' ? raw.cwd : '', 1000),
        status: typeof raw.status === 'string' && raw.status ? raw.status : 'inProgress',
      }
      if (typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode)) out.exitCode = raw.exitCode
      const output = raw.aggregatedOutput !== undefined && raw.aggregatedOutput !== null ? raw.aggregatedOutput : raw.output
      if (typeof output === 'string' && output.length > 0) out.output = clampText(output, MAX_OUTPUT)
      if ((live || raw.live === true) && !isTerminalItemStatus(out.status)) out.live = true
      return out
    }
    case 'fileChange': {
      const changes = Array.isArray(raw.changes)
        ? raw.changes.slice(0, 50).map((change) => ({
            path: clampText(typeof change?.path === 'string' ? change.path : '', 1000),
            kind: normalizeChangeKind(change?.kind),
          }))
        : []
      return {
        id,
        type: 'fileChange',
        status: typeof raw.status === 'string' && raw.status ? raw.status : 'inProgress',
        changes,
      }
    }
    case 'mcpToolCall': {
      const out = {
        id,
        type: 'mcpToolCall',
        server: stringOrEmpty(raw.server),
        tool: stringOrEmpty(raw.tool),
        status: typeof raw.status === 'string' && raw.status ? raw.status : 'inProgress',
      }
      if (raw.arguments !== undefined && raw.arguments !== null) out.arguments = stringifyBounded(raw.arguments, MAX_TOOL_PAYLOAD)
      let result = raw.result
      if ((result === undefined || result === null) && raw.error !== undefined && raw.error !== null) result = { error: raw.error }
      if (result !== undefined && result !== null) out.result = stringifyBounded(result, MAX_TOOL_PAYLOAD)
      return out
    }
    case 'dynamicToolCall': {
      const out = {
        id,
        type: 'dynamicToolCall',
        tool: stringOrEmpty(raw.tool),
        status: typeof raw.status === 'string' && raw.status ? raw.status : 'inProgress',
      }
      if (raw.arguments !== undefined && raw.arguments !== null) out.arguments = stringifyBounded(raw.arguments, MAX_TOOL_PAYLOAD)
      let output = ''
      if (typeof raw.output === 'string') output = raw.output
      else if (Array.isArray(raw.contentItems)) output = contentItemsToText(raw.contentItems)
      else if (raw.success === false) output = 'Tool call failed'
      if (output) out.output = clampText(output, MAX_TOOL_PAYLOAD)
      return out
    }
    case 'webSearch':
      return { id, type: 'webSearch', query: clampText(typeof raw.query === 'string' ? raw.query : '', 2000) }
    case 'plan':
      return { id, type: 'plan', text: clampText(typeof raw.text === 'string' ? raw.text : '', MAX_AGENT_TEXT) }
    case 'collabAgentToolCall': {
      const out = {
        id,
        type: 'collabAgentToolCall',
        tool: stringOrEmpty(raw.tool),
        status: typeof raw.status === 'string' && raw.status ? raw.status : 'inProgress',
        receiverThreadIds: Array.isArray(raw.receiverThreadIds)
          ? raw.receiverThreadIds.filter((entry) => typeof entry === 'string')
          : [],
      }
      if (isRecord(raw.agentsStates)) {
        out.agentsStates = boundJsonValue(raw.agentsStates, { maxString: 500, maxKeys: 20, maxDepth: 3 })
      }
      return out
    }
    default:
      return {
        id,
        type: 'other',
        label: rawType,
        summary: summarizeOtherItem(raw),
      }
  }
}

function lastAgentTextFromItems(items) {
  if (!Array.isArray(items)) return null
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (isRecord(item) && item.type === 'agentMessage' && typeof item.text === 'string' && item.text.length > 0) {
      return clampText(item.text, MAX_AGENT_TEXT)
    }
  }
  return null
}

export function lastAgentTextFromTurn(turn) {
  if (!isRecord(turn)) return null
  if (Array.isArray(turn.items)) {
    const text = lastAgentTextFromItems(turn.items)
    if (text !== null) return text
  }
  return null
}

/**
 * Normalize a Codex `Turn` / `ThreadListTurn` into the contract `TurnView`.
 */
export function normalizeTurn(raw, options = {}) {
  const live = options.live === true
  if (!isRecord(raw)) {
    return { id: '', status: 'failed', startedAt: null, completedAt: null, error: { message: 'Malformed turn' }, items: [] }
  }
  const id = typeof raw.id === 'string' ? raw.id : raw.id != null ? String(raw.id) : ''
  // Keep every item here; trimTurnsToItemBudget() applies the display budget
  // while protecting user and agent messages. Slicing here would silently
  // drop the user prompt at the start of a long agentic turn.
  const rawItems = Array.isArray(raw.items) ? raw.items : []
  const items = rawItems.map((item) => normalizeItem(item, { live }))
  return {
    id,
    status: normalizeTurnStatus(raw.status, raw),
    startedAt: toNumberOrNull(raw.startedAt),
    completedAt: toNumberOrNull(raw.completedAt),
    error: turnError(raw.error),
    items,
  }
}

/**
 * Merge a live ItemView with its persisted counterpart. Live accumulations win
 * while streaming; persisted terminal content wins once an item is finished.
 */
export function mergeItemViews(live, persisted) {
  const l = isRecord(live) ? live : null
  const p = isRecord(persisted) ? persisted : null
  if (!l) return p ? cloneItemView(p) : null
  if (!p) return cloneItemView(l)
  const out = { ...p, ...l }
  for (const field of ['text', 'command', 'cwd', 'summary', 'content', 'label']) {
    if ((out[field] === undefined || out[field] === '') && p[field] !== undefined) out[field] = p[field]
  }
  if (out.type === 'agentMessage') {
    const liveText = typeof l.text === 'string' ? l.text : ''
    const persistedText = typeof p.text === 'string' ? p.text : ''
    if (persistedText.length > 0 && persistedText.length >= liveText.length) {
      out.text = persistedText
      delete out.live
    } else if (liveText) {
      out.text = liveText
    }
  }
  const persistedTerminal = p.status !== undefined && p.status !== 'inProgress'
  if (persistedTerminal) {
    if (out.status !== undefined) out.status = p.status
    if (out.type === 'commandExecution') {
      const liveOutput = typeof l.output === 'string' ? l.output : ''
      const persistedOutput = typeof p.output === 'string' ? p.output : ''
      if (liveOutput.length > persistedOutput.length) out.output = liveOutput
      else if (persistedOutput) out.output = persistedOutput
      else if (liveOutput) out.output = liveOutput
      delete out.live
    }
    if (out.type === 'agentMessage') {
      const liveText = typeof l.text === 'string' ? l.text : ''
      const persistedText = typeof p.text === 'string' ? p.text : ''
      out.text = liveText.length > persistedText.length ? liveText : persistedText
      delete out.live
    }
    if (out.type === 'fileChange' && (!Array.isArray(out.changes) || out.changes.length === 0) && Array.isArray(p.changes)) {
      out.changes = p.changes.map((c) => ({ ...c }))
    }
  } else if (l.live !== true && p.live === true) {
    out.live = true
  }
  if (out.type !== 'agentMessage' && out.type !== 'commandExecution') delete out.live
  return out
}

/**
 * Trim turns to a display budget without ever dropping user or agent messages.
 *
 * Every `userMessage` and `agentMessage` is protected: those carry what the
 * user sent and what Codex answered, so they are kept even when protected
 * items alone exceed the budget. The remaining budget is filled newest-first
 * with process items (reasoning, commands, tool calls, file changes, ...).
 * Each turn reports `totalItems` and `omittedItems` so the UI can offer an
 * explicit "load full transcript" action instead of failing silently.
 * @param {any[]} turns chronological turns
 * @param {number} [maxItems] display item budget (protected items may exceed it)
 * @returns {{turns: any[], trimmed: boolean}}
 */
export function trimTurnsToItemBudget(turns, maxItems = DEFAULT_READ_ITEMS) {
  const list = Array.isArray(turns) ? turns : []
  const budget = Math.max(0, maxItems)
  const protectedTypes = new Set(['userMessage', 'agentMessage'])
  const out = list.map((turn) => {
    const items = Array.isArray(turn.items) ? turn.items.slice() : []
    return {
      ...turn,
      items,
      totalItems: items.length,
      omittedItems: 0,
    }
  })
  const keep = out.map((turn) => turn.items.map((item) => protectedTypes.has(item?.type)))
  let protectedCount = 0
  for (const turnKeep of keep) {
    for (const kept of turnKeep) if (kept) protectedCount += 1
  }
  let processBudget = Math.max(0, budget - protectedCount)
  let trimmed = false
  // Fill remaining budget with the newest process items, newest turn first.
  for (let i = out.length - 1; i >= 0 && processBudget > 0; i -= 1) {
    const items = out[i].items
    for (let j = items.length - 1; j >= 0 && processBudget > 0; j -= 1) {
      if (keep[i][j]) continue
      keep[i][j] = true
      processBudget -= 1
    }
  }
  for (let i = 0; i < out.length; i += 1) {
    const items = out[i].items
    const keptItems = []
    for (let j = 0; j < items.length; j += 1) {
      if (keep[i][j]) keptItems.push(items[j])
    }
    out[i].items = keptItems
    out[i].omittedItems = items.length - keptItems.length
    out[i].totalItems = items.length
    if (out[i].omittedItems > 0) trimmed = true
  }
  return { turns: out, trimmed }
}

/* --------------------------------------------------------------------------
 * Approval helpers
 * ------------------------------------------------------------------------ */

const APPROVAL_KIND_BY_METHOD = Object.freeze({
  'item/commandExecution/requestApproval': 'command',
  'item/fileChange/requestApproval': 'fileChange',
  'item/permissions/requestApproval': 'permissions',
  'item/tool/requestUserInput': 'userInput',
  'mcpServer/elicitation/request': 'other',
  execCommandApproval: 'command',
  applyPatchApproval: 'fileChange',
})

// Approval requests that the UI can actually resolve through resolveApproval.
// Everything else (tool/user-input questions, MCP elicitation, dynamic tool
// calls, auth refresh, attestation) is rejected immediately with a JSON-RPC
// error so the Codex turn continues instead of hanging on an unanswerable
// prompt (README "Known limitations" documents this).
const RESOLVABLE_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'execCommandApproval',
  'applyPatchApproval',
])

export function approvalKindForMethod(method) {
  return typeof method === 'string' ? APPROVAL_KIND_BY_METHOD[method] ?? null : null
}

export function validateApprovalParams(method, params) {
  if (!isRecord(params)) return `Invalid params for ${method}`
  const kind = approvalKindForMethod(method)
  switch (kind) {
    case 'command':
      if (method === 'execCommandApproval') {
        if (typeof params.conversationId !== 'string' || !params.conversationId) return `Invalid params for ${method}: conversationId is required`
        if (!Array.isArray(params.command) && typeof params.command !== 'string') return `Invalid params for ${method}: command is required`
        return null
      }
      if (typeof params.threadId !== 'string' || !params.threadId) return `Invalid params for ${method}: threadId is required`
      return null
    case 'fileChange':
      if (method === 'applyPatchApproval') {
        if (typeof params.conversationId !== 'string' || !params.conversationId) return `Invalid params for ${method}: conversationId is required`
        return null
      }
      if (typeof params.threadId !== 'string' || !params.threadId) return `Invalid params for ${method}: threadId is required`
      return null
    case 'permissions':
      if (typeof params.threadId !== 'string' || !params.threadId) return `Invalid params for ${method}: threadId is required`
      return null
    case 'userInput':
      if (typeof params.threadId !== 'string' || !params.threadId) return `Invalid params for ${method}: threadId is required`
      if (!Array.isArray(params.questions)) return `Invalid params for ${method}: questions is required`
      return null
    case 'other':
      if (typeof params.mode !== 'string' && typeof params.message !== 'string') return `Invalid params for ${method}`
      return null
    default:
      return `Unsupported server request: ${method}`
  }
}

function summarizeFileChanges(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return ''
  return changes
    .slice(0, 10)
    .map((change) => `${change.kind || 'change'} ${change.path || '?'}`)
    .join('\n')
}

/**
 * Build the contract `ApprovalView`. `requestId` is always a string (the Host
 * API requires a string requestId); the raw number/string JSON-RPC id is kept
 * internally for the response.
 */
export function buildApprovalView(method, rawId, params, extra = {}) {
  const kind = approvalKindForMethod(method) ?? 'other'
  const p = isRecord(params) ? params : {}
  const threadId = stringOrEmpty(p.threadId ?? p.conversationId)
  const turnId = stringOrEmpty(p.turnId)
  const requestId = String(rawId)
  let title = 'Codex approval request'
  let detail = ''
  let boundedParams = {}

  switch (kind) {
    case 'command': {
      const command = Array.isArray(p.command)
        ? p.command.map((part) => (typeof part === 'string' ? part : safeStringify(part))).join(' ')
        : typeof p.command === 'string' ? p.command : ''
      const cwd = typeof p.cwd === 'string' ? p.cwd : ''
      const reason = typeof p.reason === 'string' ? p.reason : ''
      title = method === 'execCommandApproval' ? 'Approve command execution' : 'Approve command'
      detail = [
        command ? clampText(command, 1500) : '(command)',
        cwd ? `cwd: ${clampText(cwd, 300)}` : '',
        reason ? `reason: ${clampText(reason, 400)}` : '',
      ].filter(Boolean).join('\n')
      boundedParams = {
        kind: typeof p.kind === 'string' ? p.kind : 'command',
        threadId,
        turnId,
        itemId: typeof p.itemId === 'string' ? p.itemId : typeof p.callId === 'string' ? p.callId : null,
        approvalId: typeof p.approvalId === 'string' ? p.approvalId : null,
        command: clampText(command, MAX_COMMAND),
        cwd: clampText(cwd, 1000),
        reason: reason ? clampText(reason, 500) : null,
        availableDecisions: boundJsonValue(p.availableDecisions, { maxString: 200, maxArray: 10, maxDepth: 3 }),
        proposedExecpolicyAmendment: boundJsonValue(p.proposedExecpolicyAmendment, { maxString: 300, maxArray: 20, maxDepth: 3 }),
        commandActions: boundJsonValue(p.commandActions, { maxString: 500, maxArray: 10, maxDepth: 3 }),
      }
      break
    }
    case 'fileChange': {
      const reason = typeof p.reason === 'string' ? p.reason : ''
      const changes = Array.isArray(extra.changes)
        ? extra.changes.slice(0, 50).map((change) => ({ path: clampText(change?.path, 1000), kind: normalizeChangeKind(change?.kind) }))
        : []
      title = 'Approve file changes'
      detail = [
        changes.length > 0 ? summarizeFileChanges(changes) : '',
        reason ? `reason: ${clampText(reason, 600)}` : '',
        p.grantRoot ? `grant root: ${clampText(p.grantRoot, 300)}` : '',
      ].filter(Boolean).join('\n') || 'Codex wants to apply file changes.'
      boundedParams = {
        threadId,
        turnId,
        itemId: typeof p.itemId === 'string' ? p.itemId : typeof p.callId === 'string' ? p.callId : null,
        reason: reason ? clampText(reason, 500) : null,
        grantRoot: typeof p.grantRoot === 'string' ? clampText(p.grantRoot, 1000) : null,
        changes,
      }
      break
    }
    case 'permissions': {
      const reason = typeof p.reason === 'string' ? p.reason : ''
      title = 'Approve additional permissions'
      const permissions = boundJsonValue(p.permissions, { maxString: 1000, maxArray: 20, maxDepth: 4 })
      detail = [
        reason ? clampText(reason, 800) : '',
        clampText(safeStringify(permissions), 800),
      ].filter(Boolean).join('\n') || 'Codex is requesting additional permissions.'
      boundedParams = {
        threadId,
        turnId,
        itemId: typeof p.itemId === 'string' ? p.itemId : null,
        cwd: typeof p.cwd === 'string' ? clampText(p.cwd, 1000) : null,
        environmentId: typeof p.environmentId === 'string' ? p.environmentId : null,
        reason: reason ? clampText(reason, 500) : null,
        permissions,
      }
      break
    }
    case 'userInput': {
      const questions = Array.isArray(p.questions) ? p.questions : []
      const firstQuestion = questions.find((q) => isRecord(q) && typeof q.question === 'string')
      title = 'User input requested'
      detail = clampText(
        firstQuestion
          ? (typeof firstQuestion.header === 'string' && firstQuestion.header ? `${firstQuestion.header}: ` : '') + firstQuestion.question
          : 'Codex is asking a question.',
        800,
      )
      boundedParams = {
        threadId,
        turnId,
        itemId: typeof p.itemId === 'string' ? p.itemId : null,
        isBlocking: p.isBlocking === true,
        autoResolutionMs: toNumberOrNull(p.autoResolutionMs),
        questions: boundJsonValue(questions, { maxString: 500, maxArray: 10, maxDepth: 3 }),
      }
      break
    }
    case 'other':
    default: {
      title = `Codex request: ${method}`
      detail = clampText(
        typeof p.message === 'string' ? p.message : typeof p.title === 'string' ? p.title : typeof p.description === 'string' ? p.description : '',
        800,
      )
      boundedParams = boundJsonValue(p, { maxString: 1000, maxArray: 20, maxKeys: 30, maxDepth: 4 })
      break
    }
  }

  return {
    requestId,
    threadId,
    turnId,
    method,
    kind,
    title,
    detail: clampText(detail, MAX_APPROVAL_DETAIL),
    params: boundedParams,
  }
}

/**
 * Translate an `ApprovalView` decision into the JSON-RPC response for the
 * original server request. Returns `{ result }` or `{ error: { code, message } }`.
 */
export function buildApprovalResponse(method, params, decision) {
  const p = isRecord(params) ? params : {}
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision } }
    case 'execCommandApproval':
    case 'applyPatchApproval': {
      let wire
      if (decision === 'accept') wire = 'approved'
      else if (decision === 'acceptForSession') wire = 'approved_for_session'
      else if (decision === 'cancel') wire = 'abort'
      else wire = { denied: { rejection: 'Declined by user' } }
      return { result: { decision: wire } }
    }
    case 'item/permissions/requestApproval': {
      if (decision === 'accept' || decision === 'acceptForSession') {
        return {
          result: {
            permissions: boundJsonValue(p.permissions ?? {}, { maxString: 1000, maxArray: 20, maxDepth: 4 }),
            scope: decision === 'acceptForSession' ? 'session' : 'turn',
          },
        }
      }
      return { result: { permissions: {}, scope: 'turn' } }
    }
    case 'item/tool/requestUserInput':
      if (decision === 'accept' || decision === 'acceptForSession') return { result: { answers: {} } }
      return { error: { code: -32600, message: 'User declined to answer the Codex question' } }
    case 'mcpServer/elicitation/request': {
      const action = decision === 'accept' || decision === 'acceptForSession'
        ? 'accept'
        : decision === 'decline' ? 'decline' : 'cancel'
      return { result: { action, content: null } }
    }
    default:
      return { error: { code: -32601, message: `Unsupported server request: ${method}` } }
  }
}

export function makeRpcError(method, rpcError) {
  const rawMessage = isRecord(rpcError) && typeof rpcError.message === 'string' && rpcError.message
    ? rpcError.message
    : `Codex request failed: ${method}`
  const message = clampText(rawMessage, 1000)
  const lower = message.toLowerCase()
  let code = 'codex_error'
  let kind = 'rpc'
  if (lower.includes('already has an active writer')) {
    code = 'busy'; kind = 'active_writer'
  } else if (/already (?:has )?an? active turn|thread.*(?:locked|busy)|in use by another/.test(lower)) {
    code = 'busy'; kind = 'busy'
  } else if (lower.includes('not found') || lower.includes('no such thread')) {
    code = 'not_found'; kind = 'not_found'
  } else if (lower.includes('no active turn')) {
    code = 'bad_request'; kind = 'no_active_turn'
  } else if (lower.includes('expected active turn id')) {
    code = 'bad_request'; kind = 'turn_mismatch'
  }
  const error = makeError(message, code, { kind, method })
  if (isRecord(rpcError) && typeof rpcError.code === 'number') error.rpcCode = rpcError.code
  return error
}

/* --------------------------------------------------------------------------
 * Manager
 * ------------------------------------------------------------------------ */

export class CodexSessionManager extends EventEmitter {
  /**
   * @param {{
   *   codexPath?: string,
   *   requestTimeoutMs?: number,
   *   maxSessions?: number,
   *   readTurns?: number,
   *   env?: Record<string, string>,
   *   codexHome?: string,
   *   daemonSocketPath?: string,
   *   daemonConnectTimeoutMs?: number,
   *   transport?: 'auto'|'daemon'|'stdio',
   * }} [options]
   */
  constructor(options = {}) {
    super()
    const opts = isRecord(options) ? options : {}
    this.codexPath = typeof opts.codexPath === 'string' && opts.codexPath.trim() ? opts.codexPath.trim() : 'codex'
    this.requestTimeoutMs = clampInt(opts.requestTimeoutMs ?? 30000, 1, 300000, 30000)
    this.maxSessions = clampInt(opts.maxSessions ?? 100, 1, 500, 100)
    this.readTurns = clampInt(opts.readTurns ?? 20, 1, 100, 20)
    this.env = isRecord(opts.env) ? { ...opts.env } : null
    this.transportPreference = opts.transport === 'daemon' || opts.transport === 'stdio' ? opts.transport : 'auto'
    this.daemonConnectTimeoutMs = clampInt(opts.daemonConnectTimeoutMs ?? 3000, 100, 60000, 3000)

    const env = this.env ?? process.env
    const rawHome = typeof opts.codexHome === 'string' && opts.codexHome.trim()
      ? opts.codexHome.trim()
      : (env && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : path.join(os.homedir(), '.codex'))
    this.codexHome = path.resolve(expandHome(rawHome))
    this.daemonSocketPath = typeof opts.daemonSocketPath === 'string' && opts.daemonSocketPath.trim()
      ? opts.daemonSocketPath.trim()
      : path.join(this.codexHome, 'app-server-control', 'app-server-control.sock')

    this.transport = null // 'daemon' | 'stdio' after start()
    this._ready = false
    this._closing = false
    this._closed = false
    this._exitEmitted = false
    this._startPromise = null
    this._disposePromise = null
    this._transportKind = null
    this._ws = null
    this._child = null
    this._rl = null
    this._lastStderr = ''
    this._lastTransportError = null
    this._nextId = 1
    this._pending = new Map()
    this._waiters = new Set()
    this._threadLocks = new Map()
    this.threads = new Map()
    this.approvals = new Map()
    this._approvalSeq = 0
  }

  /* ---------------------------- lifecycle ------------------------------- */

  /**
   * Spawn/connect and perform the initialize/initialized handshake. Idempotent
   * while ready; safe to call concurrently.
   */
  async start() {
    if (this._ready && this._transportKind && !this._closed && !this._closing) return this
    if (this._startPromise) return this._startPromise
    this._startPromise = (async () => {
      if (this._closing) throw makeError('CodexSessionManager is closing', 'not_ready')
      await this._teardownTransport()
      this._closed = false
      this._exitEmitted = false
      this._lastTransportError = null
      this._lastStderr = ''

      let init = null
      if (this.transportPreference !== 'stdio') {
        const socketExists = this._socketExists()
        if (socketExists) {
          try {
            init = await this._startDaemon()
          } catch (error) {
            this._lastTransportError = error
            await this._teardownTransport()
            this.emit('transportWarning', { message: `Codex daemon unavailable (${error.message}); falling back to stdio app-server` })
            if (this.transportPreference === 'daemon') {
              throw makeError(`Codex daemon transport failed: ${error.message}`, error.code || 'not_ready', { cause: error })
            }
          }
        } else if (this.transportPreference === 'daemon') {
          throw makeError(`Codex daemon socket not found: ${this.daemonSocketPath}`, 'not_ready')
        }
      }
      if (!init) {
        try {
          init = await this._startStdio()
        } catch (error) {
          await this._teardownTransport()
          throw error
        }
      }
      this._ready = true
      this.emit('ready', {
        transport: this.transport,
        init: isRecord(init)
          ? {
              userAgent: typeof init.userAgent === 'string' ? init.userAgent : undefined,
              platformFamily: typeof init.platformFamily === 'string' ? init.platformFamily : undefined,
              platformOs: typeof init.platformOs === 'string' ? init.platformOs : undefined,
            }
          : null,
      })
      return this
    })()
    try {
      await this._startPromise
    } finally {
      this._startPromise = null
    }
    return this
  }

  /**
   * Shut down the transport (kill the stdio child / close the daemon socket),
   * reject pending RPC calls and pending waiters, clear timers and approvals.
   * For the shared daemon transport this only closes our WebSocket; the daemon
   * and its threads keep running.
   */
  async dispose() {
    if (this._disposePromise) return this._disposePromise
    this._disposePromise = (async () => {
      this._closing = true
      try {
        this._ready = false
        this._rejectAllPending(makeError('CodexSessionManager disposed', 'not_ready'))
        this._clearApprovals('disposed')
        this._wakeAllWaiters()
        await this._teardownTransport()
        for (const state of this.threads.values()) {
          state.subscribed = false
          state.loaded = false
          state.activeTurnId = null
          state.liveTurns.clear()
          state.summary.loaded = false
          state.summary.running = false
          state.summary.activeTurnId = null
          state.summary.state = 'not_loaded'
          state.summary.status = { type: 'notLoaded' }
        }
        this._closed = true
      } finally {
        this._closing = false
        this._disposePromise = null
      }
    })()
    return this._disposePromise
  }

  /**
   * @returns {{ready: boolean, codexPath: string, activeThreads: string[], pendingApprovals: any[]}}
   */
  getStatus() {
    const activeThreads = []
    for (const [threadId, state] of this.threads) {
      const liveActive = state.activeTurnId && this._liveTurn(state, state.activeTurnId)?.status === 'inProgress'
      if (state.summary?.running || state.activeTurnId || liveActive) activeThreads.push(threadId)
    }
    return {
      ready: Boolean(this._ready && this._transportKind && !this._closing && !this._closed),
      codexPath: this.codexPath,
      activeThreads,
      pendingApprovals: this.getPendingApprovals(),
    }
  }

  /* --------------------------- public API ------------------------------- */

  /**
   * @param {{limit?: number, cursor?: string, archived?: boolean, cwd?: string|string[]}} [options]
   * @returns {Promise<{threads: any[], nextCursor: string|null}>}
   */
  async listThreads(options = {}) {
    const opts = isRecord(options) ? options : {}
    await this._ensureReady()
    const archived = opts.archived === true
    const limit = clampInt(opts.limit ?? Math.min(DEFAULT_LIMIT, this.maxSessions), 1, Math.max(1, Math.min(this.maxSessions, MAX_LIST_LIMIT)), Math.min(DEFAULT_LIMIT, this.maxSessions))
    const params = { limit, archived }
    if (typeof opts.cursor === 'string' && opts.cursor) params.cursor = opts.cursor
    if (opts.cwd !== undefined && opts.cwd !== null && opts.cwd !== '') {
      if (typeof opts.cwd === 'string') params.cwd = opts.cwd
      else if (Array.isArray(opts.cwd) && opts.cwd.every((entry) => typeof entry === 'string')) params.cwd = opts.cwd
      else throw makeError('cwd must be a string or an array of strings', 'bad_request')
    }
    const result = await this._call('thread/list', params)
    const data = Array.isArray(result?.data) ? result.data : []
    const threads = []
    for (const raw of data) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) continue
      const state = this._stateFor(raw.id)
      this._applyThreadSnapshot(raw, state, { source: 'list' })
      threads.push(cloneSummary(state.summary))
    }
    this._pruneStates()
    const nextCursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null
    this.emit('threads', { threads: threads.map(cloneSummary), nextCursor })
    return { threads, nextCursor }
  }

  /**
   * Read recent turns (chronological) plus live output for an active turn.
   * @param {string} threadId
   * @param {{turns?: number}} [options]
   * @returns {Promise<{thread: any, turns: any[], pendingApprovals: any[], truncated: boolean}>}
   */
  async readThread(threadId, options = {}) {
    const id = normalizeThreadIdInput(threadId)
    const opts = isRecord(options) ? options : {}
    const requestedTurns = clampInt(opts.turns ?? this.readTurns, 1, 100, this.readTurns)
    await this._ensureReady()
    const state = this._stateFor(id)

    const readResult = await this._call('thread/read', { threadId: id, includeTurns: false })
    const threadWire = readResult?.thread
    if (!isRecord(threadWire)) throw makeError('Malformed thread/read response from Codex', 'codex_error')
    this._applyThreadSnapshot(threadWire, state, { source: 'read' })

    // Active threads may live in another Codex client (the daemon shares them).
    // Subscribing via thread/resume gives us the live notification stream; it is
    // best-effort here so a stdio writer-lock conflict never breaks reading.
    const appearsActive = state.summary.status?.type === 'active' || Boolean(state.activeTurnId)
    if (appearsActive && !state.subscribed) {
      const now = Date.now()
      if (now - (state.subscribeAttemptAt || 0) >= 4000) {
        state.subscribeAttemptAt = now
        await this._ensureSubscribed(id, state, { required: false })
      }
    }

    let rawTurns = []
    let turnsTruncated = false
    let usedSnapshotFallback = false
    try {
      const turnsResult = await this._call('thread/turns/list', {
        threadId: id,
        limit: requestedTurns,
        sortDirection: 'desc',
        itemsView: 'full',
      })
      rawTurns = Array.isArray(turnsResult?.data) ? turnsResult.data.slice().reverse() : []
      turnsTruncated = Boolean(turnsResult?.nextCursor)
    } catch (error) {
      if (error.code === 'not_found') throw error
      // Fallback for older servers: full history hydration (deprecated, bounded).
      const full = await this._call('thread/read', { threadId: id, includeTurns: true })
      const wireTurns = Array.isArray(full?.thread?.turns) ? full.thread.turns : []
      rawTurns = wireTurns.slice(-requestedTurns)
      turnsTruncated = wireTurns.length > requestedTurns
      usedSnapshotFallback = true
      if (isRecord(full?.thread)) this._applyThreadSnapshot(full.thread, state, { source: 'read-full' })
    }

    let turns = []
    for (const rawTurn of rawTurns) {
      let turn = normalizeTurn(rawTurn)
      const needsItems = isRecord(rawTurn) && rawTurn.itemsView !== undefined && rawTurn.itemsView !== 'full' && turn.id
      if (needsItems && !usedSnapshotFallback) {
        try {
          const items = await this._fetchItemsList(id, turn.id)
          if (items.length > 0) {
            turn = normalizeTurn({ ...rawTurn, items, itemsView: 'full' })
          }
        } catch (error) {
          if (error.code === 'not_found') throw error
          // Keep whatever partial items the turns page had.
        }
      }
      turns.push(turn)
    }

    turns = this._mergeLiveTurns(state, turns)
    this._noteTurns(state, turns, { fromRead: true })
    this._reconcileSummaryFromTurns(state, turns)

    const full = opts.full === true
    const itemBudget = full
      ? FULL_READ_ITEMS
      : clampInt(opts.maxItems ?? DEFAULT_READ_ITEMS, 1, FULL_READ_ITEMS, DEFAULT_READ_ITEMS)
    const budgeted = trimTurnsToItemBudget(turns, itemBudget)
    turns = budgeted.turns
    const truncated = turnsTruncated || budgeted.trimmed
    const summary = cloneSummary(state.summary)
    return {
      thread: summary,
      turns,
      pendingApprovals: this.getPendingApprovals(id),
      truncated,
    }
  }

  /**
   * Create a new Codex thread in `cwd` and start its first turn.
   * @param {{cwd?: string, text: string}} input
   * @returns {Promise<{threadId: string, turnId: string, mode: 'new-turn', status: 'inProgress'}>}
   */
  async startThread(input = {}) {
    const opts = isRecord(input) ? input : {}
    const text = normalizeTextInput(opts.text, 'text')
    let cwd
    if (opts.cwd !== undefined && opts.cwd !== null && opts.cwd !== '') {
      if (typeof opts.cwd !== 'string' || opts.cwd.trim().length === 0) {
        throw makeError('cwd must be a non-empty string', 'bad_request')
      }
      cwd = opts.cwd.trim()
    }
    await this._ensureReady()
    const params = {}
    if (cwd) params.cwd = cwd
    const startResult = await this._call('thread/start', params)
    const threadWire = startResult?.thread
    if (!isRecord(threadWire) || typeof threadWire.id !== 'string' || !threadWire.id) {
      throw makeError('Malformed thread/start response from Codex', 'codex_error')
    }
    const state = this._stateFor(threadWire.id)
    this._applyThreadSnapshot(threadWire, state, { source: 'start' })
    state.subscribed = true
    state.loaded = true
    state.subscribeAttemptAt = Date.now()
    const started = await this._startTurnOnThread(threadWire.id, state, text)
    return { threadId: threadWire.id, turnId: started.turnId, mode: 'new-turn', status: 'inProgress' }
  }

  /**
   * Send a message to a thread.
   *  - auto: steer the active turn when the thread has one; otherwise resume +
   *    start a new turn.
   *  - steer: require an active turn and append to it.
   *  - new-turn: resume (when cold) + turn/start.
   * @param {string} threadId
   * @param {string} text
   * @param {{mode?: 'auto'|'steer'|'new-turn'}} [options]
   */
  async sendMessage(threadId, text, options = {}) {
    const id = normalizeThreadIdInput(threadId)
    const body = normalizeTextInput(text, 'text')
    const mode = normalizeModeInput(isRecord(options) ? options.mode : undefined)
    await this._ensureReady()
    return this._withThreadLock(id, async () => {
      const state = this._stateFor(id)
      if (mode !== 'new-turn') {
        let activeTurnId = await this._determineActiveTurn(id, state, { forSteer: mode === 'steer' })
        if (activeTurnId && !state.subscribed) {
          // Steer requires the thread to be loaded on our connection/process.
          await this._ensureSubscribed(id, state, { required: true })
          activeTurnId = state.activeTurnId || activeTurnId
        }
        if (activeTurnId) {
          try {
            const steered = await this._steerActiveTurn(id, state, activeTurnId, body)
            return { threadId: id, turnId: steered.turnId, mode: 'steer', status: 'inProgress' }
          } catch (error) {
            if (mode === 'auto' && (error.kind === 'no_active_turn' || /no active turn/i.test(error.message || ''))) {
              state.activeTurnId = null
              state.summary.running = false
              state.summary.state = 'idle'
              if (state.summary.status?.type === 'active') state.summary.status = { type: 'idle' }
              state.summary.activeTurnId = null
              const started = await this._startTurnOnThread(id, state, body)
              return { threadId: id, turnId: started.turnId, mode: 'new-turn', status: 'inProgress' }
            }
            throw error
          }
        }
        if (mode === 'steer') {
          throw makeError(`No active turn to steer on thread ${id}`, 'bad_request', { kind: 'no_active_turn' })
        }
      }
      const started = await this._startTurnOnThread(id, state, body)
      return { threadId: id, turnId: started.turnId, mode: 'new-turn', status: 'inProgress' }
    })
  }

  /**
   * Send messages to multiple threads concurrently. Per-target failures do not
   * reject the batch.
   * @param {{threadId: string, text: string}[]} targets
   * @param {{mode?: 'auto'|'steer'|'new-turn'}} [options]
   * @returns {Promise<Array<{threadId: string, ok: boolean, mode?: string, turnId?: string, status?: string, error?: {code: string, message: string}}>>}
   */
  async sendMany(targets, options = {}) {
    if (!Array.isArray(targets)) throw makeError('targets must be an array', 'bad_request')
    const mode = normalizeModeInput(isRecord(options) ? options.mode : undefined)
    await this._ensureReady()
    return Promise.all(targets.map(async (target) => {
      const threadId = isRecord(target) && typeof target.threadId === 'string' ? target.threadId.trim() : ''
      try {
        if (!isRecord(target)) throw makeError('target must be an object', 'bad_request')
        if (!threadId) throw makeError('threadId must be a non-empty string', 'bad_request')
        const value = await this.sendMessage(threadId, target.text, { mode })
        return {
          threadId,
          ok: true,
          mode: value.mode,
          turnId: value.turnId,
          status: value.status,
        }
      } catch (error) {
        const code = typeof error?.code === 'string' && error.code ? error.code : 'codex_error'
        return {
          threadId: threadId || (isRecord(target) && typeof target.threadId === 'string' ? target.threadId : ''),
          ok: false,
          error: { code, message: clampText(error?.message || String(error), 1000) },
        }
      }
    }))
  }

  /**
   * Wait until the thread has no active turn (or until `turnId` completes).
   * Does not start anything.
   * @param {string} threadId
   * @param {{timeoutMs?: number, turnId?: string|null}} [options]
   * @returns {Promise<{threadId: string, state: string, activeTurnId: string|null, completed: boolean, timedOut: boolean, error: {code: string, message: string}|null, lastAgentMessage: string, pendingApprovals: any[]}>}
   */
  async waitForThread(threadId, options = {}) {
    const id = normalizeThreadIdInput(threadId)
    const opts = isRecord(options) ? options : {}
    let turnId = null
    if (opts.turnId !== undefined && opts.turnId !== null && opts.turnId !== '') {
      if (typeof opts.turnId !== 'string' || opts.turnId.trim().length === 0) {
        throw makeError('turnId must be a non-empty string', 'bad_request')
      }
      turnId = opts.turnId.trim()
    }
    const timeoutMs = clampInt(opts.timeoutMs ?? 60000, 0, MAX_WAIT_TIMEOUT_MS, 60000)
    await this._ensureReady()
    const state = this._stateFor(id)
    const deadline = Date.now() + timeoutMs
    let nextRefreshAt = 0
    let lastRefreshAt = 0
    let refreshed = false

    for (;;) {
      if (this._closing || this._closed || !this._ready) {
        throw makeError('Codex app-server is not ready', 'not_ready')
      }
      const effectiveTurnId = turnId || this._waitTargetTurnId(state)
      const evaluation = this._evaluateWait(state, effectiveTurnId)
      if (evaluation.done) {
        // Without an explicit turn id the cached state may already look idle
        // while a very fast turn (or a turn started by another Codex client)
        // just finished and its final message is only in the persisted turns.
        // Refresh before reporting done so lastAgentMessage is current; when
        // this manager just started a turn that has not been persisted yet,
        // allow a short grace window instead of returning an empty reply.
        if (!turnId) {
          const startAt = Number(state.lastStartedAt) || 0
          const startedId = state.lastStartedTurnId
          const terminal = startedId ? state.completedTurns.get(startedId) : null
          const awaitingReply = Boolean(startedId) && state.lastAgentMessageTurnId !== startedId && !terminal
          if (!refreshed || (awaitingReply && Date.now() < startAt + 5000)) {
            if (refreshed) await new Promise((resolve) => setTimeout(resolve, 200))
            refreshed = true
            await this._refreshForWait(id, state, effectiveTurnId)
            lastRefreshAt = Date.now()
            nextRefreshAt = lastRefreshAt + 2500
            continue
          }
        }
        return this._waitResult(id, state, evaluation, { completed: true, timedOut: false })
      }
      const now = Date.now()
      if (now >= deadline) {
        return this._waitResult(id, state, evaluation, { completed: false, timedOut: true })
      }
      const reconcileDue = evaluation.activeTurnId && (now - lastRefreshAt >= 2500)
      const wantRefresh = evaluation.needsRefresh || reconcileDue
      if (wantRefresh && now >= nextRefreshAt) {
        await this._refreshForWait(id, state, effectiveTurnId)
        refreshed = true
        lastRefreshAt = Date.now()
        nextRefreshAt = lastRefreshAt + (evaluation.needsRefresh ? 700 : 2500)
        continue
      }
      const pollMs = evaluation.needsRefresh ? 500 : evaluation.activeTurnId ? 1200 : 600
      const waitMs = Math.max(1, Math.min(deadline - Date.now(), pollMs))
      await this._waitForThreadEvent(id, waitMs)
    }
  }

  /**
   * Interrupt the thread's active turn. Returns `interrupted: false` when there
   * is no active turn (rather than throwing).
   * @param {string} threadId
   */
  async interrupt(threadId) {
    const id = normalizeThreadIdInput(threadId)
    await this._ensureReady()
    return this._withThreadLock(id, async () => {
      const state = this._stateFor(id)
      let turnId = state.activeTurnId
      if (!turnId) {
        // Refresh status without acquiring a writer if possible.
        try {
          const readResult = await this._call('thread/read', { threadId: id, includeTurns: false })
          if (isRecord(readResult?.thread)) this._applyThreadSnapshot(readResult.thread, state, { source: 'interrupt' })
        } catch (error) {
          if (error.code === 'not_found') throw error
        }
        if (state.summary.status?.type === 'active') {
          if (!state.subscribed) await this._ensureSubscribed(id, state, { required: true })
          turnId = await this._findActiveTurnId(id, state)
        }
      } else if (!state.subscribed) {
        await this._ensureSubscribed(id, state, { required: true })
      }
      if (!turnId) return { threadId: id, turnId: null, interrupted: false }
      try {
        await this._call('turn/interrupt', { threadId: id, turnId })
        return { threadId: id, turnId, interrupted: true }
      } catch (error) {
        if (error.kind === 'no_active_turn' || /no active turn to interrupt/i.test(error.message || '')) {
          if (state.activeTurnId === turnId) state.activeTurnId = null
          state.summary.running = false
          state.summary.state = 'idle'
          if (state.summary.status?.type === 'active') state.summary.status = { type: 'idle' }
          state.summary.activeTurnId = null
          return { threadId: id, turnId, interrupted: false }
        }
        throw error
      }
    })
  }

  /**
   * Answer a pending Codex approval request. Never called automatically.
   * @param {string|number} requestId approval view requestId (string)
   * @param {'accept'|'acceptForSession'|'decline'|'cancel'} decision
   * @returns {Promise<{ok: true, requestId: string, decision: string}>}
   */
  async resolveApproval(requestId, decision) {
    if (!['accept', 'acceptForSession', 'decline', 'cancel'].includes(decision)) {
      throw makeError('decision must be one of accept, acceptForSession, decline, cancel', 'bad_request')
    }
    const normalizedRequestId = typeof requestId === 'string' ? requestId.trim() : String(requestId ?? '').trim()
    if (!normalizedRequestId) throw makeError('requestId must be a non-empty string', 'bad_request')
    const found = this._findApproval(normalizedRequestId)
    if (!found) throw makeError('Unknown or already-resolved Codex approval request', 'not_found')
    await this._ensureReady()
    const record = found.record
    const response = buildApprovalResponse(record.method, record.params, decision)
    if (response && response.error) {
      this._sendRpcError(record.rawId, response.error.code, response.error.message)
    } else {
      this._sendRpcResult(record.rawId, response ? response.result : {})
    }
    this.approvals.delete(found.key)
    this.emit('approvalResolved', { requestId: record.view.requestId, threadId: record.view.threadId, decision })
    return { ok: true, requestId: record.view.requestId, decision }
  }

  /**
   * @param {string} [threadId]
   * @returns {any[]} pending ApprovalView copies (newest last)
   */
  getPendingApprovals(threadId) {
    const filterId = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null
    const list = []
    for (const record of this.approvals.values()) {
      if (filterId && record.view.threadId !== filterId) continue
      list.push(cloneApprovalView(record.view))
    }
    return list
  }

  /* ----------------------- transport: lifecycle ------------------------- */

  _socketExists() {
    try { return fs.existsSync(this.daemonSocketPath) } catch { return false }
  }

  async _startDaemon() {
    const ws = new WsUnixClient(this.daemonSocketPath, { connectTimeoutMs: this.daemonConnectTimeoutMs })
    ws.on('message', (text) => this._handleIncomingText(text))
    ws.on('close', () => {
      if (this._ws === ws) {
        this._ws = null
        this._onTransportClosed('daemon')
      }
    })
    ws.on('error', (error) => {
      this._lastTransportError = error
      if (this.listenerCount('transportError') > 0) this.emit('transportError', error)
    })
    await ws.connect()
    this._ws = ws
    this._transportKind = 'daemon'
    this.transport = 'daemon'
    try {
      return await this._handshake()
    } catch (error) {
      const current = this._ws
      this._ws = null
      this._transportKind = null
      this.transport = null
      if (current) { try { await current.close() } catch { /* ignore */ } }
      throw error
    }
  }

  async _startStdio() {
    const env = this.env ?? process.env
    const child = spawn(this.codexPath, ['app-server', '--listen', 'stdio://'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this._child = child
    const rl = readline.createInterface({ input: child.stdout })
    this._rl = rl
    rl.on('line', (line) => {
      if (line.trim()) this._handleIncomingText(line)
    })
    child.stderr.on('data', (chunk) => {
      this._lastStderr = `${this._lastStderr}${chunk.toString()}`.slice(-4000)
      if (this.listenerCount('stderr') > 0) this.emit('stderr', this._lastStderr)
    })
    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', () => { /* EPIPE after exit is handled by close */ })
    }
    child.on('exit', (code, signal) => {
      if (this._child === child) {
        this._onTransportClosed('stdio')
        this.emit('exit', code, signal)
      }
    })
    child.on('error', (error) => {
      this._lastTransportError = error
      if (this._child !== child) return
      this._onTransportClosed('stdio')
    })
    await new Promise((resolve, reject) => {
      let settled = false
      child.once('spawn', () => {
        if (settled) return
        settled = true
        resolve()
      })
      child.once('error', (error) => {
        if (settled) return
        settled = true
        reject(makeError(`Failed to start Codex app-server (${this.codexPath}): ${error.message}`, 'not_ready', { cause: error }))
      })
    })
    this._transportKind = 'stdio'
    this.transport = 'stdio'
    try {
      return await this._handshake()
    } catch (error) {
      await this._teardownTransport()
      throw error
    }
  }

  async _handshake() {
    const init = await this._call('initialize', { clientInfo: CLIENT_INFO }, { timeoutMs: this.requestTimeoutMs })
    this._sendObject({ jsonrpc: '2.0', method: 'initialized', params: {} })
    return init
  }

  async _teardownTransport() {
    this._ready = false
    const ws = this._ws
    this._ws = null
    if (ws) {
      try { await ws.close() } catch { try { ws.destroy() } catch { /* ignore */ } }
    }
    const rl = this._rl
    this._rl = null
    if (rl) { try { rl.close() } catch { /* ignore */ } }
    const child = this._child
    this._child = null
    if (child) {
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
          finish()
        }, 1500)
        if (typeof timer.unref === 'function') timer.unref()
        child.once('exit', finish)
        child.once('close', finish)
        try { child.kill('SIGTERM') } catch { finish() }
      })
      try { child.stdin?.destroy() } catch { /* ignore */ }
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
    }
    this._rejectAllPending(makeError('Codex app-server connection closed', 'not_ready'))
    this._transportKind = null
    this.transport = null
  }

  _onTransportClosed(source) {
    this._ready = false
    this._transportKind = null
    this.transport = null
    this._closed = true
    this._rejectAllPending(makeError('Codex app-server connection closed', 'not_ready'))
    this._clearApprovals('closed')
    for (const state of this.threads.values()) {
      if (state.subscribed || state.loaded || state.activeTurnId) {
        state.subscribed = false
        state.loaded = false
        state.activeTurnId = null
        state.liveTurns.clear()
        state.summary.loaded = false
        state.summary.running = false
        state.summary.activeTurnId = null
        state.summary.state = 'not_loaded'
        state.summary.status = { type: 'notLoaded' }
      }
    }
    this._wakeAllWaiters()
    if (!this._exitEmitted) {
      this._exitEmitted = true
      this.emit('close', source)
    }
  }

  _ensureReady() {
    if (!this._ready || !this._transportKind || this._closing || this._closed) {
      throw makeError('Codex app-server is not ready', 'not_ready')
    }
  }

  async _ensureSubscribed(threadId, state, { required = false } = {}) {
    if (state.subscribed && state.loaded) return true
    try {
      const result = await this._call('thread/resume', { threadId, excludeTurns: true })
      if (isRecord(result?.thread)) this._applyThreadSnapshot(result.thread, state, { source: 'resume' })
      state.subscribed = true
      state.loaded = true
      state.subscribeAttemptAt = Date.now()
      if (!state.summary.running && state.activeTurnId) {
        state.summary.running = true
        state.summary.state = 'running'
        state.summary.status = { type: 'active', activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [] }
        state.summary.activeTurnId = state.activeTurnId
      }
      return true
    } catch (error) {
      if (required) throw error
      return false
    }
  }

  /* ------------------------- transport: JSON-RPC ------------------------ */

  _sendObject(obj) {
    if (!this._transportKind) throw makeError('Codex app-server is not ready', 'not_ready')
    const line = `${JSON.stringify(obj)}\n`
    try {
      if (this._transportKind === 'daemon') {
        if (!this._ws || !this._ws.connected) throw makeError('Codex daemon connection is closed', 'not_ready')
        this._ws.sendText(line)
      } else {
        const child = this._child
        if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          throw makeError('Codex app-server stdin is closed', 'not_ready')
        }
        child.stdin.write(line)
      }
    } catch (error) {
      if (error && error.code === 'not_ready') throw error
      throw makeError(`Failed to send to Codex app-server: ${error?.message || String(error)}`, 'not_ready', { cause: error })
    }
  }

  _sendRpcResult(id, result) {
    this._sendObject({ jsonrpc: '2.0', id, result: result === undefined ? {} : result })
  }

  _sendRpcError(id, code, message) {
    this._sendObject({ jsonrpc: '2.0', id, error: { code, message: clampText(message, 500) } })
  }

  _call(method, params, options = {}) {
    if (!this._transportKind) return Promise.reject(makeError('Codex app-server is not ready', 'not_ready'))
    const timeoutMs = clampInt(options.timeoutMs ?? this.requestTimeoutMs, 1, 300000, this.requestTimeoutMs)
    const id = this._nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return
        this._pending.delete(id)
        reject(makeError(`Codex request timed out after ${timeoutMs}ms: ${method}`, 'codex_error', { kind: 'timeout', method }))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this._pending.set(id, { resolve, reject, timer, method })
      try {
        this._sendObject({ jsonrpc: '2.0', id, method, params: params === undefined ? {} : params })
      } catch (error) {
        this._pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  _rejectAllPending(error) {
    for (const entry of this._pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      try { entry.reject(error) } catch { /* ignore */ }
    }
    this._pending.clear()
  }

  _handleIncomingText(text) {
    const chunk = typeof text === 'string' ? text : String(text)
    const lines = chunk.includes('\n') ? chunk.split('\n') : [chunk]
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (!isRecord(msg)) continue
      try {
        if (typeof msg.method === 'string') {
          if (msg.id !== undefined && msg.id !== null) this._handleServerRequest(msg)
          else this._handleNotification(msg)
        } else if (msg.id !== undefined && msg.id !== null) {
          this._settleResponse(msg)
        }
      } catch (error) {
        if (this.listenerCount('handlerError') > 0) this.emit('handlerError', { message: error?.message || String(error) })
      }
    }
  }

  _settleResponse(msg) {
    let entry = this._pending.get(msg.id)
    if (!entry) {
      // Tolerate numeric/string id mismatch.
      for (const [key, candidate] of this._pending) {
        if (String(key) === String(msg.id)) {
          entry = candidate
          this._pending.delete(key)
          break
        }
      }
    } else {
      this._pending.delete(msg.id)
    }
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    if (msg.error !== undefined && msg.error !== null) entry.reject(makeRpcError(entry.method, msg.error))
    else entry.resolve(msg.result === undefined ? null : msg.result)
  }

  /* ---------------------- incoming: notifications ----------------------- */

  _handleNotification(msg) {
    const method = msg.method
    const params = isRecord(msg.params) ? msg.params : {}
    const now = Date.now()
    try {
      switch (method) {
        case 'thread/started': {
          const thread = params.thread
          if (isRecord(thread) && typeof thread.id === 'string' && thread.id) {
            const state = this._stateFor(thread.id)
            state.subscribed = true
            state.loaded = true
            state.subscribeAttemptAt = now
            this._applyThreadSnapshot(thread, state, { source: 'notify' })
            this._wakeWaiters(thread.id)
          }
          break
        }
        case 'thread/status/changed': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          if (!threadId) break
          const state = this._stateFor(threadId)
          const status = normalizeThreadStatus(params.status)
          state.summary.status = status
          state.summary.state = stateForThreadStatus(status)
          state.summary.running = status.type === 'active'
          state.summary.loaded = status.type !== 'notLoaded'
          if (status.type === 'active') {
            state.loaded = true
            state.summary.activeTurnId = state.activeTurnId ?? null
          } else if (status.type === 'idle') {
            // idle means loaded but not running: keep our subscription alive so
            // turn/completed and follow-up turns keep streaming to us.
            state.loaded = true
            state.activeTurnId = null
            state.summary.activeTurnId = null
          } else {
            state.loaded = false
            state.subscribed = false
            state.activeTurnId = null
            state.summary.activeTurnId = null
            if (status.type === 'notLoaded') state.liveTurns.clear()
          }
          state.lastTouchedAt = now
          this._emitThread(state)
          this._wakeWaiters(threadId)
          break
        }
        case 'thread/name/updated': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          if (!threadId) break
          const state = this._stateFor(threadId)
          state.summary.name = typeof params.threadName === 'string' ? clampText(params.threadName, MAX_NAME) : null
          state.lastTouchedAt = now
          this._emitThread(state)
          break
        }
        case 'thread/closed': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          if (!threadId) break
          const state = this._stateFor(threadId)
          state.loaded = false
          state.subscribed = false
          state.activeTurnId = null
          state.liveTurns.clear()
          state.summary.loaded = false
          state.summary.running = false
          state.summary.activeTurnId = null
          state.summary.state = 'not_loaded'
          state.summary.status = { type: 'notLoaded' }
          this._emitThread(state)
          this._wakeWaiters(threadId)
          break
        }
        case 'thread/deleted': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          if (!threadId) break
          this.threads.delete(threadId)
          this._removeApprovalsForThread(threadId)
          this._wakeWaiters(threadId)
          break
        }
        case 'thread/archived':
        case 'thread/unarchived':
        case 'thread/queue/changed':
          break
        case 'turn/started': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turn = isRecord(params.turn) ? params.turn : null
          if (!threadId || !turn || typeof turn.id !== 'string' || !turn.id) break
          const state = this._stateFor(threadId)
          this._beginLiveTurn(state, turn.id, turn, { live: true })
          state.activeTurnId = turn.id
          state.summary.activeTurnId = turn.id
          state.summary.running = true
          state.summary.state = 'running'
          state.summary.loaded = true
          state.summary.status = {
            type: 'active',
            activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
          }
          state.lastTouchedAt = now
          this._emitThread(state)
          this._wakeWaiters(threadId)
          break
        }
        case 'turn/completed': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turn = isRecord(params.turn) ? params.turn : null
          if (!threadId || !turn || typeof turn.id !== 'string' || !turn.id) break
          const state = this._stateFor(threadId)
          this._completeLiveTurn(state, turn)
          state.lastTouchedAt = now
          this._emitThread(state)
          const live = state.liveTurns.get(turn.id)
          if (live) {
            const turnView = this._liveTurnToView(live)
            if (this.listenerCount('turn') > 0) this.emit('turn', threadId, cloneTurnView(turnView))
          }
          this._wakeWaiters(threadId)
          break
        }
        case 'item/started': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turnId = typeof params.turnId === 'string' ? params.turnId : ''
          const rawItem = isRecord(params.item) ? params.item : null
          if (!threadId || !turnId || !rawItem) break
          const state = this._stateFor(threadId)
          this._ensureLiveTurn(state, turnId)
          const item = normalizeItem(rawItem, { live: true })
          this._upsertLiveItem(state, turnId, item, { replace: false })
          if (!state.activeTurnId || state.activeTurnId === turnId) {
            state.activeTurnId = turnId
            state.summary.activeTurnId = turnId
            state.summary.running = true
            state.summary.state = 'running'
            state.summary.loaded = true
            state.summary.status = {
              type: 'active',
              activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
            }
          }
          state.lastTouchedAt = now
          break
        }
        case 'item/completed': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turnId = typeof params.turnId === 'string' ? params.turnId : ''
          const rawItem = isRecord(params.item) ? params.item : null
          if (!threadId || !turnId || !rawItem) break
          const state = this._stateFor(threadId)
          this._ensureLiveTurn(state, turnId)
          const completed = normalizeItem(rawItem, { live: false })
          this._upsertLiveItem(state, turnId, completed, { replace: true })
          if (completed.type === 'agentMessage' && typeof completed.text === 'string' && completed.text.length > 0) {
            state.lastAgentMessage = completed.text
            state.lastAgentMessageAt = now
            state.lastAgentMessageTurnId = turnId
          }
          state.lastTouchedAt = now
          if (this.listenerCount('item') > 0) {
            const live = state.liveTurns.get(turnId)
            if (live) this.emit('item', threadId, this._liveTurnToView(live), cloneItemView(completed))
          }
          break
        }
        case 'item/agentMessage/delta': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turnId = typeof params.turnId === 'string' ? params.turnId : ''
          const itemId = typeof params.itemId === 'string' ? params.itemId : ''
          const delta = typeof params.delta === 'string' ? params.delta : ''
          if (!threadId || !turnId || !itemId || !delta) break
          const state = this._stateFor(threadId)
          const live = this._ensureLiveTurn(state, turnId)
          let item = live.items.get(itemId)
          if (item && item.type === 'agentMessage') {
            if (item.live !== true) break // already completed; completed text is authoritative
            item.text = appendBoundedTail(item.text || '', delta, LIVE_ACCUM_CAP)
          } else if (!item) {
            item = { id: itemId, type: 'agentMessage', text: appendBoundedTail('', delta, LIVE_ACCUM_CAP), live: true }
            live.items.set(itemId, item)
            live.order.push(itemId)
            this._trimLiveItems(live)
          } else {
            break
          }
          if (!state.activeTurnId || state.activeTurnId === turnId) {
            state.activeTurnId = turnId
            state.summary.activeTurnId = turnId
            state.summary.running = true
            state.summary.state = 'running'
          }
          state.lastTouchedAt = now
          break
        }
        case 'item/commandExecution/outputDelta': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turnId = typeof params.turnId === 'string' ? params.turnId : ''
          const itemId = typeof params.itemId === 'string' ? params.itemId : ''
          const delta = typeof params.delta === 'string' ? params.delta : ''
          if (!threadId || !turnId || !itemId || !delta) break
          const state = this._stateFor(threadId)
          const live = this._ensureLiveTurn(state, turnId)
          let item = live.items.get(itemId)
          if (item && item.type === 'commandExecution') {
            if (item.live !== true && isTerminalItemStatus(item.status)) break
            item.output = appendBoundedTail(item.output || '', delta, LIVE_ACCUM_CAP)
            item.live = true
          } else if (!item) {
            item = {
              id: itemId,
              type: 'commandExecution',
              command: '',
              cwd: '',
              status: 'inProgress',
              output: appendBoundedTail('', delta, LIVE_ACCUM_CAP),
              live: true,
            }
            live.items.set(itemId, item)
            live.order.push(itemId)
            this._trimLiveItems(live)
          } else {
            break
          }
          if (!state.activeTurnId || state.activeTurnId === turnId) {
            state.activeTurnId = turnId
            state.summary.activeTurnId = turnId
            state.summary.running = true
            state.summary.state = 'running'
          }
          state.lastTouchedAt = now
          break
        }
        // Live reasoning/plan deltas are intentionally ignored (very chatty);
        // the final item/completed payload carries their full text.
        case 'item/reasoning/textDelta':
        case 'item/reasoning/summaryTextDelta':
        case 'item/plan/delta':
          break
        case 'error': {
          const threadId = typeof params.threadId === 'string' ? params.threadId : ''
          const turnId = typeof params.turnId === 'string' ? params.turnId : ''
          const error = turnError(params.error) || { message: 'Codex reported an error' }
          if (threadId) {
            const state = this._stateFor(threadId)
            state.lastError = { code: 'codex_error', message: error.message }
            if (turnId) {
              const live = this._liveTurn(state, turnId)
              if (live) live.error = error
            }
            state.lastTouchedAt = now
            this._wakeWaiters(threadId)
          }
          break
        }
        case 'serverRequest/resolved': {
          const rawRequestId = params.requestId
          const found = rawRequestId !== undefined && rawRequestId !== null ? this._findApproval(rawRequestId) : null
          if (found) {
            this.approvals.delete(found.key)
            this.emit('approvalResolved', {
              requestId: found.record.view.requestId,
              threadId: found.record.view.threadId,
              decision: null,
            })
            this._wakeWaiters(found.record.view.threadId)
          }
          break
        }
        default:
          break
      }
    } catch (error) {
      if (this.listenerCount('handlerError') > 0) this.emit('handlerError', { method, message: error?.message || String(error) })
    }
    if (this.listenerCount('notification') > 0) {
      try { this.emit('notification', method, params, msg) } catch { /* ignore listener errors */ }
    }
  }

  /* --------------------- incoming: server requests ---------------------- */

  _handleServerRequest(msg) {
    const method = typeof msg.method === 'string' ? msg.method : ''
    const rawId = msg.id
    const params = msg.params
    try {
      const kind = approvalKindForMethod(method)
      if (!kind || !RESOLVABLE_APPROVAL_METHODS.has(method)) {
        this._sendRpcError(rawId, -32601, `Unsupported Codex server request: ${method || 'unknown'}`)
        if (this.listenerCount('unsupportedRequest') > 0) this.emit('unsupportedRequest', { method, id: rawId })
        return
      }
      const validationError = validateApprovalParams(method, params)
      if (validationError) {
        this._sendRpcError(rawId, -32602, validationError)
        if (this.listenerCount('unsupportedRequest') > 0) this.emit('unsupportedRequest', { method, id: rawId, malformed: true })
        return
      }
      const extra = {}
      if (kind === 'fileChange') {
        const threadId = stringOrEmpty(params.threadId ?? params.conversationId)
        const itemId = stringOrEmpty(params.itemId ?? params.callId)
        const changes = this._findFileChangeChanges(threadId, itemId)
        if (changes) extra.changes = changes
      }
      const view = buildApprovalView(method, rawId, params, extra)
      const existing = this._findApproval(rawId)
      if (existing) this.approvals.delete(existing.key)
      const record = {
        rawId,
        view,
        method,
        params: isRecord(params) ? params : {},
        seq: this._approvalSeq++,
        receivedAt: Date.now(),
      }
      this.approvals.set(approvalKey(rawId), record)
      if (view.threadId) {
        const state = this.threads.get(view.threadId)
        if (state) state.lastTouchedAt = Date.now()
      }
      if (this.listenerCount('approval') > 0) this.emit('approval', cloneApprovalView(view))
    } catch (error) {
      try { this._sendRpcError(rawId, -32603, 'Internal error handling Codex server request') } catch { /* ignore */ }
      if (this.listenerCount('handlerError') > 0) this.emit('handlerError', { method, message: error?.message || String(error) })
    }
  }

  _findApproval(requestId) {
    const wanted = String(requestId).trim()
    for (const [key, record] of this.approvals) {
      if (String(record.rawId) === wanted) return { key, record }
    }
    return null
  }

  _removeApprovalsForThread(threadId) {
    const removed = []
    for (const [key, record] of this.approvals) {
      if (record.view.threadId === threadId) {
        this.approvals.delete(key)
        removed.push(record)
      }
    }
    for (const record of removed) {
      this.emit('approvalResolved', { requestId: record.view.requestId, threadId, decision: null })
    }
  }

  _clearApprovals(reason = null) {
    const records = [...this.approvals.values()]
    this.approvals.clear()
    for (const record of records) {
      try {
        this.emit('approvalResolved', { requestId: record.view.requestId, threadId: record.view.threadId, decision: null, reason })
      } catch { /* ignore */ }
    }
  }

  _findFileChangeChanges(threadId, itemId) {
    if (!threadId || !itemId) return null
    const state = this.threads.get(threadId)
    if (!state) return null
    for (const live of state.liveTurns.values()) {
      const item = live.items.get(itemId)
      if (item && item.type === 'fileChange' && Array.isArray(item.changes) && item.changes.length > 0) {
        return item.changes
      }
    }
    return null
  }

  /* ------------------------------ state -------------------------------- */

  _stateFor(threadId) {
    let state = this.threads.get(threadId)
    if (state) {
      state.lastTouchedAt = Date.now()
      return state
    }
    state = {
      threadId,
      summary: emptySummary(threadId),
      hasSummary: false,
      loaded: false,
      subscribed: false,
      subscribeAttemptAt: 0,
      activeTurnId: null,
      lastLiveTurnId: null,
      liveTurns: new Map(),
      completedTurns: new Map(),
      lastAgentMessage: '',
      lastAgentMessageAt: 0,
      lastAgentMessageTurnId: null,
      lastStartedTurnId: null,
      lastStartedAt: 0,
      lastError: null,
      lastTouchedAt: Date.now(),
    }
    this.threads.set(threadId, state)
    this._pruneStates(threadId)
    return state
  }

  _pruneStates(protectId = null) {
    if (this.threads.size <= this.maxSessions) return
    const protectedIds = new Set()
    if (protectId) protectedIds.add(protectId)
    for (const record of this.approvals.values()) {
      if (record.view.threadId) protectedIds.add(record.view.threadId)
    }
    const candidates = []
    for (const [id, state] of this.threads) {
      if (protectedIds.has(id)) continue
      const liveActive = state.activeTurnId && this._liveTurn(state, state.activeTurnId)?.status === 'inProgress'
      if (state.activeTurnId || state.subscribed || liveActive) continue
      candidates.push([id, state.lastTouchedAt || 0])
    }
    candidates.sort((a, b) => a[1] - b[1])
    while (this.threads.size > this.maxSessions && candidates.length > 0) {
      const [id] = candidates.shift()
      this.threads.delete(id)
    }
  }

  _touch(state) {
    if (state) state.lastTouchedAt = Date.now()
  }

  _emitThread(state) {
    if (!state || this.listenerCount('thread') === 0) return
    try { this.emit('thread', cloneSummary(state.summary)) } catch { /* ignore */ }
  }

  _applyThreadSnapshot(threadWire, state, options = {}) {
    const source = options.source || 'unknown'
    const hadActive = state.activeTurnId
    const liveActive = Boolean(hadActive && this._liveTurn(state, hadActive)?.status === 'inProgress')
    const summary = normalizeThread(threadWire, { activeTurnId: hadActive })
    const snapshotRunning = summary.status.type === 'active'
    if (liveActive && !snapshotRunning) {
      // thread/list can lag for brand-new threads; trust our live event stream.
      summary.status = { type: 'active', activeFlags: [] }
      summary.state = 'running'
      summary.running = true
      summary.loaded = true
      summary.activeTurnId = hadActive
    } else if (!snapshotRunning) {
      state.activeTurnId = null
      summary.activeTurnId = null
    } else {
      summary.activeTurnId = hadActive ?? null
    }
    state.summary = summary
    state.hasSummary = true
    state.lastTouchedAt = Date.now()
    if (summary.loaded || liveActive) state.loaded = true
    else state.loaded = false
    if (source === 'resume' || source === 'start') {
      state.subscribed = true
      state.loaded = true
      state.subscribeAttemptAt = Date.now()
    }
    if (Array.isArray(threadWire?.turns) && threadWire.turns.length > 0) {
      const turns = threadWire.turns.map((turn) => normalizeTurn(turn))
      this._noteTurns(state, turns, { fromRead: false })
      this._reconcileSummaryFromTurns(state, turns)
    }
    this._emitThread(state)
    return state.summary
  }

  _noteTurns(state, turns, options = {}) {
    if (!Array.isArray(turns)) return
    const hadActive = state.activeTurnId
    let inProgressId = null
    for (const turn of turns) {
      if (!isRecord(turn) || typeof turn.id !== 'string' || !turn.id) continue
      if (turn.status === 'inProgress') {
        inProgressId = turn.id
      } else {
        const lastMsg = lastAgentTextFromTurn(turn)
        state.completedTurns.set(turn.id, {
          id: turn.id,
          status: turn.status,
          error: turn.error || null,
          completedAt: toNumberOrNull(turn.completedAt),
          lastAgentMessage: lastMsg,
        })
        while (state.completedTurns.size > MAX_COMPLETED_TURNS) {
          const first = state.completedTurns.keys().next().value
          state.completedTurns.delete(first)
        }
      }
      const msg = lastAgentTextFromTurn(turn)
      if (msg !== null) {
        state.lastAgentMessage = msg
        state.lastAgentMessageAt = Date.now()
        state.lastAgentMessageTurnId = turn.id
      }
    }
    if (inProgressId) {
      state.activeTurnId = inProgressId
    } else if (hadActive) {
      // Clear the active turn only when the tracked turn is now terminal in the
      // persisted list (not when the list omits it due to a lagging write).
      const tracked = turns.find((turn) => isRecord(turn) && turn.id === hadActive)
      if (tracked && tracked.status !== 'inProgress') {
        state.activeTurnId = null
        if (!state.subscribed) state.loaded = false
      }
    }
    state.summary.activeTurnId = state.activeTurnId ?? null
    if (state.activeTurnId) {
      state.summary.running = true
      state.summary.state = 'running'
      state.summary.status = {
        type: 'active',
        activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
      }
      state.summary.activeTurnId = state.activeTurnId
    } else if (hadActive && !state.activeTurnId && (options.fromRead || state.hasSummary)) {
      if (state.summary.status?.type === 'active') state.summary.status = { type: 'idle' }
      state.summary.running = false
      state.summary.state = 'idle'
      state.summary.activeTurnId = null
    }
  }

  _reconcileSummaryFromTurns(state, turns) {
    if (!Array.isArray(turns)) return
    let inProgress = null
    for (const turn of turns) {
      if (isRecord(turn) && turn.status === 'inProgress') inProgress = turn
    }
    if (inProgress) {
      state.activeTurnId = inProgress.id
      state.summary.activeTurnId = inProgress.id
      state.summary.running = true
      state.summary.state = 'running'
      state.summary.loaded = true
      state.summary.status = {
        type: 'active',
        activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
      }
    } else if (!state.activeTurnId) {
      state.summary.activeTurnId = null
      if (state.summary.status?.type === 'active' && !state.summary.running) {
        state.summary.state = 'running'
      }
    }
  }

  /* ---------------------- live turns / items state ---------------------- */

  _liveTurn(state, turnId) {
    return state?.liveTurns?.get(turnId) || null
  }

  _ensureLiveTurn(state, turnId) {
    let live = state.liveTurns.get(turnId)
    if (!live) {
      live = {
        turnId,
        status: 'inProgress',
        startedAt: null,
        completedAt: null,
        error: null,
        items: new Map(),
        order: [],
      }
      state.liveTurns.set(turnId, live)
      this._trimLiveTurns(state)
    }
    return live
  }

  _beginLiveTurn(state, turnId, rawTurn, { live = true } = {}) {
    const turn = isRecord(rawTurn) ? rawTurn : {}
    const existing = state.liveTurns.get(turnId)
    if (existing) {
      if (existing.status === 'inProgress' && turn.status && turn.status !== 'inProgress') {
        existing.status = normalizeTurnStatus(turn.status, turn)
      }
      if (existing.startedAt === null) existing.startedAt = toNumberOrNull(turn.startedAt)
    } else {
      this._ensureLiveTurn(state, turnId)
      const created = state.liveTurns.get(turnId)
      created.startedAt = toNumberOrNull(turn.startedAt)
      created.status = normalizeTurnStatus(turn.status || 'inProgress', turn)
    }
    const target = state.liveTurns.get(turnId)
    if (Array.isArray(turn.items) && turn.items.length > 0) {
      for (const rawItem of turn.items) {
        this._upsertLiveItem(state, turnId, normalizeItem(rawItem, { live: turn.status === 'inProgress' }), { replace: false })
      }
    }
    if (state.activeTurnId !== turnId) state.activeTurnId = turnId
    return target
  }

  _trimLiveTurns(state) {
    if (state.liveTurns.size <= MAX_LIVE_TURNS) return
    for (const key of [...state.liveTurns.keys()]) {
      if (state.liveTurns.size <= MAX_LIVE_TURNS) break
      if (key === state.activeTurnId || key === state.lastLiveTurnId) continue
      state.liveTurns.delete(key)
    }
  }

  _upsertLiveItem(state, turnId, itemView, { replace = false } = {}) {
    if (!isRecord(itemView) || !itemView.id) return
    const live = this._ensureLiveTurn(state, turnId)
    const existing = live.items.get(itemView.id)
    if (existing) {
      const merged = replace ? mergeItemViews(existing, itemView) : { ...itemView, ...existing }
      // For item/started we never clobber accumulated text/output; for
      // item/completed `mergeItemViews` handles the direction.
      if (replace) {
        const finalItem = this._finalizeCompletedItem(merged, existing, itemView)
        live.items.set(itemView.id, finalItem)
      } else {
        live.items.set(itemView.id, merged)
      }
      return
    }
    live.items.set(itemView.id, replace ? this._finalizeCompletedItem(itemView, null, itemView) : itemView)
    live.order.push(itemView.id)
    this._trimLiveItems(live)
  }

  _finalizeCompletedItem(merged, existing, completed) {
    const out = { ...merged }
    delete out.live
    if (completed.type === 'agentMessage') {
      const completedText = typeof completed.text === 'string' ? completed.text : ''
      const existingText = typeof existing?.text === 'string' ? existing.text : ''
      out.text = completedText.length > 0 ? completedText : existingText
    }
    if (completed.type === 'commandExecution') {
      const completedOutput = typeof completed.output === 'string' ? completed.output : ''
      const existingOutput = typeof existing?.output === 'string' ? existing.output : ''
      if (completedOutput.length > 0) out.output = completedOutput
      else if (existingOutput.length > 0) out.output = existingOutput
      if (!out.command && existing?.command) out.command = existing.command
      if (!out.cwd && existing?.cwd) out.cwd = existing.cwd
      if (isTerminalItemStatus(completed.status)) out.status = completed.status
      else if (isTerminalItemStatus(existing?.status)) out.status = existing.status
      if (!isTerminalItemStatus(out.status)) out.status = completed.status || 'inProgress'
    }
    if (completed.type === 'fileChange' && (!Array.isArray(out.changes) || out.changes.length === 0) && Array.isArray(existing?.changes)) {
      out.changes = existing.changes.map((c) => ({ ...c }))
    }
    return out
  }

  _trimLiveItems(live) {
    const limit = Math.max(MAX_ITEMS * 2, 150)
    while (live.order.length > limit) {
      const id = live.order.shift()
      live.items.delete(id)
    }
  }

  _liveTurnToView(live) {
    const status = normalizeTurnStatus(live.status)
    const items = []
    for (const id of live.order) {
      const item = live.items.get(id)
      if (!item) continue
      const copy = cloneItemView(item)
      if (copy.type === 'commandExecution' && status === 'inProgress' && copy.status === 'inProgress') copy.live = true
      items.push(copy)
    }
    const view = {
      id: live.turnId,
      status,
      startedAt: toNumberOrNull(live.startedAt),
      completedAt: toNumberOrNull(live.completedAt),
      error: turnError(live.error),
      items,
    }
    return view
  }

  _completeLiveTurn(state, rawTurn) {
    const turnId = typeof rawTurn.id === 'string' && rawTurn.id ? rawTurn.id : state.activeTurnId
    if (!turnId) return
    const live = state.liveTurns.get(turnId) || this._ensureLiveTurn(state, turnId)
    const completedItems = Array.isArray(rawTurn.items) ? rawTurn.items.map((raw) => normalizeItem(raw, { live: false })) : []
    for (const item of completedItems) {
      if (!item.id) continue
      const existing = live.items.get(item.id)
      if (existing) {
        const merged = this._finalizeCompletedItem(mergeItemViews(existing, item), existing, item)
        live.items.set(item.id, merged)
      } else {
        live.items.set(item.id, this._finalizeCompletedItem(item, null, item))
        live.order.push(item.id)
      }
    }
    const terminal = normalizeTurnStatus(rawTurn.status, rawTurn)
    // Anything still marked live is aborted by turn completion.
    for (const id of live.order) {
      const item = live.items.get(id)
      if (!item) continue
      delete item.live
      if (item.type === 'commandExecution' && item.status === 'inProgress') {
        item.status = terminal === 'completed' ? 'completed' : 'failed'
      }
      if (item.type === 'agentMessage') this._trimLiveItems(live)
    }
    this._trimLiveItems(live)
    live.status = terminal
    live.startedAt = live.startedAt ?? toNumberOrNull(rawTurn.startedAt)
    live.completedAt = toNumberOrNull(rawTurn.completedAt)
    live.error = turnError(rawTurn.error)
    state.lastLiveTurnId = turnId
    if (state.activeTurnId === turnId) state.activeTurnId = null
    state.lastError = live.error || state.lastError || null
    const turnView = this._liveTurnToView(live)
    const lastMsg = lastAgentTextFromTurn(turnView)
    if (lastMsg !== null) {
      state.lastAgentMessage = lastMsg
      state.lastAgentMessageAt = Date.now()
      state.lastAgentMessageTurnId = turnId
    }
    state.completedTurns.set(turnId, {
      id: turnId,
      status: terminal,
      error: live.error,
      completedAt: live.completedAt,
      lastAgentMessage: lastMsg,
    })
    while (state.completedTurns.size > MAX_COMPLETED_TURNS) {
      const first = state.completedTurns.keys().next().value
      state.completedTurns.delete(first)
    }
    state.summary.activeTurnId = state.activeTurnId ?? null
    if (!state.activeTurnId) {
      state.summary.running = false
      state.summary.activeTurnId = null
      if (state.summary.status?.type !== 'systemError') {
        state.summary.status = { type: 'idle' }
        state.summary.state = 'idle'
      }
    }
  }

  _mergeLiveTurns(state, persistedTurns) {
    const byId = new Map()
    const ordered = []
    for (const turn of persistedTurns) {
      if (!isRecord(turn) || typeof turn.id !== 'string') continue
      byId.set(turn.id, turn)
      ordered.push(turn)
    }
    const candidateIds = new Set()
    for (const [turnId, live] of state.liveTurns) {
      const persisted = byId.get(turnId)
      if (persisted) { candidateIds.add(turnId); continue }
      if (turnId === state.activeTurnId || turnId === state.lastLiveTurnId) candidateIds.add(turnId)
      if (live.status === 'inProgress' && state.activeTurnId === turnId) candidateIds.add(turnId)
    }
    for (const turnId of candidateIds) {
      const live = state.liveTurns.get(turnId)
      if (!live) continue
      const persisted = byId.get(turnId)
      if (persisted) {
        const merged = this._mergeTurnViews(persisted, live)
        byId.set(turnId, merged)
        const idx = ordered.findIndex((turn) => turn.id === turnId)
        if (idx >= 0) ordered[idx] = merged
      } else {
        const view = this._liveTurnToView(live)
        byId.set(turnId, view)
        ordered.push(view)
      }
    }
    if (state.activeTurnId && !byId.has(state.activeTurnId)) {
      const placeholder = {
        id: state.activeTurnId,
        status: 'inProgress',
        startedAt: null,
        completedAt: null,
        error: null,
        items: [],
      }
      byId.set(placeholder.id, placeholder)
      ordered.push(placeholder)
    }
    return ordered
  }

  _mergeTurnViews(persisted, live) {
    const liveView = this._liveTurnToView(live)
    const liveItems = liveView.items
    const liveById = new Map()
    for (const item of liveItems) {
      if (item.id) liveById.set(item.id, item)
    }
    const mergedItems = []
    const seen = new Set()
    for (const persistedItem of Array.isArray(persisted.items) ? persisted.items : []) {
      const liveItem = persistedItem.id ? liveById.get(persistedItem.id) : null
      if (liveItem) {
        mergedItems.push(mergeItemViews(liveItem, persistedItem))
        seen.add(liveItem.id)
      } else {
        mergedItems.push(cloneItemView(persistedItem))
      }
    }
    for (const liveItem of liveItems) {
      if (liveItem.id && seen.has(liveItem.id)) continue
      mergedItems.push(liveItem)
    }
    let status = persisted.status
    let completedAt = persisted.completedAt
    let error = persisted.error
    if (persisted.status === 'inProgress' && liveView.status !== 'inProgress') {
      status = liveView.status
      completedAt = liveView.completedAt ?? completedAt
      error = liveView.error ?? error
    } else if (persisted.status === 'inProgress' && liveView.status === 'inProgress') {
      status = 'inProgress'
      completedAt = null
      error = liveView.error ?? error
    }
    if (status === 'inProgress') {
      for (const item of mergedItems) {
        if (item.type === 'commandExecution' && item.status === 'inProgress') item.live = true
      }
    }
    return {
      id: persisted.id,
      status,
      startedAt: persisted.startedAt ?? liveView.startedAt ?? null,
      completedAt: status === 'inProgress' ? null : completedAt ?? null,
      error: status === 'inProgress' ? error ?? null : error ?? null,
      items: mergedItems,
    }
  }

  /* --------------------------- turn helpers ----------------------------- */

  async _determineActiveTurn(threadId, state, { forSteer = false } = {}) {
    if (state.activeTurnId) return state.activeTurnId
    if (state.summary?.status?.type === 'active') {
      const found = await this._findActiveTurnId(threadId, state)
      if (found) return found
    }
    const readResult = await this._call('thread/read', { threadId, includeTurns: false })
    if (isRecord(readResult?.thread)) {
      this._applyThreadSnapshot(readResult.thread, state, { source: 'send' })
      if (state.summary.status?.type === 'active') {
        const found = await this._findActiveTurnId(threadId, state)
        if (found) return found
        if (forSteer) {
          throw makeError(`Thread ${threadId} is active but its active turn id could not be determined`, 'busy', { kind: 'active_turn_unknown' })
        }
        // Fall through: auto mode delivers the message via turn/start, which
        // the server folds into the active turn when it cannot be steered.
        return null
      }
    }
    return null
  }

  async _findActiveTurnId(threadId, state) {
    try {
      const result = await this._call('thread/turns/list', {
        threadId,
        limit: 5,
        sortDirection: 'desc',
        itemsView: 'notLoaded',
      })
      const turns = Array.isArray(result?.data) ? result.data : []
      for (const turn of turns) {
        if (isRecord(turn) && turn.status === 'inProgress' && typeof turn.id === 'string' && turn.id) {
          state.activeTurnId = turn.id
          state.summary.activeTurnId = turn.id
          state.summary.running = true
          state.summary.state = 'running'
          state.summary.status = {
            type: 'active',
            activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
          }
          state.lastTouchedAt = Date.now()
          return turn.id
        }
      }
    } catch (error) {
      if (error.code === 'not_found') throw error
    }
    return state.activeTurnId || null
  }

  async _steerActiveTurn(threadId, state, expectedTurnId, text) {
    const attempt = async (expected) => {
      const result = await this._call('turn/steer', {
        threadId,
        expectedTurnId: expected,
        input: [{ type: 'text', text }],
      })
      const turnId = isRecord(result) && typeof result.turnId === 'string' && result.turnId
        ? result.turnId
        : expected
      state.activeTurnId = turnId
      state.summary.activeTurnId = turnId
      state.summary.running = true
      state.summary.state = 'running'
      state.summary.loaded = true
      state.summary.status = {
        type: 'active',
        activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
      }
      state.lastTouchedAt = Date.now()
      this._emitThread(state)
      return { turnId }
    }
    try {
      return await attempt(expectedTurnId)
    } catch (error) {
      const match = /expected active turn id `([^`]+)` but found `([^`]+)`/.exec(error.message || '')
      if (match && match[2] && match[2] !== expectedTurnId) {
        state.activeTurnId = match[2]
        return attempt(match[2])
      }
      throw error
    }
  }

  async _startTurnOnThread(threadId, state, text) {
    let subscribedBefore = state.subscribed
    if (!state.subscribed || !state.loaded) {
      try {
        await this._ensureSubscribed(threadId, state, { required: true })
      } catch (error) {
        // Brand-new empty threads (e.g. created by another client and handed to
        // us before any user message) cannot be resumed yet; turn/start itself
        // materializes the rollout.
        if (!isUnmaterializedThreadError(error)) throw error
      }
    }
    const result = await this._call('turn/start', {
      threadId,
      input: [{ type: 'text', text }],
    })
    const turn = isRecord(result?.turn) ? result.turn : null
    if (!turn || typeof turn.id !== 'string' || !turn.id) {
      throw makeError('Malformed turn/start response from Codex', 'codex_error')
    }
    const turnId = turn.id
    // If we could not subscribe before starting (unmaterialized thread), try
    // once more now that the turn materialized the thread so live
    // notifications (deltas, approvals) reach this connection.
    if (!subscribedBefore && !state.subscribed) {
      try {
        const resumed = await this._call('thread/resume', { threadId, excludeTurns: true })
        if (isRecord(resumed?.thread)) this._applyThreadSnapshot(resumed.thread, state, { source: 'resume' })
        state.subscribed = true
        state.loaded = true
        state.subscribeAttemptAt = Date.now()
      } catch {
        // Best effort; readThread() also retries subscription while active.
      }
    }
    this._beginLiveTurn(state, turnId, { ...turn, status: 'inProgress', items: [] }, { live: true })
    state.activeTurnId = turnId
    state.lastStartedTurnId = turnId
    state.lastStartedAt = Date.now()
    state.lastLiveTurnId = null
    state.lastError = null
    state.summary.activeTurnId = turnId
    state.summary.running = true
    state.summary.state = 'running'
    state.summary.loaded = true
    state.summary.status = {
      type: 'active',
      activeFlags: state.summary.status?.type === 'active' ? state.summary.status.activeFlags || [] : [],
    }
    state.lastTouchedAt = Date.now()
    this._emitThread(state)
    return { turnId }
  }

  /* ---------------------------- wait helpers ---------------------------- */

  /**
   * When waitForThread is called without an explicit turn id, prefer the
   * currently active turn, or the turn this manager most recently started if
   * its reply has not been recorded yet. This avoids returning a previous
   * turn's reply when a very fast new turn has not reached persisted history
   * yet. The recent-start window is bounded so an interrupted turn without a
   * final agent message does not make waitForThread hang until its timeout.
   */
  _waitTargetTurnId(state) {
    if (state.activeTurnId) return state.activeTurnId
    const startedId = state.lastStartedTurnId
    if (!startedId) return null
    if (state.liveTurns.has(startedId)) return startedId
    if (state.completedTurns.has(startedId)) return startedId
    if (state.lastAgentMessageTurnId === startedId) return null
    const startedAt = Number(state.lastStartedAt) || 0
    if (startedAt > 0 && Date.now() - startedAt < 5000) return startedId
    return null
  }

  _evaluateWait(state, turnId) {
    const activeId = state.activeTurnId || null
    if (turnId) {
      const completed = state.completedTurns.get(turnId)
      const live = this._liveTurn(state, turnId)
      const liveInProgress = Boolean(live && live.status === 'inProgress') || activeId === turnId
      // A persisted history snapshot can briefly record an in-flight turn as
      // interrupted (or omit it) while notifications still show it running.
      // Never let that stale terminal entry short-circuit a live wait.
      if (completed && !(liveInProgress && completed.status === 'interrupted')) {
        return {
          done: true,
          activeTurnId: activeId,
          needsRefresh: false,
          error: completed.error ? { code: 'codex_error', message: completed.error.message } : null,
          lastAgentMessage: completed.lastAgentMessage ?? state.lastAgentMessage ?? null,
        }
      }
      if (liveInProgress) {
        const err = live?.error ? { code: 'codex_error', message: live.error.message } : null
        return {
          done: false,
          activeTurnId: activeId,
          needsRefresh: !state.hasSummary && !state.subscribed,
          error: err,
          lastAgentMessage: state.lastAgentMessage || null,
        }
      }
      if (activeId && activeId !== turnId) {
        return {
          done: false,
          activeTurnId: activeId,
          needsRefresh: !state.hasSummary,
          error: null,
          lastAgentMessage: state.lastAgentMessage || null,
        }
      }
      return {
        done: false,
        activeTurnId: null,
        needsRefresh: true,
        error: null,
        lastAgentMessage: state.lastAgentMessage || null,
      }
    }
    if (activeId) {
      return {
        done: false,
        activeTurnId: activeId,
        needsRefresh: false,
        error: null,
        lastAgentMessage: state.lastAgentMessage || null,
      }
    }
    if (state.summary?.running && state.summary?.status?.type === 'active') {
      return {
        done: false,
        activeTurnId: null,
        needsRefresh: true,
        error: null,
        lastAgentMessage: state.lastAgentMessage || null,
      }
    }
    if (!state.hasSummary) {
      return {
        done: false,
        activeTurnId: null,
        needsRefresh: true,
        error: null,
        lastAgentMessage: state.lastAgentMessage || null,
      }
    }
    return {
      done: true,
      activeTurnId: null,
      needsRefresh: false,
      error: state.lastError ? { code: 'codex_error', message: state.lastError.message } : null,
      lastAgentMessage: state.lastAgentMessage || null,
    }
  }

  async _refreshForWait(threadId, state, turnId) {
    if (!state.hasSummary) {
      const readResult = await this._call('thread/read', { threadId, includeTurns: false })
      if (!isRecord(readResult?.thread)) throw makeError('Malformed thread/read response from Codex', 'codex_error')
      this._applyThreadSnapshot(readResult.thread, state, { source: 'wait' })
    }
    const limit = Math.min(Math.max(5, this.readTurns), 20)
    let rawTurns = []
    try {
      const result = await this._call('thread/turns/list', {
        threadId,
        limit,
        sortDirection: 'desc',
        itemsView: 'full',
      })
      rawTurns = Array.isArray(result?.data) ? result.data.slice().reverse() : []
    } catch (error) {
      if (error.code === 'not_found') throw error
      // No history available (thread may be brand new): rely on events.
      return
    }
    const turns = rawTurns.map((turn) => normalizeTurn(turn))
    this._noteTurns(state, turns, { fromRead: false })
    this._reconcileSummaryFromTurns(state, turns)
    if (turnId && !state.activeTurnId) {
      const target = turns.find((turn) => turn.id === turnId)
      if (target && target.status !== 'inProgress' && !state.completedTurns.has(turnId)) {
        state.completedTurns.set(turnId, {
          id: turnId,
          status: target.status,
          error: target.error || null,
          completedAt: target.completedAt,
          lastAgentMessage: lastAgentTextFromTurn(target),
        })
      }
    }
    this._touch(state)
    this._wakeWaiters(threadId)
  }

  _waitResult(threadId, state, evaluation, { completed, timedOut }) {
    const summary = state.summary
    let stateName = summary?.state || 'not_loaded'
    if (evaluation.activeTurnId) stateName = 'running'
    let error = evaluation.error || null
    if (error && typeof error === 'string') error = { code: 'codex_error', message: clampText(error, 1000) }
    else if (isRecord(error) && typeof error.message === 'string') {
      error = { code: typeof error.code === 'string' ? error.code : 'codex_error', message: clampText(error.message, 1000) }
    } else if (error !== null) error = null
    const lastAgentMessage = typeof evaluation.lastAgentMessage === 'string'
      ? evaluation.lastAgentMessage
      : state.lastAgentMessage || ''
    return {
      threadId,
      state: stateName,
      activeTurnId: evaluation.activeTurnId ?? state.activeTurnId ?? null,
      completed: Boolean(completed),
      timedOut: Boolean(timedOut),
      error,
      lastAgentMessage: clampText(lastAgentMessage, MAX_AGENT_TEXT),
      pendingApprovals: this.getPendingApprovals(threadId),
    }
  }

  _waitForThreadEvent(threadId, timeoutMs) {
    if (this._closing || this._closed || !this._ready) {
      return Promise.reject(makeError('Codex app-server is not ready', 'not_ready'))
    }
    return new Promise((resolve) => {
      const waiter = { threadId, resolved: false }
      const finish = () => {
        if (waiter.resolved) return
        waiter.resolved = true
        clearTimeout(timer)
        this._waiters.delete(waiter)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(1, timeoutMs))
      if (typeof timer.unref === 'function') timer.unref()
      waiter.resolve = finish
      this._waiters.add(waiter)
    })
  }

  _wakeWaiters(threadId) {
    if (this._waiters.size === 0) return
    for (const waiter of [...this._waiters]) {
      if (!threadId || waiter.threadId === threadId) waiter.resolve?.()
    }
  }

  _wakeAllWaiters() {
    if (this._waiters.size === 0) return
    for (const waiter of [...this._waiters]) waiter.resolve?.()
  }

  /* --------------------------- thread mutex ----------------------------- */

  async _withThreadLock(threadId, fn) {
    const previous = this._threadLocks.get(threadId) || Promise.resolve()
    let release
    const current = new Promise((resolve) => { release = resolve })
    const tail = previous.then(() => current, () => current)
    this._threadLocks.set(threadId, tail)
    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this._threadLocks.get(threadId) === tail) this._threadLocks.delete(threadId)
    }
  }

  /* ------------------------ misc list/items helpers --------------------- */

  async _fetchItemsList(threadId, turnId) {
    const items = []
    let cursor = null
    let pages = 0
    do {
      const params = { threadId, turnId, limit: 100, sortDirection: 'asc' }
      if (cursor) params.cursor = cursor
      const result = await this._call('thread/items/list', params)
      const data = Array.isArray(result?.data) ? result.data : []
      for (const entry of data) {
        if (isRecord(entry) && isRecord(entry.item)) items.push(entry.item)
        else if (isRecord(entry)) items.push(entry)
      }
      cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null
      pages += 1
    } while (cursor && pages < 5 && items.length < MAX_ITEMS * 2)
    return items
  }
}

function cloneApprovalView(view) {
  const v = isRecord(view) ? view : {}
  return {
    requestId: String(v.requestId ?? ''),
    threadId: stringOrEmpty(v.threadId),
    turnId: stringOrEmpty(v.turnId),
    method: stringOrEmpty(v.method),
    kind: typeof v.kind === 'string' && v.kind ? v.kind : 'other',
    title: typeof v.title === 'string' ? v.title : 'Codex approval request',
    detail: typeof v.detail === 'string' ? v.detail : '',
    params: isRecord(v.params) ? boundJsonValue(v.params, { maxString: 2000, maxArray: 30, maxKeys: 40, maxDepth: 5, maxBytes: MAX_APPROVAL_PARAMS_BYTES }) : {},
  }
}

export default CodexSessionManager
