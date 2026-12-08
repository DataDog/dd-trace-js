'use strict'

/* eslint n/no-unsupported-features/node-builtins: ['error', {
  ignores: ['module.registerHooks', 'process.features.require_module', 'worker_threads.isInternalThread']
}] */

const Module = require('node:module')
const workerThreads = require('node:worker_threads')

const { NODE_MAJOR, NODE_MINOR, NODE_PATCH } = require('../../../version')

// Node also runs --require preloads in its async loader worker, where sync hooks aren't supported.
const isInternalThread = 'isInternalThread' in workerThreads && workerThreads.isInternalThread

// CommonJS and ESM preloads can both be used in the same process.
let registered = false
/** @type {{ deregister: () => void } | undefined} */
let rewriteFallback

function registerRewriteFallback () {
  // Electron's loader can reject null sources even when its embedded Node passes the version check.
  if (registered || rewriteFallback || isInternalThread || process.versions.electron ||
      !isSyncLoaderHookVersionSupported() ||
      !('require_module' in process.features) || !process.features.require_module ||
      !('registerHooks' in Module) || typeof Module.registerHooks !== 'function') return

  const rewriteLoadResult = require('../../datadog-instrumentations/src/helpers/rewriter/load-result')
  rewriteFallback = Module.registerHooks({
    load (url, context, nextLoad) {
      return rewriteLoadResult(nextLoad(url, context), url, context)
    },
  })
}

function finishRegistration () {
  registered = true
  // A --require preload can install the fallback before --import installs the full loader.
  rewriteFallback?.deregister()
  rewriteFallback = undefined
}

/**
 * @param {typeof import('node:module').register | undefined} registerAsync
 * @param {URL} parentURL
 * @param {() => boolean | undefined} [tryRegisterSync] Returns undefined when sync hooks are unsupported.
 */
function registerLoader (registerAsync, parentURL, tryRegisterSync) {
  if (registered) return

  let syncResult
  let syncError
  try {
    syncResult = tryRegisterSync?.()
  } catch (error) {
    syncResult = false
    syncError = error
  }

  if (syncResult) {
    finishRegistration()
    return
  }

  if (syncResult === false) {
    let message = 'dd-trace could not register synchronous loader hooks.'
    if (registerAsync) message += ' Falling back to the asynchronous loader.'
    if (syncError?.message) message += ` ${syncError.message}`
    process.emitWarning(message)
  }

  // Node.js removes module.register in nodejs/node#67090.
  if (registerAsync) {
    const { getLoaderRegisterOptions } = require('./esm-module-load')
    registerAsync('./loader-hook.mjs', parentURL, getLoaderRegisterOptions())
    finishRegistration()
  }
}

// Sync load hooks must accept null CommonJS sources returned by an async loader
// (nodejs/node#59929), even when our hook only rewrites ESM.
function isSyncLoaderHookVersionSupported () {
  if (NODE_MAJOR >= 26) return true
  if (NODE_MAJOR === 25) return NODE_MINOR >= 1
  if (NODE_MAJOR === 24) return NODE_MINOR > 11 || (NODE_MINOR === 11 && NODE_PATCH >= 1)
  if (NODE_MAJOR === 22) return NODE_MINOR > 22 || (NODE_MINOR === 22 && NODE_PATCH >= 3)
  return false
}

module.exports = { isSyncLoaderHookVersionSupported, registerLoader, registerRewriteFallback }
