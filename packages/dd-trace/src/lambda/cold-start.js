'use strict'

// Ported from datadog-lambda-js e9cf0369. This must run before tracer modules install RITM.
const initTime = Date.now()
const { getEnvironmentVariable } = require('../config/helper')
const legacyCollectorPath = /[/\\]datadog-lambda-js[/\\](?:dist[/\\])?runtime[/\\]require-tracer\.js$/

/**
 * @typedef {object} RequireNode
 * @property {string} id
 * @property {string} filename
 * @property {number} startTime
 * @property {number} endTime
 * @property {RequireNode[]} children
 */

// The shim calls this before loading the handler; native wrapping calls it once it owns completion.
// Merely initializing the tracer must not start a tree with no invocation lifecycle to drain it.
function initialize () {
  // Configuration is not initialized yet; retain the shim's early, true-only environment gate.
  // Disabled instrumentation hooks no handler and loads no plugin, so nothing would drain the tree.
  if (getEnvironmentVariable('AWS_LAMBDA_FUNCTION_NAME') === undefined ||
    require('./index').isInstrumentationDisabled()) return
  const state = initializeSandbox()
  if (state.captureInitialized) {
    state.refreshOwnership?.()
    return
  }
  state.captureInitialized = true
  const dc = require('dc-polyfill')

  if ((getEnvironmentVariable('DD_COLD_START_TRACING') ?? 'true').toLowerCase() !== 'true' ||
    isManagedInstancesMode()) return

  const { types: { isProxy } } = require('node:util')
  const { getDataProperty } = require('../../../datadog-instrumentations/src/helpers/lambda-handler')
  const pending = Object.values(require.cache).filter(mod => !mod.loaded)
  let inspected = new WeakMap()
  const isOwnedHandler = value => typeof value === 'function' && !isProxy(value) &&
    Object.getOwnPropertyDescriptor(value, '_ddWrapped')?.value === true
  const ownsCapture = (filename, exports) => {
    if (isLegacyCollector(filename, exports)) return true
    // A bundled shim hides its collector filename, but its published handler keeps this source marker.
    if (typeof exports === 'function') return isOwnedHandler(exports)
    if (!exports || typeof exports !== 'object' || isProxy(exports)) return false
    const mod = require.cache[filename]
    if (mod?.loaded && inspected.get(mod)?.deref() === exports) return false
    for (const name of Object.keys(exports)) {
      const value = getDataProperty(exports, name)
      if (isOwnedHandler(value)) return true
    }
    // Only cache completed modules, without retaining an exports object the application later replaces.
    if (mod?.loaded) inspected.set(mod, new WeakRef(exports))
    return false
  }
  const moduleOwnsCapture = mod => ownsCapture(mod.filename, getDataProperty(mod, 'exports'))

  const start = dc.channel('dd-trace:moduleLoadStart')
  const end = dc.channel('dd-trace:moduleLoadEnd')
  const push = data => {
    // IITM reports an already evaluated import with its namespace and never publishes a matching end.
    if (data.module !== undefined) return
    const now = Date.now()
    const node = { id: data.request, filename: data.filename, startTime: now, endTime: now, children: [] }
    state.stack.at(-1)?.children.push(node)
    state.stack.push(node)
  }
  const pop = data => {
    const endTime = Date.now()
    // The pre-migration shim owns its collector. Do not retain a second, unused warm tree beside it.
    if (ownsCapture(data?.filename, data?.module) || pending.some(mod => mod.loaded && moduleOwnsCapture(mod))) {
      stopCapture()
      return
    }
    const node = state.stack.pop()
    if (node) node.endTime = endTime
    if (state.stack.length === 0 && node) state.roots.push(node)
  }
  const stopCapture = () => {
    start.unsubscribe(push)
    end.unsubscribe(pop)
    state.roots = []
    state.stack = []
    delete state.refreshOwnership
  }
  state.refreshOwnership = () => {
    // Repeated setup must notice markers assigned after a module first completed.
    inspected = new WeakMap()
    if (Object.values(require.cache).some(moduleOwnsCapture)) stopCapture()
  }
  start.subscribe(push)
  end.subscribe(pop)
  state.refreshOwnership()
}

// Sandbox tags also serve explicitly wrapped metrics-only invocations, without enabling capture.
function initializeSandbox () {
  const ddGlobal = globalThis[Symbol.for('dd-trace')] ??= { beforeExitHandlers: new Set() }
  const lambda = ddGlobal.lambda ??= {}
  if (lambda.coldStart) return lambda.coldStart
  const state = lambda.coldStart = {
    initTime,
    invoked: false,
    coldStart: true,
    proactive: false,
    roots: [],
    stack: [],
  }
  const dc = require('dc-polyfill')
  dc.channel('datadog:aws-lambda:invocation:prepare').subscribe(context => prepareForInvocation(context))
  dc.tracingChannel('datadog:aws-lambda:invoke').asyncEnd.subscribe(context => {
    if (!context.lambdaSpan) clearTraceTree()
  })
  return state
}

/**
 * @param {object} context Private invocation context, shared with the preparation channel.
 * @param {number} [startTime] Invocation entry time, before trace extraction.
 */
function prepareForInvocation (context, startTime = Date.now()) {
  if (context.coldStartPrepared) return
  const state = initializeSandbox()
  state.proactive = !state.invoked && startTime - state.initTime > 10_000
  state.coldStart = !state.invoked && !state.proactive
  state.invoked = true
  context.coldStartPrepared = true
}

/**
 * @param {string|undefined} filename Loaded module filename.
 * @param {Record<string, unknown>|undefined} exports Loaded module exports.
 */
function isLegacyCollector (filename, exports) {
  return typeof filename === 'string' && legacyCollectorPath.test(filename) &&
    typeof exports?.subscribeToDC === 'function' && typeof exports?.getTraceTree === 'function' &&
    typeof exports?.clearTraceTree === 'function'
}

/** @returns {RequireNode[]} */
function getTraceTree () {
  return globalThis[Symbol.for('dd-trace')]?.lambda?.coldStart?.roots ?? []
}

function clearTraceTree () {
  const state = globalThis[Symbol.for('dd-trace')]?.lambda?.coldStart
  if (state) state.roots = []
}

function isManagedInstancesMode () {
  return getEnvironmentVariable('AWS_LAMBDA_INITIALIZATION_TYPE') === 'lambda-managed-instances'
}

function isProvisionedConcurrency () {
  return getEnvironmentVariable('AWS_LAMBDA_INITIALIZATION_TYPE') === 'provisioned-concurrency'
}

function didFunctionColdStart () {
  return globalThis[Symbol.for('dd-trace')]?.lambda?.coldStart?.coldStart ?? true
}

function isProactiveInitialization () {
  return globalThis[Symbol.for('dd-trace')]?.lambda?.coldStart?.proactive ?? false
}

module.exports = {
  initialize,
  prepareForInvocation,
  getTraceTree,
  clearTraceTree,
  didFunctionColdStart,
  isProactiveInitialization,
  isManagedInstancesMode,
  isProvisionedConcurrency,
}
