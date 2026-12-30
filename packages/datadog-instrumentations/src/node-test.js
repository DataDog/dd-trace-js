'use strict'

/* eslint n/no-unsupported-features/node-builtins: ['error', {
  ignores: ['async_hooks.createHook', 'module.registerHooks']
}] */

const { AsyncResource, createHook } = require('node:async_hooks')
const fs = require('node:fs')
const Module = require('node:module')
const { isMainThread } = require('node:worker_threads')

const { NODE_TEST_WORKER_ENV } = require('../../dd-trace/src/ci-visibility/exporters/test-worker/node-test')
const { getEnvironmentVariable, getValueFromEnvSources } = require('../../dd-trace/src/config/helper')
const log = require('../../dd-trace/src/log')
const { isSyncLoaderHookVersionSupported } = require('../../dd-trace/src/register-loader')
const { channel } = require('./helpers/instrument')
const { isSupportedPrototype, noop } = require('./node-test/internals')

const instrumentationLoadCh = channel('dd-trace:instrumentation:load')
const moduleLoadStartCh = channel('dd-trace:moduleLoadStart')

const MODULE_NAME = 'node:test'
const NODE_MODULES_REGEX = /[/\\]node_modules[/\\]/

// These own the session of the process, even if their tests use something from node:test.
const OTHER_FRAMEWORKS = new Set([
  '@cucumber/cucumber',
  '@jest/core',
  '@playwright/test',
  'cypress',
  'jest-circus',
  'mocha',
  'playwright',
  'vitest',
])

let isArmed = false

/**
 * @param {string} option
 */
function hasNodeOption (option) {
  return process.execArgv.some(arg => arg === option || arg.startsWith(`${option}=`))
}

/**
 * @param {string} entryFile
 */
function isTestFile (entryFile) {
  try {
    return fs.readFileSync(require.resolve(entryFile), 'utf8').includes(MODULE_NAME)
  } catch {
    return false
  }
}

/**
 * Nothing else notices that an ES module imports node:test, because it does not go through `require`.
 *
 * @param {() => void} onImport
 * @returns {() => void} Stops looking for it.
 */
function onNodeTestImport (onImport) {
  if (!isSyncLoaderHookVersionSupported() || !('registerHooks' in Module) ||
    typeof Module.registerHooks !== 'function') return noop

  const hooks = Module.registerHooks({
    resolve (specifier, context, nextResolve) {
      if (specifier === MODULE_NAME) onImport()
      return nextResolve(specifier, context)
    },
  })
  return () => hooks.deregister()
}

/**
 * Patches Node.js' test runner the first time it creates a test. Its classes are not exported anywhere, but every test
 * is an `AsyncResource`.
 *
 * @param {() => import('./node-test/runner').RunnerHost} createHost
 */
function arm (createHost) {
  if (isArmed) return
  isArmed = true
  instrumentationLoadCh.publish({ name: 'node-test' })

  const hook = createHook({
    init (asyncId, type, triggerAsyncId, resource) {
      if (type !== 'Test' || !(resource instanceof AsyncResource)) return
      hook.disable()
      try {
        patch(resource, createHost)
      } catch (error) {
        log.error('Could not instrument node:test', error)
      }
    },
  })
  hook.enable()
}

/**
 * @param {object} test
 * @param {() => import('./node-test/runner').RunnerHost} createHost
 */
function patch (test, createHost) {
  let prototype = Object.getPrototypeOf(test)
  while (Object.getPrototypeOf(prototype) !== AsyncResource.prototype) {
    prototype = Object.getPrototypeOf(prototype)
  }
  if (!isSupportedPrototype(prototype)) {
    log.warn('Test Optimization does not support node:test in Node.js %s', process.version)
    return
  }

  const { patchTestPrototype } = require('./node-test/runner')
  patchTestPrototype(prototype, createHost())
}

function createSessionHost () {
  const { SessionHost } = require('./node-test/session')
  return new SessionHost()
}

/** Starts looking for tests of node:test, if this process may have them. */
function activate () {
  if (!isMainThread || process.versions.bun || hasNodeOption('--watch') ||
    getValueFromEnvSources('DD_TRACE_NODE_TEST_ENABLED') === false) return

  const workerMode = getEnvironmentVariable(NODE_TEST_WORKER_ENV)
  if (workerMode) {
    // The processes that the tests start inherit the environment, but they are not workers.
    // eslint-disable-next-line eslint-rules/eslint-process-env
    delete process.env[NODE_TEST_WORKER_ENV]
    const { Worker } = require('./node-test/worker')
    const worker = new Worker(workerMode)
    arm(() => worker)
    return
  }

  // The process that started this one is not instrumented, so there is no session to report to.
  if (getEnvironmentVariable('NODE_TEST_CONTEXT')) return

  const entryFile = process.argv[1]
  const isUserEntryFile = Boolean(entryFile) && !NODE_MODULES_REGEX.test(entryFile)
  if (hasNodeOption('--test') || (isUserEntryFile && isTestFile(entryFile))) {
    arm(createSessionHost)
    return
  }

  const onNodeTestLoad = () => {
    stopWaiting()
    arm(createSessionHost)
  }
  const onModuleLoad = ({ filename }) => {
    if (filename === MODULE_NAME) onNodeTestLoad()
  }
  const onInstrumentationLoad = ({ name }) => {
    if (OTHER_FRAMEWORKS.has(name)) stopWaiting()
  }
  const stopWaitingForImport = isUserEntryFile ? onNodeTestImport(onNodeTestLoad) : noop
  const stopWaiting = () => {
    stopWaitingForImport()
    moduleLoadStartCh.unsubscribe(onModuleLoad)
    instrumentationLoadCh.unsubscribe(onInstrumentationLoad)
  }
  moduleLoadStartCh.subscribe(onModuleLoad)
  instrumentationLoadCh.subscribe(onInstrumentationLoad)
}

module.exports = { activate }
