'use strict'

const activation = Symbol('legacy scope activation')
const metadataKey = Symbol('legacy scope metadata')
const emptyMetadata = Object.freeze({ span: undefined })

/** @typedef {Record<string | symbol, unknown>} LegacyStore */
/**
 * @template {unknown[]} TArgs
 * @typedef {(...args: TArgs) => LegacyStore} LegacyStoreFactory
 */

class Capture {
  #metadata

  /** @param {LegacyStore | undefined} metadata */
  constructor (metadata) {
    this.#metadata = metadata
  }

  get [metadataKey] () {
    return this.#metadata ?? emptyMetadata
  }

  getWritableMetadata () {
    this.#metadata ??= { span: undefined }
    return this.#metadata
  }
}

class MetadataScope {
  #spanOrStore
  /** @type {LegacyStore | Capture | undefined} */
  #metadata
  #view

  /**
   * @param {object | null | undefined} span
   * @param {LegacyStore} [metadata]
   */
  constructor (span, metadata) {
    this.#spanOrStore = span
    this.#metadata = metadata
  }

  get span () {
    return this.#view === undefined
      ? this.#spanOrStore
      : Reflect.get(this.#spanOrStore, 'span', this.#view)
  }

  get [activation] () {
    return this
  }

  getCapture () {
    if (!(this.#metadata instanceof Capture)) {
      let metadata = this.#metadata
      if (this.#view) {
        // The flat store owns its span. A captured child only needs its metadata.
        metadata = { ...metadata }
        if (Object.hasOwn(metadata, 'span')) metadata.span = undefined
      }
      this.#metadata = new Capture(metadata)
    }
    return this.#metadata
  }

  get [metadataKey] () {
    return this.#metadata instanceof Capture ? this.#metadata[metadataKey] : this.#metadata ?? emptyMetadata
  }

  get noop () {
    return this[metadataKey].noop
  }

  // Legacy integrations read and write flat stores. Keep this view lazy so
  // trace creation and activation can use the underlying record directly.
  getStore () {
    if (this.#view === undefined) {
      this.#metadata ??= {}
      const flat = this.#metadata instanceof Capture ? { ...this.#metadata[metadataKey] } : this.#metadata
      flat.span = this.#spanOrStore
      this.#spanOrStore = flat
      // V8 can skip an inherited get trap when the handler prototype also has symbol keys.
      this.get = this.getStoreProperty
      this.#view = new Proxy(flat, this)
    }
    return this.#view
  }

  /**
   * @param {LegacyStore} store
   * @param {string | symbol} key
   * @param {unknown} receiver
   */
  getStoreProperty (store, key, receiver) {
    if (key === activation) {
      return this
    }
    if (key === metadataKey) {
      return this[metadataKey]
    }
    return Reflect.get(store, key, receiver)
  }

  /**
   * @param {LegacyStore} store
   * @param {string | symbol} key
   * @param {PropertyDescriptor} descriptor
   */
  defineProperty (store, key, descriptor) {
    // Detach before installing an accessor so capture never evaluates user code.
    if ('get' in descriptor || 'set' in descriptor) this.getCapture()
    if (!Reflect.defineProperty(store, key, descriptor)) return false
    if (this.#metadata instanceof Capture) {
      const metadata = this.#metadata.getWritableMetadata()
      const own = Object.getOwnPropertyDescriptor(store, key)
      if (key === 'span') {
        Object.defineProperty(metadata, key, {
          configurable: true,
          enumerable: own.enumerable,
          writable: true,
          value: undefined,
        })
      } else {
        Object.defineProperty(metadata, key, own)
      }
    }
    return true
  }

  /**
   * @param {LegacyStore} store
   * @param {string | symbol} key
   */
  deleteProperty (store, key) {
    if (!Reflect.deleteProperty(store, key)) return false
    if (this.#metadata instanceof Capture) Reflect.deleteProperty(this.#metadata.getWritableMetadata(), key)
    return true
  }
}

/**
 * @param {Record<string | symbol, unknown> | MetadataScope | Capture | undefined} source
 * @param {object | null | undefined} span
 */
function createLegacyScope (source, span) {
  if (!source) return new MetadataScope(span)
  const metadata = source[metadataKey]
  // Reserve the flat store's span slot without retaining the previous span.
  if (metadata === undefined) return new MetadataScope(span, { ...source, span: undefined })
  if (metadata === emptyMetadata) return new MetadataScope(span)
  return new MetadataScope(span, { ...metadata, span: undefined })
}

/** @param {unknown} store */
function getCapture (store) {
  return store?.[activation]?.getCapture()
}

/** @param {Record<string, unknown> | undefined} store */
function getStoreView (store) {
  return store instanceof MetadataScope ? store.getStore() : store
}

/** @param {LegacyStore | undefined} store */
function copyLegacyStore (store) {
  if (!store) {
    return {}
  }

  const scope = /** @type {MetadataScope | undefined} */ (store[activation])
  if (!scope) {
    return { ...store }
  }

  const copy = { ...scope[metadataKey] }
  if (Object.hasOwn(copy, 'span')) {
    copy.span = scope.span
  }
  return copy
}

/** @param {MetadataScope | Record<string | symbol, unknown> | undefined} store */
function getLegacyMetadata (store) {
  return /** @type {LegacyStore | undefined} */ (store?.[metadataKey] ?? store)
}

/**
 * @param {MetadataScope | Record<string | symbol, unknown> | undefined} store
 * @param {string | symbol} key
 * @param {unknown} value
 * @param {object | null} [span]
 */
function forkLegacyMetadata (store, key, value, span = store?.span) {
  if (!(store instanceof MetadataScope) && !span) {
    return { ...store, [key]: value }
  }

  const metadata = { ...getLegacyMetadata(store), span: undefined, [key]: value }
  return new MetadataScope(span, metadata)
}

/** @param {LegacyStore | undefined} store */
function unwrapLegacyScope (store) {
  return /** @type {LegacyStore | undefined} */ (store?.[activation] ?? store)
}

module.exports = {
  Capture,
  copyLegacyStore,
  createLegacyScope: /** @type {LegacyStoreFactory<Parameters<typeof createLegacyScope>>} */ (
    /** @type {unknown} */ (createLegacyScope)
  ),
  getCapture,
  getStoreView,
  getLegacyMetadata,
  forkLegacyMetadata: /** @type {LegacyStoreFactory<Parameters<typeof forkLegacyMetadata>>} */ (forkLegacyMetadata),
  unwrapLegacyScope,
}
