'use strict'

const capture = Symbol('legacy scope capture')
const activation = Symbol('legacy scope activation')
const metadataKey = Symbol('legacy scope metadata')

/** @typedef {Record<string | symbol, unknown>} LegacyStore */
/**
 * @template {unknown[]} TArgs
 * @typedef {(...args: TArgs) => LegacyStore} LegacyStoreFactory
 */

class Capture {
  #metadata

  /** @param {Record<string | symbol, unknown>} metadata */
  constructor (metadata) {
    this.#metadata = metadata
  }

  get [metadataKey] () {
    return this.#metadata
  }
}

const empty = new Capture(Object.freeze({}))

class SpanOnlyScope {
  /** @param {object | null | undefined} span */
  constructor (span) {
    this.span = span
  }

  get [metadataKey] () {
    return this
  }
}

class MetadataScope {
  #capture
  #metadata
  #view

  /**
   * @param {object | null | undefined} span
   * @param {Record<string | symbol, unknown>} metadata
   */
  constructor (span, metadata) {
    this.span = span
    this.#metadata = metadata
  }

  get [activation] () {
    return this
  }

  get [capture] () {
    this.#capture ??= new Capture(this.#metadata)
    return this.#capture
  }

  get [metadataKey] () {
    return this.#metadata
  }

  get noop () {
    return this.#metadata.noop
  }

  // Legacy integrations read and write flat stores. Keep this view lazy so
  // trace creation and activation can use the underlying record directly.
  getStore () {
    this.#view ??= new Proxy(this.#metadata, this)
    return this.#view
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   */
  get (metadata, key) {
    if (key === capture) {
      return this[capture]
    }
    if (key === activation) {
      return this
    }
    if (key === metadataKey) {
      return metadata
    }
    return key === 'span' ? this.span : metadata[key]
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   * @param {unknown} value
   */
  set (metadata, key, value) {
    if (key !== 'span') return Reflect.set(metadata, key, value)
    metadata.span = undefined
    return Reflect.set(this, key, value)
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   */
  getOwnPropertyDescriptor (metadata, key) {
    return Reflect.getOwnPropertyDescriptor(key === 'span' ? this : metadata, key)
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   */
  deleteProperty (metadata, key) {
    if (key === 'span') Reflect.deleteProperty(this, key)
    return Reflect.deleteProperty(metadata, key)
  }
}

/**
 * @param {Record<string | symbol, unknown> | SpanOnlyScope | MetadataScope | Capture | undefined} source
 * @param {object | null | undefined} span
 */
function createLegacyScope (source, span) {
  if (!source) return new SpanOnlyScope(span)
  const metadata = source[metadataKey]
  // Reserve the flat store's span slot without retaining the previous span.
  if (metadata === undefined) return new MetadataScope(span, { ...source, span: undefined })
  if (source === empty || metadata === source) return new SpanOnlyScope(span)
  return new MetadataScope(span, { ...metadata, span: undefined })
}

/** @param {unknown} store */
function getCapture (store) {
  if (store instanceof SpanOnlyScope) {
    return empty
  }
  return store?.[capture]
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
  if (Object.hasOwn(scope, 'span')) {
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
