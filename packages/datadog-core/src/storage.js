'use strict'

const { AsyncLocalStorage } = require('async_hooks')

/**
 * A span saves the active handle at creation so it can recover the store
 * when it is activated in another context.
 *
 * AsyncContextFrame keeps the store in the frame. The async_hooks backend
 * attaches its value to the resource, so it needs an opaque handle to keep
 * the store out of logs when an application prints the resource.
 *
 * @template T
 * @typedef {Record<string, T>} Store
 */
class DatadogStorage extends AsyncLocalStorage {
  /**
   * Under AsyncContextFrame the handle is the store itself.
   *
   * @returns {Store<unknown>}
   */
  getHandle () {
    return super.getStore()
  }

  /**
   * @param {Store<unknown>} [handle] A handle from `getHandle()`; defaults to
   * the active one. Under ACF the handle is the store, so it is returned as-is.
   * @returns {Store<unknown> | undefined}
   * @override
   */
  getStore (handle) {
    return handle ?? super.getStore()
  }
}

// To handle all versions always correct, feature detect AsyncContextFrame and
// fallback to manual approach if not active. With ACF `run` delegates to
// `enterWith`, without ACF `run` does not.
const isACFActive = (() => {
  let active = false
  const als = new AsyncLocalStorage()
  als.enterWith = () => { active = true }
  als.run(1, () => {})
  als.disable()
  return active
})()

function getStoreHandles () {
  const { NODE_MAJOR } = require('../../../version')
  // Guardrail startup still loads storage on older runtimes that cannot parse class static blocks.
  if (NODE_MAJOR >= 18) {
    return require('./store-handle')
  }

  const stores = new WeakMap()
  class StoreHandle {
    /** @param {Store<unknown> | undefined} store */
    constructor (store) {
      stores.set(this, store)
      this.noop = store?.noop
    }
  }

  return {
    StoreHandle,
    /** @param {object | undefined} handle */
    resolve: handle => stores.get(handle),
  }
}

if (!isACFActive) {
  const { StoreHandle, resolve } = getStoreHandles()
  const superGetStore = AsyncLocalStorage.prototype.getStore
  const superEnterWith = AsyncLocalStorage.prototype.enterWith
  // @ts-expect-error Node calls this undocumented AsyncLocalStorage hook.
  const superPropagate = AsyncLocalStorage.prototype._propagate

  /**
   * Node can omit the trigger resource while the inspector is paused. Guard
   * the shared hook because every enabled AsyncLocalStorage receives the call.
   *
   * @param {object} resource
   * @param {object | undefined} triggerResource
   * @param {string} type
   */
  AsyncLocalStorage.prototype._propagate = function _propagate (resource, triggerResource, type) {
    if (triggerResource) {
      superPropagate.call(this, resource, triggerResource, type)
    }
  }

  /**
   * @param {Store<unknown>} [store]
   */
  DatadogStorage.prototype.enterWith = function enterWith (store) {
    superEnterWith.call(this, new StoreHandle(store))
  }

  /**
   * @param {object} [handle]
   * @returns {Store<unknown> | undefined}
   */
  DatadogStorage.prototype.getStore = function getStore (handle) {
    if (!handle) {
      handle = superGetStore.call(this)
    }
    return resolve(handle)
  }

  /**
   * Without ACF, `super.run()` does not delegate to `enterWith()`, so the
   * opaque handle is never created and `getStore()` would miss. Drive the
   * handle path manually and restore the prior handle on the way out.
   *
   * @template R
   * @template {unknown[]} TArgs
   * @param {Store<unknown>} store
   * @param {(...args: TArgs) => R} fn
   * @param {TArgs} args
   * @returns {R}
   * @override
   */
  DatadogStorage.prototype.run = function run (store, fn, ...args) {
    const prior = superGetStore.call(this)
    this.enterWith(store)
    try {
      return Reflect.apply(fn, null, args)
    } finally {
      superEnterWith.call(this, prior)
    }
  }
}

/**
 * For convenience, we use the `storage` function as a registry of namespaces
 * corresponding to DatadogStorage instances. This lets us have separate
 * storages for separate purposes.
 * @type {Record<string, DatadogStorage>}
 */
const storages = Object.create(null)

/**
 *
 * @param {string} namespace The namespace to use
 * @returns {DatadogStorage}
 */
function storage (namespace) {
  if (!storages[namespace]) {
    storages[namespace] = new DatadogStorage()
  }
  return storages[namespace]
}

module.exports = { storage, isACFActive }
