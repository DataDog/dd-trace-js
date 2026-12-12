'use strict'

const capture = Symbol('legacy scope capture')
const activation = Symbol('legacy scope activation')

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

  getMetadata () {
    return this.#metadata
  }
}

const empty = new Capture(Object.freeze({}))

class SpanOnlyScope {
  /** @param {object | null | undefined} span */
  constructor (span) {
    this.span = span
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

  getMetadata () {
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
    return key === 'span' ? this.span : metadata[key]
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   * @param {unknown} value
   */
  set (metadata, key, value) {
    return Reflect.set(key === 'span' ? this : metadata, key, value)
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   */
  has (metadata, key) {
    return key === 'span' ? Object.hasOwn(this, key) : key in metadata
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   */
  getOwnPropertyDescriptor (metadata, key) {
    return Reflect.getOwnPropertyDescriptor(key === 'span' ? this : metadata, key)
  }

  /** @param {Record<string | symbol, unknown>} metadata */
  ownKeys (metadata) {
    const keys = Reflect.ownKeys(metadata)
    const lastIndex = keys.length - 1
    const spanIndex = keys.indexOf('span')

    if (spanIndex !== -1) {
      // Move the slot from the flat copy to the end, where the view exposes the active span.
      for (let index = spanIndex; index < lastIndex; index++) {
        keys[index] = keys[index + 1]
      }
      if (Object.hasOwn(this, 'span')) {
        keys[lastIndex] = 'span'
      } else {
        keys.pop()
      }
    } else if (Object.hasOwn(this, 'span')) {
      keys.push('span')
    }

    return keys
  }

  /**
   * @param {Record<string | symbol, unknown>} metadata
   * @param {string | symbol} key
   */
  deleteProperty (metadata, key) {
    return Reflect.deleteProperty(key === 'span' ? this : metadata, key)
  }
}

/**
 * @param {Record<string | symbol, unknown> | SpanOnlyScope | MetadataScope | Capture | undefined} source
 * @param {object | null | undefined} span
 */
function createLegacyScope (source, span) {
  if (!source || source === empty || source instanceof SpanOnlyScope) {
    return new SpanOnlyScope(span)
  }

  const parentScope = source instanceof Capture ? source : source[activation]
  if (parentScope) {
    return new MetadataScope(span, { ...parentScope.getMetadata() })
  }

  // Clear the previous span as part of the spread. The flat view exposes the current span.
  return new MetadataScope(span, { ...source, span: undefined })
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

  const { span: _span, ...copy } = scope.getMetadata()
  if (Object.hasOwn(scope, 'span')) {
    copy.span = scope.span
  }
  return copy
}

/** @param {MetadataScope | Record<string | symbol, unknown> | undefined} store */
function getLegacyMetadata (store) {
  const scope = store instanceof MetadataScope
    ? store
    : /** @type {MetadataScope | undefined} */ (store?.[activation])
  return scope?.getMetadata() ?? store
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

  const { span: _span, ...metadata } = getLegacyMetadata(store) ?? empty.getMetadata()
  metadata[key] = value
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
