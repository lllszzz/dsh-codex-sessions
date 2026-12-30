// Static and mocked-runtime checks for client.js.
//
// The browser module cannot be imported as ESM (it registers through
// window.__ModuleLoader__ and requires react at factory time), so this file:
//   1. loads it with a capture-only window.__ModuleLoader__;
//   2. applies it against a fake locale/slots context;
//   3. renders the real page component with a tiny hook-capable React shim and
//      a fake same-origin Host API, then drives list/thread/send/batch/start/
//      interrupt/approval/polling flows.
//
// Run with: node --test tests/client-static.mjs  (or `node tests/client-static.mjs`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.join(HERE, '..', 'client.js');
const CLIENT_SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8');

const NS = 'dsh-codex-sessions';
const PANEL_ID = 'codex-sessions';
const ALLOWED_TOKENS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-idle-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
]);

/* --------------------------------------------------------------------------
 * Source helpers
 * ------------------------------------------------------------------------ */
function stripComments(source) {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return noBlock.replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function captureLoader() {
  const captured = { definition: null };
  const window = {
    __ModuleLoader__: {
      load(definition) {
        captured.definition = definition;
      },
    },
  };
  // eslint-disable-next-line no-new-func
  const run = new Function('window', CLIENT_SOURCE);
  run(window);
  return captured.definition;
}

/* --------------------------------------------------------------------------
 * Tiny React shim: createElement + hooks + effect cleanup, enough for the
 * components in client.js (no JSX, no class components, no context).
 * ------------------------------------------------------------------------ */
function makeMiniReact() {
  const Fragment = Symbol('Fragment');
  const instances = new Map();
  let rootType = null;
  let rootProps = null;
  let tree = null;
  let scheduled = false;
  let rendering = false;
  let unmounted = false;
  let currentInstance = null;
  let pendingEffects = [];

  function sameDeps(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  function createElement(type, props, ...children) {
    const own = props ? Object.assign({}, props) : {};
    if (children.length === 1) own.children = children[0];
    else if (children.length > 1) own.children = children;
    return { type, props: own, key: own.key === undefined ? null : own.key };
  }

  function instanceFor(pathKey, type) {
    let inst = instances.get(pathKey);
    if (inst && inst.type !== type) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch { /* ignore */ }
        }
      }
      inst = null;
    }
    if (!inst) {
      inst = { type, hooks: [], hookIndex: 0 };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  function schedule() {
    if (unmounted || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!unmounted) flush();
    });
  }

  function flush() {
    if (rendering || unmounted) return;
    rendering = true;
    pendingEffects = [];
    try {
      tree = renderNode({ type: rootType, props: rootProps, key: null }, 'root');
    } finally {
      rendering = false;
    }
    const effects = pendingEffects;
    pendingEffects = [];
    for (const effect of effects) runEffect(effect);
  }

  function pushFlat(out, node) {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const entry of node) pushFlat(out, entry);
      return;
    }
    out.push(node);
  }

  function renderNode(node, nodePath) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') {
      return { tag: '#text', text: String(node), props: {}, children: [] };
    }
    if (Array.isArray(node)) {
      const out = [];
      for (let i = 0; i < node.length; i += 1) pushFlat(out, renderNode(node[i], nodePath + '/' + i));
      return out;
    }
    if (typeof node !== 'object' || typeof node.type === 'undefined') return null;
    const type = node.type;
    const props = node.props || {};
    if (type === Fragment) return renderNode(props.children, nodePath + '/frag');
    if (typeof type === 'function') {
      const name = type.name || 'Component';
      const compPath = nodePath + '/' + name + (node.key != null ? ':' + String(node.key) : '');
      const inst = instanceFor(compPath, type);
      inst.hookIndex = 0;
      const saved = currentInstance;
      currentInstance = inst;
      let output;
      try {
        output = type(props);
      } finally {
        currentInstance = saved;
      }
      return renderNode(output, compPath + '/out');
    }
    const outProps = Object.assign({}, props);
    const children = [];
    const childPath = nodePath + '/' + String(type) + (node.key != null ? ':' + String(node.key) : '');
    pushFlat(children, renderNode(props.children, childPath + '/children'));
    delete outProps.children;
    delete outProps.key;
    return { tag: type, props: outProps, children };
  }

  function useState(initial) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    let hook = inst.hooks[idx];
    if (!hook) {
      const value = typeof initial === 'function' ? initial() : initial;
      hook = { kind: 'state', value };
      hook.set = (next) => {
        const value2 = typeof next === 'function' ? next(hook.value) : next;
        if (Object.is(value2, hook.value)) return;
        hook.value = value2;
        schedule();
      };
      inst.hooks[idx] = hook;
    }
    return [hook.value, hook.set];
  }

  function useRef(initial) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    if (!inst.hooks[idx]) inst.hooks[idx] = { kind: 'ref', current: initial };
    return inst.hooks[idx];
  }

  function useMemo(factory, deps) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    const previous = inst.hooks[idx];
    if (previous && previous.kind === 'memo' && sameDeps(previous.deps, deps)) return previous.value;
    const value = factory();
    inst.hooks[idx] = { kind: 'memo', value, deps };
    return value;
  }

  function useCallback(fn, deps) {
    return useMemo(() => fn, deps);
  }

  function useEffect(fn, deps) {
    const inst = currentInstance;
    const idx = inst.hookIndex;
    inst.hookIndex += 1;
    let hook = inst.hooks[idx];
    if (!hook) {
      hook = { kind: 'effect', deps: null, cleanup: null };
      inst.hooks[idx] = hook;
    }
    const nextDeps = Array.isArray(deps) ? deps : null;
    const changed = nextDeps === null || !sameDeps(hook.deps, nextDeps);
    if (changed) {
      hook.deps = nextDeps;
      pendingEffects.push({ hook, fn });
    }
  }

  function runEffect(effect) {
    const { hook, fn } = effect;
    if (typeof hook.cleanup === 'function') {
      try { hook.cleanup(); } catch { /* ignore */ }
      hook.cleanup = null;
    }
    const cleanup = fn();
    hook.cleanup = typeof cleanup === 'function' ? cleanup : null;
  }

  function unmount() {
    unmounted = true;
    for (const inst of instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try { hook.cleanup(); } catch { /* ignore */ }
          hook.cleanup = null;
        }
      }
    }
    instances.clear();
  }

  function mount(component, props) {
    unmounted = false;
    rootType = component;
    rootProps = props || {};
    flush();
    return { tree: () => tree, unmount };
  }

  const React = { createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback };
  return Object.assign(React, { mount });
}

/* --------------------------------------------------------------------------
 * Tree queries and event simulation
 * ------------------------------------------------------------------------ */
function* walk(node) {
  if (!node) return;
  yield node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) yield* walk(child);
  }
}

function textOf(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text;
  let out = '';
  if (Array.isArray(node.children)) {
    for (const child of node.children) out += textOf(child);
  }
  return out;
}

function visibleText(root) {
  if (!root) return '';
  if (root.tag === '#text') return root.text;
  if (root.tag === 'style' || root.tag === 'script') return '';
  let out = '';
  if (Array.isArray(root.children)) {
    for (const child of root.children) out += visibleText(child);
  }
  return out;
}

function allNodes(root, predicate) {
  const out = [];
  for (const node of walk(root)) {
    if (node.tag !== '#text' && predicate(node)) out.push(node);
  }
  return out;
}

function hasClass(node, cls) {
  return Boolean(node && node.props && typeof node.props.className === 'string'
    && node.props.className.split(/\s+/).includes(cls));
}

function byClass(root, cls) {
  return allNodes(root, (node) => hasClass(node, cls));
}

function byClassOne(root, cls) {
  const found = byClass(root, cls);
  assert.equal(found.length, 1, `expected exactly one .${cls}, found ${found.length}`);
  return found[0];
}

function byTag(root, tag) {
  return allNodes(root, (node) => node.tag === tag);
}

function buttonWithText(root, text, scope) {
  const search = scope || root;
  const matches = byTag(search, 'button').filter((button) => textOf(button).includes(text));
  return matches;
}

function click(node) {
  assert.ok(node, 'click target exists');
  assert.equal(typeof node.props.onClick, 'function', 'click target has onClick');
  node.props.onClick({ preventDefault() {}, stopPropagation() {}, target: {} });
}

function changeValue(node, value) {
  assert.ok(node, 'change target exists');
  assert.equal(typeof node.props.onChange, 'function', 'change target has onChange');
  node.props.onChange({ target: { value } });
}

function keyDown(node, extra) {
  assert.ok(node, 'keydown target exists');
  assert.equal(typeof node.props.onKeyDown, 'function', 'keydown target has onKeyDown');
  let prevented = false;
  node.props.onKeyDown(Object.assign({
    key: 'Enter',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    nativeEvent: { isComposing: false },
    preventDefault() { prevented = true; },
  }, extra || {}));
  return prevented;
}

function submitForm(node) {
  assert.ok(node, 'form exists');
  assert.equal(typeof node.props.onSubmit, 'function', 'form has onSubmit');
  node.props.onSubmit({ preventDefault() {} });
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/* --------------------------------------------------------------------------
 * Fake Host API (same-origin JSON, /codex-sessions/api/*)
 * ------------------------------------------------------------------------ */
function makeResponse(payload, status = 200, contentType = 'application/json') {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    text: async () => raw,
  };
}

function fillTemplate(template, params) {
  if (typeof template !== 'string') return '';
  if (!params || typeof params !== 'object') return template;
  return template.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ));
}

function makeFixture() {
  const nowSec = Math.floor(Date.now() / 1000);
  const approval1 = {
    requestId: 'req-1',
    threadId: 'thr-a',
    turnId: 'turn-1',
    method: 'item/commandExecution/requestApproval',
    kind: 'command',
    title: 'Run npm test in /home/user/proj-a',
    detail: 'Command: npm test\ncwd: /home/user/proj-a',
    params: { command: 'npm test', cwd: '/home/user/proj-a' },
  };
  const approval2 = {
    requestId: 'req-2',
    threadId: 'thr-b',
    turnId: 'turn-b2',
    method: 'item/fileChange/requestApproval',
    kind: 'fileChange',
    title: 'Edit src/parser.ts',
    detail: 'Changes 3 files',
    params: { changes: [{ path: 'src/parser.ts', kind: 'update' }] },
  };
  const sessionA = {
    id: 'thr-a',
    name: 'Fix build',
    preview: 'Investigate failing tests',
    cwd: '/home/user/proj-a',
    model: 'gpt-5-codex',
    modelProvider: 'openai',
    state: 'running',
    status: { type: 'active', activeFlags: ['waitingOnApproval'] },
    loaded: true,
    running: true,
    activeTurnId: 'turn-2',
    createdAt: nowSec - 7200,
    updatedAt: nowSec - 120,
    source: 'app-server',
  };
  const sessionB = {
    id: 'thr-b',
    name: 'Refactor parser',
    preview: 'Split parser module',
    cwd: '/home/user/proj-b',
    model: 'gpt-5-codex',
    modelProvider: 'openai',
    state: 'idle',
    status: { type: 'idle' },
    loaded: true,
    running: false,
    activeTurnId: null,
    createdAt: nowSec - 90000,
    updatedAt: nowSec - 3600,
    source: 'app-server',
  };
  const sessionC = {
    id: 'thr-c',
    name: '',
    preview: 'Write docs for API endpoints',
    cwd: '/tmp/proj-c',
    model: '',
    modelProvider: '',
    state: 'not_loaded',
    status: { type: 'notLoaded' },
    loaded: false,
    running: false,
    activeTurnId: null,
    createdAt: nowSec - 20,
    updatedAt: nowSec - 20,
    source: 'app-server',
  };
  const turnsA = [
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: nowSec - 600,
      completedAt: nowSec - 500,
      error: null,
      items: [
        { id: 'i1', type: 'userMessage', text: '请修复失败的构建' },
        { id: 'i2', type: 'reasoning', summary: '检查测试日志', content: '先看 npm test 输出，再定位失败断言。' },
        { id: 'i3', type: 'agentMessage', text: '我先运行测试并检查构建日志。', phase: 'commentary' },
        {
          id: 'i4',
          type: 'commandExecution',
          command: 'npm test',
          cwd: '/home/user/proj-a',
          status: 'completed',
          exitCode: 1,
          output: 'FAIL tests/build.test.ts\nExpected 2, got 3',
          live: false,
        },
        {
          id: 'i5',
          type: 'fileChange',
          status: 'completed',
          changes: [
            { path: 'src/build.ts', kind: 'update' },
            { path: 'src/new.ts', kind: 'add' },
            { path: 'src/old.ts', kind: 'delete' },
          ],
        },
        {
          id: 'i6',
          type: 'mcpToolCall',
          server: 'docs',
          tool: 'search',
          status: 'completed',
          arguments: { query: 'build' },
          result: { items: ['a', 'b'] },
        },
        {
          id: 'i7',
          type: 'dynamicToolCall',
          tool: 'lint',
          status: 'completed',
          arguments: { fix: false },
          output: 'no issues',
        },
        { id: 'i8', type: 'webSearch', query: 'typescript assertion error' },
        { id: 'i9', type: 'plan', text: '1. 复现\n2. 修复\n3. 验证' },
        {
          id: 'i10',
          type: 'collabAgentToolCall',
          tool: 'spawn',
          status: 'inProgress',
          receiverThreadIds: ['thr-child-1234567890'],
          agentsStates: { 'thr-child-1234567890': { status: 'running' } },
        },
        { id: 'i11', type: 'other', label: 'TodoList', summary: '3 items' },
        { id: 'i12', type: 'other', label: 'contextCompaction', summary: 'Context compacted' },
      ],
    },
    {
      id: 'turn-2',
      status: 'inProgress',
      startedAt: nowSec - 30,
      completedAt: null,
      error: null,
      items: [
        { id: 'i13', type: 'agentMessage', text: '正在补充回归测试…', phase: 'commentary', live: true },
        {
          id: 'i14',
          type: 'commandExecution',
          command: 'npm run test:coverage',
          cwd: '/home/user/proj-a',
          status: 'inProgress',
          output: 'PASS so far',
          live: true,
        },
      ],
    },
  ];
  const turnsB = [
    {
      id: 'turn-b1',
      status: 'completed',
      items: [
        { id: 'b1', type: 'userMessage', text: '重构解析器' },
        { id: 'b2', type: 'agentMessage', text: '已拆分解析器模块。', phase: 'final_answer' },
      ],
    },
  ];
  const threads = new Map([
    ['thr-a', { thread: sessionA, turns: turnsA, pendingApprovals: [approval1], truncated: false }],
    ['thr-b', { thread: sessionB, turns: turnsB, pendingApprovals: [], truncated: false }],
    ['thr-c', { thread: sessionC, turns: [], pendingApprovals: [], truncated: false }],
  ]);
  return {
    state: {
      sessions: [sessionA, sessionB, sessionC],
      pendingApprovals: [approval1, approval2],
      status: { ready: true, codexPath: '/usr/local/bin/codex', activeThreads: 1, pendingApprovals: 2 },
      defaults: { defaultCwd: '/home/user/workspace', readTurns: 20 },
      warnings: ['Codex 运行在本地 app-server 模式。'],
    },
    threads,
    approval1,
    approval2,
  };
}

function createFakeServer(options = {}) {
  const fixture = options.fixture || makeFixture();
  const state = fixture.state;
  const threads = fixture.threads;
  const calls = [];
  const handlers = {};
  const nextIdCounter = { value: 0 };

  function stateBody() {
    return {
      ok: true,
      sessions: state.sessions,
      pendingApprovals: state.pendingApprovals,
      status: state.status,
      defaults: state.defaults,
      warnings: state.warnings,
    };
  }

  async function fetchImpl(url, init = {}) {
    const href = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    const headers = init.headers || {};
    let body;
    if (typeof init.body === 'string' && init.body !== '') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const parsed = new URL(href, 'http://127.0.0.1');
    const route = parsed.pathname.replace(/^\/codex-sessions\/api\//, '');
    const query = Object.fromEntries(parsed.searchParams.entries());
    calls.push({
      url: href,
      route,
      method,
      body,
      headers,
      query,
      signal: init.signal,
      credentials: init.credentials,
      cache: init.cache,
    });
    if (init.signal && init.signal.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const override = handlers[route];
    if (typeof override === 'function') {
      const result = await override({ method, body, query, state, threads, calls, stateBody });
      if (result && typeof result === 'object' && result.throw) throw result.throw;
      if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'raw')) {
        return makeResponse(result.raw, result.status ?? 200, result.contentType || 'text/html');
      }
      if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'body')) {
        return makeResponse(result.body, result.status ?? 200, result.contentType || 'application/json');
      }
    }
    if (route === 'state' && method === 'GET') return makeResponse(stateBody());
    if (route === 'thread' && method === 'GET') {
      const id = query.id || '';
      const entry = threads.get(id);
      if (!entry) return makeResponse({ ok: false, error: { code: 'not_found', message: 'unknown thread ' + id } }, 404);
      return makeResponse({
        ok: true,
        thread: entry.thread,
        turns: entry.turns,
        pendingApprovals: entry.pendingApprovals || [],
        truncated: entry.truncated === true,
      });
    }
    if (route === 'send' && method === 'POST') {
      return makeResponse({
        ok: true,
        result: {
          threadId: body.threadId,
          turnId: 'turn-sent',
          mode: body.mode === 'steer' ? 'steer' : 'new-turn',
          status: 'inProgress',
        },
      });
    }
    if (route === 'send-batch' && method === 'POST') {
      nextIdCounter.value += 1;
      return makeResponse({
        ok: true,
        results: (body.targets || []).map((target, index) => ({
          threadId: target.threadId,
          ok: true,
          mode: index % 2 === 0 ? 'steer' : 'new-turn',
          turnId: 'turn-batch-' + nextIdCounter.value + '-' + index,
          status: 'inProgress',
        })),
      });
    }
    if (route === 'start' && method === 'POST') {
      return makeResponse({
        ok: true,
        result: { threadId: 'thread-new', turnId: 'turn-new', mode: 'new-turn', status: 'inProgress' },
      });
    }
    if (route === 'interrupt' && method === 'POST') {
      return makeResponse({ ok: true, result: { threadId: body.threadId, turnId: 'turn-2', interrupted: true } });
    }
    if (route === 'approval' && method === 'POST') {
      return makeResponse({ ok: true });
    }
    return makeResponse('<html><body>Not Found</body></html>', 404, 'text/html');
  }

  return { fetch: fetchImpl, calls, handlers, state, threads, stateBody, fixture };
}

/* --------------------------------------------------------------------------
 * Environment + plugin boot
 * ------------------------------------------------------------------------ */
function createEnv(server) {
  const intervals = [];
  const listeners = {};
  const storage = new Map();
  const clipboard = { text: null, writeText: async (value) => { clipboard.text = value; } };
  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners[type]) return;
      listeners[type] = listeners[type].filter((entry) => entry !== fn);
    },
  };
  const real = {
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    navigatorDescriptor: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  let navigatorStubbed = false;
  globalThis.fetch = server.fetch;
  globalThis.setInterval = (fn, ms) => {
    const id = intervals.length + 1;
    intervals.push({ id, fn, ms });
    return id;
  };
  globalThis.clearInterval = (id) => {
    const index = intervals.findIndex((entry) => entry.id === id);
    if (index >= 0) intervals.splice(index, 1);
  };
  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true, writable: true });
    navigatorStubbed = true;
  } catch {
    navigatorStubbed = false;
  }
  function restore() {
    globalThis.fetch = real.fetch;
    globalThis.setInterval = real.setInterval;
    globalThis.clearInterval = real.clearInterval;
    globalThis.document = real.document;
    globalThis.localStorage = real.localStorage;
    if (real.navigatorDescriptor) {
      try { Object.defineProperty(globalThis, 'navigator', real.navigatorDescriptor); } catch { /* ignore */ }
    } else if (navigatorStubbed) {
      try { delete globalThis.navigator; } catch { /* ignore */ }
    }
  }
  return {
    intervals,
    listeners,
    document: doc,
    storage,
    clipboard,
    navigatorStubbed,
    restore,
    fireVisibility() {
      for (const fn of listeners.visibilitychange || []) fn();
    },
  };
}

function createPlugin(react, options = {}) {
  const localeState = {
    active: options.active || 'zh',
    dicts: {},
    ns: null,
    registrations: [],
    rawMode: options.rawMode || 'normal',
  };
  const registrations = { sidebar: [], main: [] };
  const injectedKeys = [];
  const effects = [];
  const rawT = (key, params) => {
    if (localeState.rawMode === 'missing') return key;
    if (localeState.rawMode === 'throws') throw new Error('locale broken');
    const dict = localeState.dicts[localeState.ns] && localeState.dicts[localeState.ns][localeState.active];
    const template = dict && dict[key];
    return typeof template === 'string' ? fillTemplate(template, params) : key;
  };
  const ctx = {
    effect(fn, label) {
      const disposer = fn();
      effects.push({ label, disposer });
      return () => { if (typeof disposer === 'function') disposer(); };
    },
    locale: {
      getLocale: () => ({ active: localeState.active }),
      bind: () => rawT,
      register(ns, dicts) {
        localeState.ns = ns;
        localeState.dicts[ns] = dicts;
        localeState.registrations.push({ ns, dicts });
        return () => {};
      },
    },
    slots: {
      inject(key, callback) {
        injectedKeys.push(key);
        return callback();
      },
      register(registration, component) {
        const entry = { options: registration, component };
        if (registration.name === 'main') registrations.main.push(entry);
        else registrations.sidebar.push(entry);
        return () => {};
      },
    },
  };
  const definition = captureLoader();
  assert.ok(definition, 'window.__ModuleLoader__.load registered a definition');
  const module = definition.factory((name) => {
    if (name !== 'react') throw new Error('unexpected require: ' + name);
    return react;
  });
  module.apply(ctx);
  return { definition, module, ctx, localeState, registrations, injectedKeys, effects, rawT };
}

async function runApp(fn, options = {}) {
  const react = makeMiniReact();
  const server = options.server || createFakeServer(options.serverOptions || {});
  const env = createEnv(server);
  let app = null;
  try {
    const plugin = createPlugin(react, options.pluginOptions || {});
    const mainEntry = plugin.registrations.main[0];
    assert.ok(mainEntry, 'main registration exists');
    const injected = typeof mainEntry.options.inject === 'function' ? mainEntry.options.inject() : {};
    const translate = injected.translate || ((key, params) => fillTemplate(key, params));
    app = react.mount(mainEntry.component, Object.assign({}, injected, { translate, t: plugin.rawT }));
    await settle(options.settleRounds || 8);
    await fn({
      react,
      server,
      env,
      plugin,
      app,
      translate,
      root: () => app.tree(),
      calls: server.calls,
      stateCalls: () => server.calls.filter((call) => call.route === 'state'),
      threadCalls: () => server.calls.filter((call) => call.route === 'thread'),
      posts: (route) => server.calls.filter((call) => call.route === route && call.method === 'POST'),
    });
  } finally {
    if (app) {
      try { app.unmount(); } catch { /* ignore */ }
    }
    env.restore();
  }
}

/* --------------------------------------------------------------------------
 * Static contract tests
 * ------------------------------------------------------------------------ */
test('static: syntax, loader id, inject list, and pure-React dependency', () => {
  const check = spawnSync(process.execPath, ['--check', CLIENT_PATH], { encoding: 'utf8' });
  assert.equal(check.status, 0, `node --check failed: ${check.stderr}`);
  assert.match(CLIENT_SOURCE, /window\.__ModuleLoader__\.load\(\{\s*id:\s*'dsh-codex-sessions'/);
  assert.match(CLIENT_SOURCE, /inject:\s*\['locale',\s*'slots'\]/);
  const requires = [...CLIENT_SOURCE.matchAll(/require\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.deepEqual([...new Set(requires)], ["'react'"]);
  assert.ok(!CLIENT_SOURCE.includes('@deepseek-ai/'), 'no DSH runtime package references');
  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'no ES import statements');
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'no ES export statements');
});

test('static: defensive DOM usage, endpoints, query shapes, and polling cadence', () => {
  const code = stripComments(CLIENT_SOURCE);
  // No DOM writes outside the component, no portals/iframes, no raw HTML sinks.
  for (const forbidden of ['document.body', 'createPortal', 'dangerouslySetInnerHTML', 'innerHTML', 'iframe', 'document.write', 'appendChild']) {
    assert.ok(!code.includes(forbidden), `unexpected ${forbidden}`);
  }
  const documentUses = [...code.matchAll(/document\.([A-Za-z]+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(documentUses)].sort(), ['addEventListener', 'hidden', 'removeEventListener']);
  // Host routes and semantics.
  for (const needle of [
    "'/codex-sessions/api'",
    "'/state?limit='",
    "'&archived=0'",
    "'/thread?id='",
    "'&turns='",
    "'/send'",
    "'/send-batch'",
    "'/start'",
    "'/interrupt'",
    "'/approval'",
    "credentials: 'same-origin'",
    "cache: 'no-store'",
    "'content-type'",
    "'application/json'",
  ]) {
    assert.ok(code.includes(needle), `missing ${needle}`);
  }
  assert.match(code, /const STATE_LIMIT = 1000;/);
  assert.ok(!/limit=50\b/.test(code), 'must not hard-code the 50-row list limit');
  assert.match(code, /const POLL_STATE_MS = 2500;/);
  assert.match(code, /const POLL_THREAD_MS = 1200;/);
  assert.match(code, /document\.hidden === true/);
  assert.match(code, /visibilitychange/);
  assert.match(code, /AbortController/);
  assert.match(code, /if \(flight\.busy\)/);
  for (const decision of ["'accept'", "'acceptForSession'", "'decline'"]) {
    assert.ok(code.includes(decision), `missing approval decision ${decision}`);
  }
});

test('static: theme tokens, palette hygiene, and dcs- class scoping', () => {
  const code = stripComments(CLIENT_SOURCE);
  const tokens = new Set([...code.matchAll(/--dsw-[a-z0-9-]+/g)].map((match) => match[0]));
  assert.deepEqual([...tokens].filter((token) => !ALLOWED_TOKENS.has(token)), [], 'only allowed --dsw-alias-* tokens');
  assert.ok(tokens.size >= 8, 'uses theme tokens');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(code), 'no hard-coded hex colors');
  assert.ok(!/\brgba?\(/.test(code), 'no hard-coded rgb colors');
  assert.ok(!/\bhsla?\(/.test(code), 'no hard-coded hsl colors');
  // Every static className token is a dcs- class.
  const jsClasses = new Set();
  for (const match of code.matchAll(/className:\s*'([^']+)'/g)) {
    for (const token of match[1].split(/\s+/)) {
      if (token !== '') jsClasses.add(token);
    }
  }
  assert.ok(jsClasses.size > 100, 'class inventory is populated');
  for (const token of jsClasses) {
    assert.ok(token.startsWith('dcs-'), `class ${token} must be prefixed dcs-`);
  }
  const cssStart = code.indexOf('const STYLE_CSS = `');
  const cssEnd = code.indexOf('`;', cssStart);
  assert.ok(cssStart > 0 && cssEnd > cssStart, 'STYLE_CSS exists');
  const css = code.slice(cssStart, cssEnd);
  const cssClasses = new Set([...css.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)].map((match) => match[1]));
  for (const token of cssClasses) assert.ok(token.startsWith('dcs-'), `CSS class .${token} must be prefixed dcs-`);
  const missingCss = [...jsClasses].filter((token) => !cssClasses.has(token));
  assert.deepEqual(missingCss, [], 'every rendered class has a CSS rule');
});

test('static: dictionary balance and every literal translate key exists', () => {
  const react = makeMiniReact();
  const plugin = createPlugin(react);
  const registered = plugin.localeState.registrations;
  assert.equal(registered.length, 1);
  const { ns, dicts } = registered[0];
  assert.equal(ns, NS);
  assert.deepEqual(Object.keys(dicts).sort(), ['en', 'zh']);
  const zhKeys = Object.keys(dicts.zh);
  const enKeys = Object.keys(dicts.en);
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), 'zh/en key sets match');
  assert.ok(zhKeys.length > 150, 'dictionary is complete');
  for (const key of zhKeys) {
    assert.equal(typeof dicts.zh[key], 'string');
    assert.equal(typeof dicts.en[key], 'string');
    assert.ok(dicts.zh[key].trim() !== '', `zh ${key} not empty`);
    assert.ok(dicts.en[key].trim() !== '', `en ${key} not empty`);
  }
  const used = new Set();
  for (const match of CLIENT_SOURCE.matchAll(/\bt\('([^']+)'/g)) used.add(match[1]);
  for (const match of CLIENT_SOURCE.matchAll(/translate\('([^']+)'/g)) used.add(match[1]);
  const missing = [...used].filter((key) => !Object.prototype.hasOwnProperty.call(dicts.zh, key));
  assert.deepEqual(missing, [], 'every literal translate key is defined');
  const unused = zhKeys.filter((key) => !used.has(key));
  assert.deepEqual(unused, [], 'no unused dictionary keys');
});

/* --------------------------------------------------------------------------
 * Plugin registration tests
 * ------------------------------------------------------------------------ */
test('apply: registers dictionaries, sidebar panel, main panel, and label fallback', () => {
  const react = makeMiniReact();
  const plugin = createPlugin(react);
  assert.deepEqual(plugin.module.inject, ['locale', 'slots']);
  assert.deepEqual(plugin.injectedKeys, ['sidebar.panellist', 'main']);
  assert.equal(plugin.registrations.sidebar.length, 1);
  assert.equal(plugin.registrations.main.length, 1);

  const sidebar = plugin.registrations.sidebar[0];
  assert.equal(sidebar.options.name, 'sidebar.panellist');
  assert.equal(sidebar.options.id, PANEL_ID);
  assert.equal(sidebar.options.order, 30);
  assert.equal(sidebar.options.locale, NS);
  assert.equal(typeof sidebar.options.label, 'function');
  assert.equal(sidebar.component.name, 'CodexSessionsIcon');
  const icon = sidebar.component({ size: 20, active: true });
  assert.equal(icon.type, 'svg');
  assert.equal(icon.props.width, 20);
  assert.equal(icon.props.height, 20);
  assert.equal(icon.props['aria-hidden'], true);
  assert.equal(icon.props.stroke, 'currentColor');

  const main = plugin.registrations.main[0];
  assert.equal(main.options.name, 'main');
  assert.equal(main.options.key, PANEL_ID);
  assert.equal(main.options.locale, NS);
  assert.equal(main.component.name, 'CodexSessionsPage');
  const injected = main.options.inject();
  assert.equal(typeof injected.translate, 'function');

  assert.equal(sidebar.options.label(), 'Codex 会话');
  plugin.localeState.active = 'en';
  assert.equal(sidebar.options.label(), 'Codex sessions');
  assert.equal(injected.translate('list.dispatch'), 'Dispatch in parallel');
  assert.equal(injected.translate('ready.running', { n: 3 }), '3 running');
  plugin.localeState.active = 'zh';
  assert.equal(injected.translate('ready.running', { n: 3 }), '运行中 3');
});

test('apply: bound translate falls back to local dictionaries when the locale service misses or throws', () => {
  const react = makeMiniReact();
  for (const rawMode of ['missing', 'throws']) {
    const plugin = createPlugin(react, { rawMode });
    const injected = plugin.registrations.main[0].options.inject();
    const translate = injected.translate;
    // rawT always misses here, so the fallback dictionary must supply text.
    assert.equal(translate('panel'), 'Codex 会话', rawMode);
    assert.equal(translate('ready.running', { n: 2 }), '运行中 2', rawMode);
    plugin.localeState.active = 'en';
    assert.equal(translate('panel'), 'Codex sessions', rawMode);
    assert.equal(translate('composer.hint'), 'Enter to send · Shift+Enter for a new line · picks a new turn or steers the active one', rawMode);
    // A key in neither dictionary degrades to the key, never to a crash/undefined.
    assert.equal(translate('nope.missing.key'), 'nope.missing.key', rawMode);
  }
});

test('apply: registers dictionaries through ctx.effect with a diagnostics label', () => {
  const react = makeMiniReact();
  const plugin = createPlugin(react);
  assert.equal(plugin.effects.length, 1);
  assert.match(plugin.effects[0].label, /dictionaries/);
  assert.equal(typeof plugin.effects[0].disposer, 'function');
});

/* --------------------------------------------------------------------------
 * Runtime tests over the real page component
 * ------------------------------------------------------------------------ */
function rowFor(root, title) {
  const rows = byClass(root, 'dcs-row');
  const row = rows.find((candidate) => textOf(candidate).includes(title));
  assert.ok(row, `session row for ${title}`);
  return row;
}

function selectRow(root, title) {
  const row = rowFor(root, title);
  const input = byClass(row, 'dcs-check')[0];
  assert.ok(input, 'row checkbox');
  input.props.onChange({ target: { checked: true } });
}

function openRow(root, title) {
  const row = rowFor(root, title);
  const main = byClass(row, 'dcs-row-main')[0];
  assert.ok(main, 'row main button');
  click(main);
}

function composerTextarea(root) {
  const areas = byClass(root, 'dcs-textarea');
  assert.ok(areas.length >= 1, 'composer textarea exists');
  return areas[areas.length - 1];
}

test('runtime: initial render shows header, session rows, approvals, and the focused transcript', async () => {
  await runApp(async ({ root, env, stateCalls, threadCalls, calls }) => {
    const r = root();
    const text = visibleText(r);
    assert.equal(r.props.className, 'dcs-root');
    assert.equal(r.props['data-pane'], 'list');
    assert.equal(byTag(r, 'style').length, 1, 'one scoped style element inside the root');
    assert.ok(textOf(byTag(r, 'style')[0]).includes('.dcs-root'));

    // Header: title, readiness, warning, refresh, new session, search.
    assert.ok(text.includes('Codex 会话'));
    assert.ok(text.includes('Codex 已就绪'));
    assert.ok(text.includes('运行中 1'));
    assert.ok(text.includes('Codex 运行在本地 app-server 模式。'));
    assert.ok(buttonWithText(r, '刷新').length >= 1);
    assert.ok(buttonWithText(r, '新建会话').length >= 1);
    assert.equal(byClass(r, 'dcs-search').length, 1);
    assert.equal(byTag(byClass(r, 'dcs-search')[0], 'input')[0].props['aria-label'], '搜索会话');

    // Requests: one state poll (large limit, archived=0), one focused thread.
    const stateCallsList = stateCalls();
    assert.equal(stateCallsList.length, 1);
    assert.equal(stateCallsList[0].method, 'GET');
    assert.equal(stateCallsList[0].query.limit, '1000');
    assert.equal(stateCallsList[0].query.archived, '0');
    assert.equal(stateCallsList[0].credentials, 'same-origin');
    assert.equal(stateCallsList[0].cache, 'no-store');
    assert.equal(calls.length, 2);
    const threadCallsList = threadCalls();
    assert.equal(threadCallsList.length, 1);
    assert.equal(threadCallsList[0].query.id, 'thr-a');
    assert.equal(threadCallsList[0].query.turns, '20');
    assert.equal(threadCallsList[0].credentials, 'same-origin');
    assert.deepEqual(env.intervals.map((entry) => entry.ms).sort((a, b) => a - b), [1200, 2500]);

    // Session list rows: title, preview, cwd short, model, relative time, pills.
    const rows = byClass(r, 'dcs-row');
    assert.equal(rows.length, 3);
    const rowA = rowFor(r, 'Fix build');
    const rowB = rowFor(r, 'Refactor parser');
    const rowC = rowFor(r, 'Write docs for API endpoints');
    assert.ok(textOf(rowA).includes('Investigate failing tests'));
    assert.ok(textOf(rowA).includes('…/user/proj-a'));
    assert.ok(textOf(rowA).includes('gpt-5-codex'));
    assert.ok(textOf(rowA).includes('等待审批'));
    assert.ok(textOf(rowA).includes('待审批 1'));
    assert.ok(textOf(rowA).includes('2 分钟前'));
    assert.ok(textOf(rowB).includes('空闲'));
    assert.ok(textOf(rowB).includes('待审批 1'));
    assert.ok(textOf(rowB).includes('1 小时前'));
    assert.ok(textOf(rowC).includes('未加载'));
    assert.ok(!textOf(rowC).includes('待审批'));
    assert.equal(byClass(r, 'dcs-check').length, 4, 'three row checkboxes + select-all');
    assert.equal(byClass(r, 'dcs-row')[0].props['data-focused'], 'true');

    // Pending approvals tray: user-only marker and three decisions per card.
    const approvals = byClass(r, 'dcs-approval');
    assert.equal(approvals.length, 2);
    assert.ok(text.includes('待你审批的 Codex 请求'));
    assert.ok(text.includes('2 条待处理'));
    assert.ok(text.includes('仅限你本人决定 · DSH 代理不会自动批准'));
    const card1 = approvals.find((card) => textOf(card).includes('Run npm test in /home/user/proj-a'));
    const card2 = approvals.find((card) => textOf(card).includes('Edit src/parser.ts'));
    assert.ok(card1 && card2, 'both approval cards present');
    assert.ok(textOf(card1).includes('命令执行'));
    assert.ok(textOf(card2).includes('文件变更'));
    for (const card of [card1, card2]) {
      assert.ok(buttonWithText(card, '允许一次').length === 1);
      assert.ok(buttonWithText(card, '本会话允许').length === 1);
      assert.ok(buttonWithText(card, '拒绝').length === 1);
      for (const button of byTag(card, 'button')) {
        if (['允许一次', '本会话允许', '拒绝'].some((label) => textOf(button).includes(label))) {
          assert.notEqual(button.props.disabled, true);
        }
      }
    }
    // Nested collapsed details: request params are present but the card stays compact.
    const approvalDetails = byClass(card1, 'dcs-details')[0];
    assert.equal(approvalDetails.tag, 'details');
    assert.equal(approvalDetails.props.open, undefined);
    assert.ok(textOf(approvalDetails).includes('npm test'));

    // Focused thread head: title, status, approval pill, interrupt button, meta, copy id.
    const threadHead = byClass(r, 'dcs-thread-head')[0];
    assert.ok(threadHead, 'thread head');
    assert.ok(textOf(threadHead).includes('Fix build'));
    assert.ok(textOf(threadHead).includes('等待审批'));
    assert.ok(textOf(threadHead).includes('待审批 1'));
    assert.ok(textOf(threadHead).includes('/home/user/proj-a'));
    assert.ok(textOf(threadHead).includes('gpt-5-codex'));
    assert.equal(buttonWithText(threadHead, '中断').length, 1);
    assert.equal(byClass(threadHead, 'dcs-copy').length, 1);
    assert.ok(!textOf(threadHead).includes('返回并行派发'));

    // Transcript: every normalized item type, live markers, collapsed reasoning.
    assert.ok(text.includes('请修复失败的构建'));
    assert.ok(text.includes('我先运行测试并检查构建日志。'));
    assert.ok(text.includes('过程说明'));
    assert.ok(text.includes('npm test'));
    assert.ok(text.includes('FAIL tests/build.test.ts'));
    assert.ok(text.includes('退出码 1'));
    assert.ok(text.includes('src/build.ts'));
    assert.ok(text.includes('修改'));
    assert.ok(text.includes('新增'));
    assert.ok(text.includes('删除'));
    assert.ok(text.includes('MCP 工具'));
    assert.ok(text.includes('docs / search'));
    assert.ok(text.includes('工具调用'));
    assert.ok(text.includes('lint'));
    assert.ok(text.includes('no issues'));
    assert.ok(text.includes('网页搜索'));
    assert.ok(text.includes('typescript assertion error'));
    assert.ok(text.includes('计划'));
    assert.ok(text.includes('1. 复现'));
    assert.ok(text.includes('协作代理'));
    assert.ok(text.includes('thr-chil…'));
    assert.ok(text.includes('TodoList'));
    assert.ok(text.includes('3 items'));
    assert.ok(text.includes('上下文已压缩'));
    assert.ok(!text.includes('Context compacted'), 'generic host compaction summary is replaced by the localized row');
    assert.ok(!text.includes('contextCompaction'), 'host-folded compaction does not fall through to the other-event card');
    assert.ok(text.includes('正在补充回归测试…'));
    assert.ok(text.includes('PASS so far'));
    assert.ok(text.includes('进行中'));
    assert.ok(text.includes('实时'));
    assert.equal(byTag(r, 'details').length >= 4, true, 'reasoning/tool/approval details all render as details');
    const reasoning = byClass(r, 'dcs-reasoning')[0];
    assert.ok(reasoning, 'reasoning block');
    assert.equal(reasoning.tag, 'details');
    assert.equal(reasoning.props.open, undefined, 'reasoning is collapsed by default');
    assert.ok(textOf(reasoning).includes('思考过程'));
    assert.ok(textOf(reasoning).includes('检查测试日志'));
    assert.ok(textOf(reasoning).includes('先看 npm test 输出，再定位失败断言。'));
    // Live agent text is visible; the final phase label renders.
    assert.ok(text.includes('最终答复') === false, 'commentary turn has no final answer yet');
    assert.equal(byClass(r, 'dcs-msg-user').length, 1);
    assert.equal(byClass(r, 'dcs-msg-agent').length, 2);
    assert.equal(byClass(r, 'dcs-transcript').length, 1);
    assert.equal(byClass(r, 'dcs-jump').length, 0, 'no jump button while at bottom');
    assert.ok(!text.includes('仅显示最近的内容'), 'no truncation note on a full thread');

    // Running composer hint and interrupt affordance.
    const composer = byClass(r, 'dcs-composer')[0];
    assert.ok(textOf(composer).includes('回合运行中：发送会尝试引导当前回合，否则开启新回合'));
    const area = composerTextarea(r);
    assert.equal(area.props.placeholder, '给 Fix build 发送消息…');
    assert.equal(area.props.value, '');
    assert.equal(buttonWithText(composer, '发送').length, 1);

    // No dispatch/new-session panes are mounted.
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 0);
    assert.equal(byClass(r, 'dcs-form').length, 0);
  });
});

test('runtime: single send (button + Enter / Ctrl+Enter), inline error, recovery, and draft retention', async () => {
  await runApp(async ({ root, server, stateCalls, threadCalls, calls }) => {
    // Empty draft: inline error, no request.
    click(buttonWithText(byClass(root(), 'dcs-composer')[0], '发送')[0]);
    await settle(4);
    assert.equal(calls.filter((call) => call.route === 'send').length, 0);
    assert.ok(visibleText(root()).includes('消息不能为空。'));

    changeValue(composerTextarea(root()), '请继续修复');
    await settle(2);
    const stateBefore = stateCalls().length;
    const threadBefore = threadCalls().length;
    click(buttonWithText(byClass(root(), 'dcs-composer')[0], '发送')[0]);
    await settle();
    let sendCalls = calls.filter((call) => call.route === 'send');
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].method, 'POST');
    assert.equal(sendCalls[0].body.threadId, 'thr-a');
    assert.equal(sendCalls[0].body.text, '请继续修复');
    assert.equal(sendCalls[0].body.mode, 'auto');
    assert.equal(sendCalls[0].headers['content-type'], 'application/json');
    assert.ok(stateCalls().length > stateBefore, 'state refreshed after send');
    assert.ok(threadCalls().length > threadBefore, 'thread refreshed after send');
    assert.equal(composerTextarea(root()).props.value, '', 'draft cleared after success');
    const text = visibleText(root());
    assert.ok(text.includes('已发送，已开启新回合。'));

    // Ctrl+Enter sends the same way and reports steer mode.
    server.handlers.send = async () => ({
      body: { ok: true, result: { threadId: 'thr-a', turnId: 'turn-steer', mode: 'steer', status: 'inProgress' } },
    });
    changeValue(composerTextarea(root()), '快捷键发送');
    await settle(2);
    const prevented = keyDown(composerTextarea(root()), { ctrlKey: true });
    assert.equal(prevented, true);
    await settle();
    sendCalls = calls.filter((call) => call.route === 'send');
    assert.equal(sendCalls.length, 2);
    assert.equal(sendCalls[1].body.text, '快捷键发送');
    assert.equal(composerTextarea(root()).props.value, '');
    assert.ok(visibleText(root()).includes('已发送，已引导当前回合。'));

    // Plain Enter sends too; Shift+Enter and IME composition never send.
    server.handlers.send = async () => ({
      body: { ok: true, result: { threadId: 'thr-a', turnId: 'turn-enter', mode: 'new-turn', status: 'inProgress' } },
    });
    changeValue(composerTextarea(root()), '回车发送');
    await settle(2);
    const shiftPrevented = keyDown(composerTextarea(root()), { shiftKey: true });
    assert.equal(shiftPrevented, false, 'Shift+Enter keeps the newline');
    const composingPrevented = keyDown(composerTextarea(root()), { isComposing: true, nativeEvent: { isComposing: true } });
    assert.equal(composingPrevented, false, 'IME composition never sends');
    assert.equal(calls.filter((call) => call.route === 'send').length, 2, 'Shift/IME keydowns did not send');
    const enterPrevented = keyDown(composerTextarea(root()));
    assert.equal(enterPrevented, true);
    await settle();
    sendCalls = calls.filter((call) => call.route === 'send');
    assert.equal(sendCalls.length, 3);
    assert.equal(sendCalls[2].body.text, '回车发送');
    assert.equal(composerTextarea(root()).props.value, '');

    // Host error: inline error with host detail; draft stays for retry.
    server.handlers.send = async () => ({
      status: 409,
      body: { ok: false, error: { code: 'busy', message: 'thread already has an active turn' } },
    });
    changeValue(composerTextarea(root()), '重试这条');
    await settle(2);
    click(buttonWithText(byClass(root(), 'dcs-composer')[0], '发送')[0]);
    await settle();
    const errorText = visibleText(root());
    assert.ok(errorText.includes('发送失败'));
    assert.ok(errorText.includes('当前有操作正在进行，请稍后重试。'));
    assert.ok(errorText.includes('thread already has an active turn'));
    assert.equal(composerTextarea(root()).props.value, '重试这条', 'draft retained on failure');

    // Recover: next send succeeds and the inline error disappears.
    delete server.handlers.send;
    click(buttonWithText(byClass(root(), 'dcs-composer')[0], '发送')[0]);
    await settle();
    assert.equal(composerTextarea(root()).props.value, '');
    assert.ok(visibleText(root()).includes('已发送，已开启新回合。'));
    assert.ok(!visibleText(root()).includes('thread already has an active turn'));
  });
});

test('runtime: interrupt only appears for a running session and reports its outcome', async () => {
  await runApp(async ({ root, calls, threadCalls }) => {
    const head = byClass(root(), 'dcs-thread-head')[0];
    click(buttonWithText(head, '中断')[0]);
    await settle();
    const interrupts = calls.filter((call) => call.route === 'interrupt');
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0].body.threadId, 'thr-a');
    assert.ok(visibleText(root()).includes('已请求中断当前回合。'));

    // Switch to an idle session: no interrupt button, transcript replaced.
    openRow(root(), 'Refactor parser');
    await settle();
    assert.ok(threadCalls().some((call) => call.query.id === 'thr-b'));
    const text = visibleText(root());
    assert.ok(text.includes('已拆分解析器模块。'));
    assert.ok(text.includes('最终答复'));
    assert.equal(buttonWithText(root(), '中断').length, 0, 'idle session has no interrupt button');
    assert.equal(root().props['data-pane'], 'thread');

    // Back to the list pane on narrow layouts.
    click(byClass(root(), 'dcs-back')[0]);
    await settle(3);
    assert.equal(root().props['data-pane'], 'list');
  });
});

test('runtime: approvals resolve through POST /approval, show errors, and disappear on success', async () => {
  await runApp(async ({ root, server, calls }) => {
    let cards = byClass(root(), 'dcs-approval');
    assert.equal(cards.length, 2);
    const card1 = cards.find((card) => textOf(card).includes('Run npm test in /home/user/proj-a'));
    click(buttonWithText(card1, '允许一次')[0]);
    await settle();
    let approvals = calls.filter((call) => call.route === 'approval');
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].body.requestId, 'req-1');
    assert.equal(approvals[0].body.decision, 'accept');
    assert.equal(approvals[0].headers['content-type'], 'application/json');
    cards = byClass(root(), 'dcs-approval');
    assert.equal(cards.length, 1, 'resolved approval is filtered even if the state poll still lists it');
    assert.ok(visibleText(root()).includes('1 条待处理'));
    assert.ok(!visibleText(root()).includes('Run npm test in /home/user/proj-a'));

    // Failure path: error shown on the card, card remains, buttons re-enable.
    server.handlers.approval = async () => ({
      status: 409,
      body: { ok: false, error: { code: 'busy', message: 'approval already resolved' } },
    });
    const card2 = byClass(root(), 'dcs-approval')[0];
    assert.ok(textOf(card2).includes('Edit src/parser.ts'));
    click(buttonWithText(card2, '拒绝')[0]);
    await settle();
    const failed = visibleText(root());
    assert.ok(failed.includes('审批提交失败'));
    assert.ok(failed.includes('approval already resolved'));
    assert.equal(byClass(root(), 'dcs-approval').length, 1, 'failed approval stays visible');
    const retryDeny = buttonWithText(byClass(root(), 'dcs-approval')[0], '拒绝')[0];
    assert.notEqual(retryDeny.props.disabled, true, 'buttons re-enable after failure');

    // Recover with Deny -> tray disappears entirely.
    delete server.handlers.approval;
    click(retryDeny);
    await settle();
    approvals = calls.filter((call) => call.route === 'approval');
    assert.equal(approvals.length, 3);
    assert.equal(approvals[2].body.requestId, 'req-2');
    assert.equal(approvals[2].body.decision, 'decline');
    assert.equal(byClass(root(), 'dcs-approval').length, 0);
    assert.equal(byClass(root(), 'dcs-approvals').length, 0);
    assert.ok(!visibleText(root()).includes('待你审批的 Codex 请求'));
  });
});

test('runtime: an approval card can open its non-focused session', async () => {
  await runApp(async ({ root, threadCalls }) => {
    const cards = byClass(root(), 'dcs-approval');
    const card2 = cards.find((card) => textOf(card).includes('Edit src/parser.ts'));
    const open = buttonWithText(card2, '查看会话')[0];
    assert.ok(open, 'approval card has an open-thread action');
    click(open);
    await settle();
    assert.ok(threadCalls().some((call) => call.query.id === 'thr-b'));
    const head = byClass(root(), 'dcs-thread-head')[0];
    assert.ok(textOf(head).includes('Refactor parser'));
    assert.ok(textOf(head).includes('待审批 1'));
    assert.equal(root().props['data-pane'], 'thread');
  });
});

test('runtime: selecting 2+ sessions opens parallel dispatch and send-batch targets all selected', async () => {
  await runApp(async ({ root, calls, stateCalls, threadCalls }) => {
    selectRow(root(), 'Refactor parser');
    await settle(2);
    let r = root();
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 0, 'one selection stays in the transcript view');
    assert.equal(byClass(r, 'dcs-selectbar').length, 1);
    assert.ok(visibleText(r).includes('已选 1 个会话'));
    assert.ok(visibleText(r).includes('再选 1 个即可并行派发'));

    selectRow(r, 'Write docs for API endpoints');
    await settle(3);
    r = root();
    assert.equal(r.props['data-pane'], 'list', 'checkbox selection keeps a narrow screen on the list until dispatch is opened');
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 2);
    const titles = byClass(r, 'dcs-pane-title').map((node) => textOf(node));
    assert.ok(titles.includes('并行派发 (2)'));
    const dispatchText = visibleText(r);
    assert.ok(dispatchText.includes('一条消息同时发送到已选的 2 个会话；各会话独立运行。'));
    assert.ok(dispatchText.includes('已选会话'));
    assert.equal(byClass(r, 'dcs-thread').length, 1, 'thread pane is replaced by the dispatch pane');

    // Opening dispatch explicitly moves the narrow layout to the right pane.
    click(buttonWithText(byClass(r, 'dcs-selectbar')[0], '并行派发')[0]);
    await settle(2);
    assert.equal(root().props['data-pane'], 'thread');
    click(byClass(root(), 'dcs-back')[0]);
    await settle(2);
    assert.equal(root().props['data-pane'], 'list');

    const area = composerTextarea(root());
    assert.equal(area.props.placeholder, '输入要发送到 2 个会话的指令…');
    changeValue(area, '广播指令');
    await settle(2);
    const stateBefore = stateCalls().length;
    const threadBefore = threadCalls().length;
    click(buttonWithText(byClass(root(), 'dcs-composer')[0], '发送到 2 个会话')[0]);
    await settle();
    const batches = calls.filter((call) => call.route === 'send-batch');
    assert.equal(batches.length, 1);
    assert.equal(batches[0].method, 'POST');
    assert.equal(batches[0].headers['content-type'], 'application/json');
    assert.deepEqual(batches[0].body, {
      targets: [
        { threadId: 'thr-b', text: '广播指令' },
        { threadId: 'thr-c', text: '广播指令' },
      ],
      mode: 'auto',
    });
    assert.ok(stateCalls().length > stateBefore, 'state refreshed after send-batch');
    assert.ok(threadCalls().length > threadBefore, 'focused thread refreshed after send-batch');

    r = root();
    const afterText = visibleText(r);
    assert.ok(afterText.includes('已发送 · 已引导'));
    assert.ok(afterText.includes('已发送 · 新回合'));
    assert.ok(afterText.includes('已发送到全部 2 个会话。'));
    assert.equal(composerTextarea(r).props.value, '', 'dispatch draft cleared after all succeeded');

    // Open one selected session from the dispatch list; keep the selection.
    const rows = byClass(r, 'dcs-dispatch-row');
    const rowB = rows.find((row) => textOf(row).includes('Refactor parser'));
    click(buttonWithText(rowB, '查看')[0]);
    await settle(5);
    r = root();
    assert.equal(r.props['data-pane'], 'thread');
    assert.ok(textOf(byClass(r, 'dcs-thread-head')[0]).includes('Refactor parser'));
    assert.ok(visibleText(r).includes('已选 2 个会话；当前正在查看其中一个。'));
    assert.equal(buttonWithText(byClass(r, 'dcs-returnbar')[0], '返回并行派发').length, 1);

    // Return to dispatch and deselect one -> falls back to the focused thread.
    click(buttonWithText(byClass(r, 'dcs-returnbar')[0], '返回并行派发')[0]);
    await settle(3);
    r = root();
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 2);
    const rowC = byClass(r, 'dcs-dispatch-row').find((row) => textOf(row).includes('Write docs for API endpoints'));
    byClass(rowC, 'dcs-check')[0].props.onChange({ target: { checked: false } });
    await settle(4);
    r = root();
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 0);
    assert.ok(textOf(byClass(r, 'dcs-thread-head')[0]).includes('Refactor parser'));
    assert.ok(visibleText(r).includes('已选 1 个会话'));
    assert.equal(buttonWithText(byClass(r, 'dcs-selectbar')[0], '并行派发').length, 0);
  });
});

test('runtime: partial send-batch failure keeps the draft, shows per-target errors, and retries only failed targets', async () => {
  const server = createFakeServer();
  let batchCount = 0;
  server.handlers['send-batch'] = async ({ body }) => {
    batchCount += 1;
    if (batchCount === 1) {
      return {
        body: {
          ok: true,
          results: [
            { threadId: 'thr-b', ok: true, mode: 'steer' },
            { threadId: 'thr-c', ok: false, error: { code: 'busy', message: 'turn in progress' } },
          ],
        },
      };
    }
    return {
      body: {
        ok: true,
        results: body.targets.map((target) => ({ threadId: target.threadId, ok: true, mode: 'new-turn' })),
      },
    };
  };
  await runApp(async ({ root, calls }) => {
    selectRow(root(), 'Refactor parser');
    await settle(2);
    selectRow(root(), 'Write docs for API endpoints');
    await settle(3);
    changeValue(composerTextarea(root()), '并行补丁');
    await settle(2);
    click(buttonWithText(byClass(root(), 'dcs-composer')[0], '发送到 2 个会话')[0]);
    await settle();
    let r = root();
    let text = visibleText(r);
    assert.equal(calls.filter((call) => call.route === 'send-batch').length, 1);
    assert.ok(text.includes('1 个成功，1 个失败。'));
    assert.ok(text.includes('发送失败：当前有操作正在进行，请稍后重试。'));
    assert.ok(text.includes('turn in progress'));
    assert.equal(composerTextarea(r).props.value, '并行补丁', 'draft retained while some targets failed');
    assert.ok(text.includes('已发送 · 已引导'));
    const retry = buttonWithText(r, '仅重试失败项（1）');
    assert.equal(retry.length, 1);

    click(retry[0]);
    await settle();
    const batches = calls.filter((call) => call.route === 'send-batch');
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1].body.targets, [{ threadId: 'thr-c', text: '并行补丁' }]);
    r = root();
    text = visibleText(r);
    assert.ok(text.includes('已发送到全部 2 个会话。'));
    assert.ok(text.includes('已发送 · 新回合'));
    assert.ok(text.includes('已发送 · 已引导'));
    assert.ok(!text.includes('仅重试失败项'));
    assert.equal(composerTextarea(r).props.value, '', 'draft cleared once every selected target succeeded');
  }, { server });
});

test('runtime: new-session panel validates, falls back to default cwd, starts, focuses, and remembers cwd', async () => {
  const server = createFakeServer();
  server.threads.set('thread-new', {
    thread: {
      id: 'thread-new',
      name: 'New project',
      preview: '',
      cwd: '/home/user/workspace',
      model: 'gpt-5-codex',
      state: 'running',
      running: true,
      status: { type: 'active' },
      updatedAt: Math.floor(Date.now() / 1000),
    },
    turns: [{ id: 'turn-new', status: 'inProgress', items: [{ id: 'n1', type: 'agentMessage', text: '开始处理…', live: true }] }],
    pendingApprovals: [],
    truncated: false,
  });
  await runApp(async ({ root, calls, stateCalls, threadCalls, env }) => {
    click(buttonWithText(byClass(root(), 'dcs-header')[0], '新建会话')[0]);
    await settle(3);
    let r = root();
    assert.equal(r.props['data-pane'], 'thread');
    let text = visibleText(r);
    assert.ok(text.includes('新建 Codex 会话'));
    assert.ok(text.includes('选择工作目录并写下第一条消息'));
    const cwdInput = byClassOne(r, 'dcs-input');
    assert.equal(cwdInput.props.value, '/home/user/workspace');
    assert.equal(cwdInput.props.list, 'dcs-cwd-options');
    const options = byTag(byClassOne(r, 'dcs-form'), 'option');
    assert.ok(options.some((option) => option.props.value === '/home/user/workspace'));
    assert.ok(options.some((option) => option.props.value === '/home/user/proj-a'));
    assert.ok(options.some((option) => option.props.value === '/home/user/proj-b'));

    // Empty message: field error, no POST.
    submitForm(byTag(r, 'form')[0]);
    await settle(2);
    text = visibleText(root());
    assert.ok(text.includes('请填写第一条消息。'));
    assert.equal(calls.filter((call) => call.route === 'start').length, 0);

    // Clearing cwd falls back to defaults.defaultCwd from the state route.
    changeValue(byClassOne(root(), 'dcs-input'), '');
    await settle(2);
    changeValue(byClassOne(root(), 'dcs-textarea-field'), '初始化项目');
    await settle(2);
    const stateBefore = stateCalls().length;
    submitForm(byTag(root(), 'form')[0]);
    await settle(8);
    const starts = calls.filter((call) => call.route === 'start');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].method, 'POST');
    assert.equal(starts[0].headers['content-type'], 'application/json');
    assert.deepEqual(starts[0].body, { cwd: '/home/user/workspace', text: '初始化项目' });
    r = root();
    assert.equal(r.props['data-pane'], 'thread');
    text = visibleText(r);
    assert.ok(text.includes('New project'));
    assert.ok(text.includes('已创建并开始新的 Codex 会话。'));
    assert.ok(text.includes('开始处理…'));
    assert.ok(threadCalls().some((call) => call.query.id === 'thread-new'));
    assert.ok(stateCalls().length > stateBefore, 'state refreshed after start');
    assert.equal(byClass(r, 'dcs-form').length, 0, 'new-session panel closed on success');
    assert.equal(byClass(r, 'dcs-selectbar').length, 0, 'selection cleared for the newly focused session');
    const stored = env.storage.get('dsh-codex-sessions:recent-cwds');
    assert.ok(stored && JSON.parse(stored).includes('/home/user/workspace'));
  }, { server });
});

test('runtime: new-session form requires cwd without a default, keeps errors inline, and cancels cleanly', async () => {
  const server = createFakeServer();
  server.state.defaults.defaultCwd = '';
  server.handlers.start = async () => ({
    status: 503,
    body: { ok: false, error: { code: 'not_ready', message: 'codex app-server failed to start' } },
  });
  await runApp(async ({ root, calls }) => {
    click(buttonWithText(byClass(root(), 'dcs-header')[0], '新建会话')[0]);
    await settle(3);
    let r = root();
    assert.equal(byClassOne(r, 'dcs-input').props.value, '');
    // Both fields missing -> both errors, still no POST.
    submitForm(byTag(r, 'form')[0]);
    await settle(2);
    let text = visibleText(root());
    assert.ok(text.includes('请填写工作目录。'));
    assert.ok(text.includes('请填写第一条消息。'));
    assert.equal(calls.filter((call) => call.route === 'start').length, 0);

    changeValue(byClassOne(root(), 'dcs-input'), '/home/user/proj-new');
    await settle(2);
    changeValue(byClassOne(root(), 'dcs-textarea-field'), '初始化');
    await settle(2);
    submitForm(byTag(root(), 'form')[0]);
    await settle(6);
    const starts = calls.filter((call) => call.route === 'start');
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0].body, { cwd: '/home/user/proj-new', text: '初始化' });
    r = root();
    text = visibleText(r);
    assert.ok(text.includes('创建会话失败'));
    assert.ok(text.includes('Codex 后端未就绪'));
    assert.ok(text.includes('codex app-server failed to start'));
    assert.ok(text.includes('新建 Codex 会话'), 'panel stays open after a start failure');
    const submit = byTag(byClassOne(r, 'dcs-form'), 'button').find((button) => button.props.type === 'submit');
    assert.notEqual(submit.props.disabled, true, 'submit re-enables after failure');

    // Cancel via the close control: panel closes, back to the list on narrow layouts.
    const close = byTag(r, 'button').find((button) => button.props['aria-label'] === '关闭新建会话面板');
    assert.ok(close);
    click(close);
    await settle(3);
    r = root();
    assert.equal(byClass(r, 'dcs-form').length, 0);
    assert.equal(r.props['data-pane'], 'list');
    assert.equal(byClass(r, 'dcs-thread-head').length, 1);
  }, { server });
});

test('runtime: search filters rows, select-all follows the filtered list, and empty states recover', async () => {
  await runApp(async ({ root }) => {
    const searchInput = byTag(byClassOne(root(), 'dcs-search'), 'input')[0];
    changeValue(searchInput, 'parser');
    await settle(2);
    let r = root();
    let text = visibleText(r);
    assert.equal(byClass(r, 'dcs-row').length, 1);
    assert.ok(textOf(byClass(r, 'dcs-row')[0]).includes('Refactor parser'));
    assert.ok(text.includes('匹配 1 / 3 个'));
    let selectAll = byClass(byClassOne(r, 'dcs-list-head'), 'dcs-check')[0];
    assert.equal(selectAll.props.checked, false);
    selectAll.props.onChange({ target: { checked: true } });
    await settle(3);
    r = root();
    text = visibleText(r);
    assert.ok(text.includes('已选 1 个会话'));
    assert.equal(byClass(byClassOne(r, 'dcs-list-head'), 'dcs-check')[0].props.checked, true);
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 0);

    // Clearing the search keeps the selection but select-all is no longer complete.
    click(byTag(byClassOne(r, 'dcs-search'), 'button')[0]);
    await settle(2);
    r = root();
    assert.equal(byClass(r, 'dcs-row').length, 3);
    assert.ok(visibleText(r).includes('3 个会话'));
    assert.equal(byClass(byClassOne(r, 'dcs-list-head'), 'dcs-check')[0].props.checked, false);
    assert.ok(visibleText(r).includes('已选 1 个会话'));

    // Select-all over the full list selects all three and opens dispatch.
    byClass(byClassOne(r, 'dcs-list-head'), 'dcs-check')[0].props.onChange({ target: { checked: true } });
    await settle(4);
    r = root();
    assert.ok(visibleText(r).includes('已选 3 个会话'));
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 3);
    assert.ok(visibleText(r).includes('并行派发 (3)'));
    assert.equal(byClass(byClassOne(r, 'dcs-list-head'), 'dcs-check')[0].props.checked, true);

    // Clear selection -> dispatch closes, transcript returns.
    click(buttonWithText(byClassOne(r, 'dcs-selectbar'), '清除选择')[0]);
    await settle(4);
    r = root();
    assert.equal(byClass(r, 'dcs-dispatch-row').length, 0);
    assert.equal(byClass(r, 'dcs-selectbar').length, 0);
    assert.equal(byClass(r, 'dcs-thread-head').length, 1);

    // No-match state and its clear-search action.
    changeValue(byTag(byClassOne(root(), 'dcs-search'), 'input')[0], 'zzz-nothing');
    await settle(2);
    r = root();
    text = visibleText(r);
    assert.ok(text.includes('没有匹配的会话'));
    assert.ok(text.includes('试试其他关键词，或清除搜索条件。'));
    assert.equal(byClass(r, 'dcs-row').length, 0);
    click(buttonWithText(byClassOne(r, 'dcs-empty'), '清除搜索')[0]);
    await settle(2);
    r = root();
    assert.equal(byClass(r, 'dcs-row').length, 3);
    assert.equal(byTag(byClassOne(r, 'dcs-search'), 'input')[0].props.value, '');
  });
});

test('runtime: polling pauses on document.hidden, refreshes on visibility/manual refresh, and follows locale switches', async () => {
  await runApp(async ({ root, env, plugin, stateCalls, threadCalls }) => {
    const stateTimer = env.intervals.find((entry) => entry.ms === 2500);
    const threadTimer = env.intervals.find((entry) => entry.ms === 1200);
    assert.ok(stateTimer && threadTimer, 'both poll timers are registered');
    const state0 = stateCalls().length;
    const thread0 = threadCalls().length;

    // Hidden document: both poll ticks are skipped.
    env.document.hidden = true;
    stateTimer.fn();
    threadTimer.fn();
    await settle(3);
    assert.equal(stateCalls().length, state0);
    assert.equal(threadCalls().length, thread0);

    // Visible again: each tick polls its own resource.
    env.document.hidden = false;
    stateTimer.fn();
    threadTimer.fn();
    await settle(5);
    assert.equal(stateCalls().length, state0 + 1);
    assert.equal(threadCalls().length, thread0 + 1);

    // visibilitychange refreshes both immediately.
    env.fireVisibility();
    await settle(5);
    assert.equal(stateCalls().length, state0 + 2);
    assert.equal(threadCalls().length, thread0 + 2);

    // Manual refresh also targets both and clears its busy state.
    const header = byClassOne(root(), 'dcs-header');
    const refreshButton = buttonWithText(header, '刷新')[0];
    click(refreshButton);
    await settle(5);
    assert.equal(stateCalls().length, state0 + 3);
    assert.equal(threadCalls().length, thread0 + 3);
    assert.notEqual(buttonWithText(byClassOne(root(), 'dcs-header'), '刷新')[0].props.disabled, true);

    // The translate seat reads the active locale at call time; the next poll
    // render switches every string without re-registering.
    plugin.localeState.active = 'en';
    stateTimer.fn();
    await settle(5);
    const en = visibleText(root());
    assert.ok(en.includes('Codex sessions'));
    assert.ok(en.includes('Codex ready'));
    assert.ok(en.includes('New session'));
    assert.ok(en.includes('Awaiting approval'));
    assert.ok(en.includes('Interrupt'));
    assert.ok(en.includes('Fix build'), 'session data survives the locale switch');
    assert.ok(!en.includes('Codex 会话'));

    plugin.localeState.active = 'zh';
    stateTimer.fn();
    await settle(5);
    const zh = visibleText(root());
    assert.ok(zh.includes('Codex 会话'));
    assert.ok(zh.includes('中断'));
  });
});

test('runtime: a refresh requested while a poll is in flight is queued, never overlapped', async () => {
  const server = createFakeServer();
  let releaseFirst = null;
  let stateRequests = 0;
  server.handlers.state = async ({ stateBody }) => {
    stateRequests += 1;
    if (stateRequests === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
    }
    return { body: stateBody() };
  };
  await runApp(async ({ root, stateCalls, threadCalls }) => {
    assert.equal(stateRequests, 1, 'initial state request is still in flight');
    assert.ok(typeof releaseFirst === 'function');
    const refresh = buttonWithText(byClassOne(root(), 'dcs-header'), '刷新')[0];
    click(refresh);
    await settle(4);
    assert.equal(stateRequests, 1, 'no second concurrent state request');
    releaseFirst();
    await settle(12);
    assert.equal(stateRequests, 2, 'the queued refresh ran immediately after the first request completed');
    assert.equal(stateCalls().length, 2);
    assert.ok(visibleText(root()).includes('Fix build'));
    assert.ok(visibleText(root()).includes('Codex 已就绪'));
    assert.ok(threadCalls().length >= 1);
  }, { server });
});

test('runtime: malformed state, thread, approvals, and unknown items render defensively', async () => {
  const server = createFakeServer();
  server.state.sessions = [
    null,
    {},
    {
      id: 'x1',
      name: 123,
      preview: 'preview text',
      cwd: null,
      status: { type: 'active', activeFlags: null },
      updatedAt: 'not-a-date',
    },
    { id: 'x1', name: 'duplicate should be dropped' },
  ];
  server.state.pendingApprovals = [
    null,
    {},
    { kind: 'weird', title: { a: 1 }, detail: 'raw detail', threadId: 'x1' },
  ];
  server.state.status = { ready: 'yes', activeThreads: [1, 2] };
  server.state.defaults = { defaultCwd: 42, readTurns: 'abc' };
  server.state.warnings = ['warn one', { text: 'warn two' }, null];
  server.threads.set('x1', {
    thread: { id: 'x1', name: 'Malformed thread', cwd: '/tmp/x' },
    turns: [
      {
        id: 't1',
        status: 'weird',
        items: [
          null,
          'str',
          { type: 'commandExecution', output: { nested: true }, exitCode: {} },
          { type: 'mcpToolCall', arguments: 'raw', result: null },
          { type: 'collabAgentToolCall', receiverThreadIds: ['r1', 42] },
          { type: 'fileChange', changes: { 'a.ts': 'update' } },
          { type: 'someNewThing', payload: 5 },
          { type: 'contextCompaction', summary: '直接压缩摘要' },
          { type: 'commandExecution', status: 'inProgress', command: 'sleep 1' },
        ],
      },
      'bad',
      null,
    ],
    pendingApprovals: [],
    truncated: true,
  });
  await runApp(async ({ root, threadCalls }) => {
    const r = root();
    const text = visibleText(r);
    assert.ok(text.includes('Codex 会话'), 'page still renders');
    assert.ok(text.includes('Codex 后端未就绪'), 'non-true ready is treated as not ready');
    assert.ok(text.includes('运行中 2'), 'activeThreads array is counted');
    assert.ok(text.includes('warn one'));
    assert.ok(text.includes('warn two'));
    assert.equal(byClass(r, 'dcs-row').length, 1, 'malformed entries are dropped and duplicate ids deduped');
    const row = byClass(r, 'dcs-row')[0];
    assert.ok(textOf(row).includes('123'));
    assert.ok(textOf(row).includes('preview text'));
    assert.ok(textOf(row).includes('未提供目录'));
    assert.equal(threadCalls()[0].query.turns, '20', 'invalid readTurns falls back to 20');

    // Thread: truncated note, fallback item renderers, string coercions.
    assert.ok(text.includes('Malformed thread'));
    assert.ok(text.includes('仅显示最近的内容，更早的记录已省略。'));
    assert.ok(text.includes('weird'));
    assert.ok(text.includes('MCP 工具'));
    assert.ok(text.includes('raw'));
    assert.ok(text.includes('接收会话'));
    assert.ok(text.includes('r1'));
    assert.ok(text.includes('42'));
    assert.ok(text.includes('a.ts'));
    assert.ok(text.includes('修改'));
    assert.ok(text.includes('"payload": 5'));
    assert.ok(text.includes('退出码 {}'));
    assert.ok(text.includes('直接压缩摘要'));
    assert.ok(text.includes('sleep 1'));
    assert.ok(text.includes('等待输出…'), 'an in-progress command without a live flag still reads as waiting');

    // Approval without a requestId: shown, but every decision is disabled.
    const cards = byClass(r, 'dcs-approval');
    assert.equal(cards.length, 1);
    assert.ok(textOf(cards[0]).includes('raw detail'));
    assert.ok(textOf(cards[0]).includes('缺少请求 ID，无法从界面处理。'));
    for (const button of byTag(cards[0], 'button')) {
      if (['允许一次', '本会话允许', '拒绝'].some((label) => textOf(button).includes(label))) {
        assert.equal(button.props.disabled, true);
      }
    }
  }, { server });
});

test('runtime: state errors render inline and recover on the next poll or retry', async () => {
  const server = createFakeServer();
  server.handlers.state = () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:3080');
  };
  await runApp(async ({ root, env }) => {
    let r = root();
    let text = visibleText(r);
    assert.ok(text.includes('Codex 会话'));
    assert.ok(text.includes('连接失败'));
    assert.ok(text.includes('无法读取会话列表'));
    assert.ok(text.includes('无法连接 DSH 后端，请检查服务是否运行。'));
    assert.ok(!text.includes('Fix build'));
    // Thread pane also has an error action; retrying while down stays inline.
    const retries = buttonWithText(r, '重试');
    assert.ok(retries.length >= 1);
    click(retries[0]);
    await settle(5);
    assert.ok(visibleText(root()).includes('无法读取会话列表'));
    assert.ok(visibleText(root()).includes('无法连接 DSH 后端，请检查服务是否运行。'));

    // Recovery on the next poll: rows, readiness, and the focused thread return.
    delete server.handlers.state;
    const stateTimer = env.intervals.find((entry) => entry.ms === 2500);
    stateTimer.fn();
    await settle(12);
    r = root();
    text = visibleText(r);
    assert.ok(text.includes('Fix build'));
    assert.ok(text.includes('Codex 已就绪'));
    assert.ok(!text.includes('无法连接 DSH 后端，请检查服务是否运行。'));
    assert.ok(!text.includes('无法读取会话列表'));
  }, { server });
});

test('runtime: HTML auth page and missing-route 404 map onto distinct inline errors', async () => {
  // Auth-gated HTML login page returned with HTTP 200.
  const authServer = createFakeServer();
  authServer.handlers.state = () => ({ raw: '<html><body>Sign in</body></html>', status: 200, contentType: 'text/html' });
  await runApp(async ({ root }) => {
    const text = visibleText(root());
    assert.ok(text.includes('连接失败'));
    assert.ok(text.includes('DSH 会话鉴权失败，请刷新页面或重新登录。'));
  }, { server: authServer });

  // Missing API route: HTML 404 is reported as an HTTP failure, not a missing thread.
  const missingServer = createFakeServer();
  missingServer.handlers.state = () => ({ raw: '<html><body>Not Found</body></html>', status: 404, contentType: 'text/html' });
  await runApp(async ({ root }) => {
    const text = visibleText(root());
    assert.ok(text.includes('无法读取会话列表'));
    assert.ok(text.includes('请求失败（HTTP 404）。'));
  }, { server: missingServer });
});

test('runtime: a missing thread reports not_found, retries inline, and can switch to another session', async () => {
  const server = createFakeServer();
  server.threads.delete('thr-b');
  await runApp(async ({ root, threadCalls }) => {
    openRow(root(), 'Refactor parser');
    await settle(10);
    let r = root();
    let text = visibleText(r);
    assert.ok(text.includes('无法加载会话记录'));
    assert.ok(text.includes('会话可能已归档或被移除'));
    assert.ok(text.includes('会话不存在或已被移除。'));
    const retry = buttonWithText(r, '重试');
    assert.ok(retry.length >= 1);
    click(retry[0]);
    await settle(8);
    assert.ok(visibleText(root()).includes('无法加载会话记录'), 'retry while the thread is still missing stays inline');

    const pick = buttonWithText(root(), '选择其他会话')[0];
    assert.ok(pick, 'pick-other action is offered when another session exists');
    click(pick);
    await settle(10);
    r = root();
    text = visibleText(r);
    assert.ok(text.includes('Fix build'));
    assert.ok(!text.includes('无法加载会话记录'));
    assert.ok(threadCalls().filter((call) => call.query.id === 'thr-a').length >= 2);
  }, { server });
});

test('runtime: clicking the thread id copies it and shows the copied label', async () => {
  await runApp(async ({ root, env }) => {
    if (!env.navigatorStubbed) return; // clipboard API cannot be stubbed in this runtime
    const copy = byClassOne(root(), 'dcs-copy');
    assert.ok(textOf(copy).includes('thr-a'));
    click(copy);
    await settle(3);
    assert.equal(env.clipboard.text, 'thr-a');
    assert.ok(textOf(byClassOne(root(), 'dcs-copy')).includes('已复制'));
  });
});

test('runtime: approved-once actions on a running session keep working across visibility pause and resume', async () => {
  await runApp(async ({ root, env, calls }) => {
    // Resolve the visible approval (req-1), then verify polls resume after hide/show
    // without resurrecting the resolved card from stale state.
    const card1 = byClass(root(), 'dcs-approval').find((card) => textOf(card).includes('Run npm test in /home/user/proj-a'));
    click(buttonWithText(card1, '允许一次')[0]);
    await settle();
    assert.equal(byClass(root(), 'dcs-approval').length, 1);
    env.document.hidden = true;
    env.intervals.find((entry) => entry.ms === 2500).fn();
    await settle(3);
    env.document.hidden = false;
    env.fireVisibility();
    await settle(8);
    assert.equal(byClass(root(), 'dcs-approval').length, 1, 'resolved approval stays resolved after a refresh');
    assert.equal(calls.filter((call) => call.route === 'approval').length, 1);
  });
});

test('runtime: long turn keeps the user prompt, separates process from answer, and can load the full record', async () => {
  const fixture = makeFixture();
  const entry = fixture.threads.get('thr-a');
  entry.truncated = true;
  entry.turns = [
    {
      id: 'turn-long',
      status: 'completed',
      startedAt: 1000,
      completedAt: 2000,
      error: null,
      omittedItems: 8,
      totalItems: 13,
      items: [
        { id: 'long-u1', type: 'userMessage', text: '请检查远端验证并修复所有问题' },
        { id: 'long-r1', type: 'reasoning', summary: '先看日志', content: '先看日志再决定。' },
        { id: 'long-c1', type: 'commandExecution', command: 'echo PROCESS_ONLY_COMMAND', status: 'completed', exitCode: 1, output: 'FAIL tests/build.test.ts' },
        { id: 'long-a1', type: 'agentMessage', text: '中间进展：已定位失败用例。', phase: 'commentary' },
        { id: 'long-c2', type: 'commandExecution', command: 'npm run build', status: 'completed', exitCode: 0, output: 'build ok' },
        { id: 'long-a2', type: 'agentMessage', text: '最终回答：已完成修复。', phase: 'final' },
      ],
    },
  ];
  await runApp(async ({ root, threadCalls }) => {
    const initial = visibleText(root());
    assert.ok(initial.includes('请检查远端验证并修复所有问题'), 'the user prompt is visible in a long turn');
    assert.ok(initial.includes('最终回答：已完成修复。'), 'the final answer is visible');
    assert.ok(initial.includes('最终答复'), 'the answer is labelled as the final reply');
    assert.ok(initial.includes('执行过程'), 'process summary is visible');
    assert.ok(initial.includes('仅显示最近的内容，更早的记录已省略。'), 'omitted-record notice is explicit');
    assert.ok(initial.includes('加载完整记录'), 'a load-full action is offered');
    assert.ok(!initial.includes('PROCESS_ONLY_COMMAND'), 'process items are collapsed once an answer exists');
    assert.equal(byClassOne(root(), 'dcs-process').props['data-open'], 'false');

    click(byClassOne(root(), 'dcs-process-head'));
    await settle(4);
    const expanded = visibleText(root());
    assert.ok(expanded.includes('PROCESS_ONLY_COMMAND'), 'expanding process reveals commands');
    assert.ok(expanded.includes('中间进展：已定位失败用例。'), 'intermediate progress stays available inside process');
    assert.ok(expanded.includes('最终回答：已完成修复。'), 'answer remains outside the process group');
    assert.equal(byClassOne(root(), 'dcs-process').props['data-open'], 'true');

    click(buttonWithText(root(), '加载完整记录')[0]);
    await settle(12);
    const fullCall = threadCalls().find((call) => call.query.full === '1');
    assert.ok(fullCall, 'load-full requests full=1');
    assert.equal(fullCall.query.turns, '100', 'load-full asks for all supported turns');
    const loaded = visibleText(root());
    assert.ok(loaded.includes('请检查远端验证并修复所有问题'), 'user prompt survives the full reload');
    assert.ok(loaded.includes('已达到加载上限'), 'a still-capped full load is reported honestly');
  }, { serverOptions: { fixture } });
});
