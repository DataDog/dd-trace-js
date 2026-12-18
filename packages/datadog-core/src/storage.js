'use strict'

const { AsyncLocalStorage } = require('async_hooks')

const { Capture, copyLegacyStore, getCapture, getStoreView, unwrapLegacyScope } = require('./legacy-scope')

/**
 * `AsyncLocalStorage` with a handle for reading a store from an earlier scope.
 *
 * Under AsyncContextFrame the active value lives in the context frame, so the
 * handle is the store. The `async_hooks` backend attaches the value to the resource
 * object, where it was visible to logging and retained with the resource
 * graph. On those runtimes an opaque handle keeps the value private.
 *
 * @template T
 * @typedef {Record<string, T>} Store
 */
class DatadogStorage extends AsyncLocalStorage {
  /**
   * Reads the underlying ALS value. Under ACF the handle is the store.
   * Without ACF the handle holds the store in a private field.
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

const superEnterWith = AsyncLocalStorage.prototype.enterWith

function getStoreHandleClass () {
  const { NODE_MAJOR, NODE_MINOR } = require('../../../version')
  // Node 16.4 added private brand checks. Older guardrail runtimes must still parse this module.
  if (NODE_MAJOR > 16 || (NODE_MAJOR === 16 && NODE_MINOR >= 4)) {
    return require('./store-handle')
  }

  const stores = new WeakMap()
  return class StoreHandle {
    /** @param {Store<unknown> | undefined} store */
    constructor (store) {
      stores.set(this, store)
      this.noop = store?.noop
    }

    /** @param {object | undefined} handle */
    static resolve (handle) {
      return stores.get(handle)
    }
  }
}

function patchAsyncHooksStorage () {
  const StoreHandle = getStoreHandleClass()
  const superGetStore = AsyncLocalStorage.prototype.getStore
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
    return StoreHandle.resolve(handle)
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

class LegacyStorage extends DatadogStorage {
  capture () {
    const handle = this.getHandle()
    if (handle === undefined) {
      return
    }

    const store = isACFActive ? handle : super.getStore(handle)
    return getCapture(store) ?? handle
  }

  /** @param {Store<unknown> | InstanceType<typeof Capture> | undefined} handle */
  getCapturedScope (handle) {
    if (isACFActive) {
      return handle ?? this.getHandle()
    }
    return handle instanceof Capture ? handle : super.getStore(handle)
  }

  /** @param {Store<unknown>} handle */
  restoreHandle (handle) {
    superEnterWith.call(this, handle)
  }

  /** @param {Store<unknown>} [handle] */
  getActivation (handle) {
    return super.getStore(handle)
  }

  /** @param {Store<unknown>} [handle] */
  getStore (handle) {
    return getStoreView(super.getStore(handle))
  }

  copyStore () {
    return copyLegacyStore(super.getStore())
  }
}

/**
 * For convenience, we use the `storage` function as a registry of namespaces
 * corresponding to DatadogStorage instances. This lets us have separate
 * storages for separate purposes.
 * @type {Record<string, DatadogStorage>}
 */
const storages = Object.create(null)
storages.legacy = new LegacyStorage()

// Node attaches a unique store symbol to each async_hooks storage. Bun exposes
// the propagation hooks but keeps the store in its native frame.
// @ts-expect-error Node does not declare the async_hooks resource key.
const isACFActive = typeof storages.legacy.kResourceStore !== 'symbol'

if (isACFActive) {
  // Keep the raw activation and publish both transitions through enterWith().
  // Native run() can read the flat view or restore a frame without calling enterWith().
  /**
   * @template R
   * @template {unknown[]} TArgs
   * @param {Store<unknown>} store
   * @param {(...args: TArgs) => R} fn
   * @param {TArgs} args
   * @returns {R}
   */
  LegacyStorage.prototype.run = function run (store, fn, ...args) {
    const prior = this.getHandle()
    const activation = unwrapLegacyScope(store)
    if (Object.is(store, prior) || Object.is(activation, prior)) {
      return Reflect.apply(fn, null, args)
    }

    this.enterWith(activation)
    try {
      return Reflect.apply(fn, null, args)
    } finally {
      this.enterWith(prior)
    }
  }
} else {
  patchAsyncHooksStorage()
}

/**
 * @overload
 * @param {'legacy'} namespace
 * @returns {LegacyStorage}
 */
/**
 * @overload
 * @param {string} namespace
 * @returns {DatadogStorage}
 */
/** @param {string} namespace */
function storage (namespace) {
  if (!storages[namespace]) {
    storages[namespace] = new DatadogStorage()
  }
  return storages[namespace]
}

module.exports = { storage, isACFActive }
