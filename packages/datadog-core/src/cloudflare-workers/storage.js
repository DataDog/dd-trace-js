'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')

/**
 * Holds the stores of all namespaces in the active async context.
 *
 * @type {AsyncLocalStorage<Map<WorkersStorage<unknown>, unknown>>}
 */
const contexts = new AsyncLocalStorage()

/**
 * Cloudflare Workers leave `enterWith()` out of `AsyncLocalStorage`: what an async context holds is fixed once `run()`
 * has created it. It therefore holds a map of the stores, and `enterWith()` replaces one inside the map.
 *
 * Node.js gives every continuation the store that was active when it was scheduled. Here, all code sharing a context
 * sees the last store entered, so the tracer needs `runInOwnContext()` around application code whose continuations
 * must keep the store they started with.
 *
 * It only extends `AsyncLocalStorage` because native diagnostics channels don't bind anything else. The tracer uses
 * those where its bundler plugins don't run, as in `vite dev`. The code they call doesn't see the store they bind, but
 * the one from before.
 *
 * @template T
 * @augments {AsyncLocalStorage<T>}
 */
class WorkersStorage extends AsyncLocalStorage {
  /**
   * @returns {T | undefined}
   */
  getHandle () {
    return this.getStore()
  }

  /**
   * @param {T} [handle] A handle from `getHandle()`; defaults to the active one.
   * @returns {T | undefined}
   * @override
   */
  getStore (handle) {
    return handle ?? /** @type {T | undefined} */ (contexts.getStore()?.get(this))
  }

  /**
   * Has no effect outside of `run()`, where there is no context to change.
   *
   * @param {T} [store]
   * @override
   */
  enterWith (store) {
    contexts.getStore()?.set(this, store)
  }

  /**
   * @template R
   * @template {unknown[]} TArgs
   * @param {T | undefined} store
   * @param {(...args: TArgs) => R} fn
   * @param {TArgs} args
   * @returns {R}
   * @override
   */
  run (store, fn, ...args) {
    return contexts.run(new Map(contexts.getStore()).set(this, store), fn, ...args)
  }
}

/**
 * Runs `fn` in a context of its own that starts with the current stores. Stores entered on one side of the call aren't
 * visible on the other.
 *
 * @template R
 * @param {() => R} fn
 * @returns {R}
 */
function runInOwnContext (fn) {
  return contexts.run(new Map(contexts.getStore()), fn)
}

/**
 * Wraps `fn` to run every call in a context of its own.
 *
 * @template {Function} T
 * @param {T} fn
 * @returns {T}
 */
function withOwnContext (fn) {
  return /** @type {T} */ (/** @type {unknown} */ (function (...args) {
    return runInOwnContext(() => fn.apply(this, args))
  }))
}

module.exports = { WorkersStorage, runInOwnContext, withOwnContext }
