'use strict'

const { AsyncLocalStorage } = require('async_hooks')

const { Capture, copyLegacyStore, getCapture, getStoreView, unwrapLegacyScope } = require('./legacy-scope')

/**
 * `AsyncLocalStorage` with a handle for reading a store from an earlier scope.
 *
 * Under AsyncContextFrame — Node's default ALS backend on every release that
 * ships it — the active value lives in the context frame and is never written
 * to the async resource, so the store is held directly and the handle is the
 * store. Pre-ACF `async_hooks` instead pinned the value onto the resource
 * object, where it was visible to logging and retained with the resource
 * graph; the `!isACFActive` block below restores the original WeakMap-handle
 * indirection that kept the real store off the resource on those runtimes.
 *
 * @template T
 * @typedef {Record<string, T>} Store
 */
class DatadogStorage extends AsyncLocalStorage {
  /**
   * Reads the underlying ALS value. Under ACF the handle is the store.
   * Without ACF the handle is the WeakMap key.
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

const superEnterWith = AsyncLocalStorage.prototype.enterWith

if (!isACFActive) {
  const superGetStore = AsyncLocalStorage.prototype.getStore
  // @ts-expect-error Node calls this undocumented AsyncLocalStorage hook.
  const superPropagate = AsyncLocalStorage.prototype._propagate

  // Without ACF, ALS writes the entered value onto the async resource. Keep the
  // real store off the resource by entering a small handle and mapping it to
  // the store through a WeakMap, then reversing the lookup on read.
  const stores = new WeakMap()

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
    const handle = { noop: store?.noop }
    stores.set(handle, store)
    superEnterWith.call(this, handle)
  }

  /**
   * @param {object} [handle]
   * @returns {Store<unknown> | undefined}
   */
  DatadogStorage.prototype.getStore = function getStore (handle) {
    if (!handle) {
      handle = superGetStore.call(this)
    }
    if (handle) {
      return stores.get(handle)
    }
  }

  /**
   * Without ACF, `super.run()` does not delegate to `enterWith()`, so the
   * WeakMap handle is never created and `getStore()` would miss. Drive the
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

if (isACFActive) {
  // Native run() saves getStore(), which can materialize the flat view.
  // Preserve the raw activation and let enterWith() publish both transitions.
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
}

/**
 * For convenience, we use the `storage` function as a registry of namespaces
 * corresponding to DatadogStorage instances. This lets us have separate
 * storages for separate purposes.
 * @type {Record<string, DatadogStorage>}
 */
const storages = Object.create(null)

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
    storages[namespace] = namespace === 'legacy' ? new LegacyStorage() : new DatadogStorage()
  }
  return storages[namespace]
}

module.exports = { storage, isACFActive }
