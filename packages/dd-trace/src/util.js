'use strict'

const path = require('path')
const { inspect, types: { isTypedArray } } = require('node:util')

const { ERROR_STACK, ERROR_MESSAGE, ERROR_TYPE, ERROR_FULL_SERIALIZED } = require('./constants')

/**
 * @typedef {Int8Array | Uint8Array | Uint8ClampedArray | Int16Array | Uint16Array | Int32Array | Uint32Array |
 *   Float32Array | Float64Array | BigInt64Array | BigUint64Array | DataView} BinaryView
 */

const getTypedArrayLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length').get

/**
 * `for-in` with an early return is the only allocation-free shape for
 * "does this object have any own enumerable properties". Microbenchmarks
 * pin it as 1.3-1.4x faster than `Object.keys(obj).length === 0` across
 * small / medium / large objects -- enough that hot paths in the AWS SDK
 * and AppSec reporter promote it.
 *
 * @param {object | undefined} obj
 */
function isEmpty (obj) {
  if (Array.isArray(obj) || ArrayBuffer.isView(obj)) {
    // `for-in` materializes every index key up front, which exhausts memory on large bodies, so return as soon as
    // there are elements. Empty ones have no index keys to materialize, so check their own keys, which still detects
    // named properties without walking a Buffer's enumerable prototype methods.
    const length = Array.isArray(obj) ? obj.length : typedArrayLength(obj)
    // eslint-disable-next-line no-restricted-syntax
    return length === 0 && Object.keys(obj).length === 0
  }
  // `for-in` over a string also materializes every index key, so large raw string bodies need the same shortcut.
  if (typeof obj === 'string') return obj.length === 0
  // eslint-disable-next-line no-unreachable-loop
  for (const _ in obj) return false
  return true
}

/**
 * Reads the element count through the intrinsic getter, which, unlike `view.length`, an instance or subclass cannot
 * shadow with application code. A `DataView` exposes no indexed elements, so it counts as zero.
 *
 * @param {BinaryView} view
 */
function typedArrayLength (view) {
  return isTypedArray(view) ? getTypedArrayLength.call(view) : 0
}

function isTrue (str) {
  str = String(str).toLowerCase()
  return str === 'true' || str === '1'
}

function isFalse (str) {
  str = String(str).toLowerCase()
  return str === 'false' || str === '0'
}

function isError (value) {
  return Boolean(value?.message || value instanceof Error)
}

const BUILT_IN_ERROR_NAMES = new Set([
  'AggregateError',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SuppressedError',
  'SyntaxError',
  'TypeError',
  'URIError',
])

/**
 * Returns the value for the `error.type` tag. An explicit `name` wins. A subclass that inherits its `name` from a
 * built-in error (`class InvalidInputError extends Error {}`) reports its constructor name instead of `Error`.
 *
 * @param {unknown} error
 */
function getErrorType (error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return
  if (Object.hasOwn(error, 'name')) return error.name
  let prototype = Object.getPrototypeOf(error)
  while (prototype && !Object.hasOwn(prototype, 'name')) {
    prototype = Object.getPrototypeOf(prototype)
  }
  if (!prototype) {
    const name = error.constructor?.name
    return name === 'Object' ? undefined : name
  }
  const isBuiltIn = Object.hasOwn(prototype, 'constructor') && BUILT_IN_ERROR_NAMES.has(prototype.constructor?.name)
  return (isBuiltIn && error.constructor?.name) || error.name
}

// Matches a glob pattern to a given subject string
function globMatch (pattern, subject) {
  if (typeof pattern === 'string') pattern = pattern.toLowerCase()
  if (typeof subject === 'string') subject = subject.toLowerCase()
  if (typeof subject === 'number' && Number.isInteger(subject)) subject = String(subject)

  let px = 0 // [p]attern inde[x]
  let sx = 0 // [s]ubject inde[x]
  let nextPx = 0
  let nextSx = 0
  while (px < pattern.length || sx < subject.length) {
    if (px < pattern.length) {
      const c = pattern[px]
      switch (c) {
        case '?':
          if (sx < subject.length) {
            px++
            sx++
            continue
          }
          break
        case '*':
          nextPx = px
          nextSx = sx + 1
          px++
          continue
        default: // ordinary character
          if (sx < subject.length && subject[sx] === c) {
            px++
            sx++
            continue
          }
          break
      }
    }
    if (nextSx > 0 && nextSx <= subject.length) {
      px = nextPx
      sx = nextSx
      continue
    }
    return false
  }
  return true
}

/**
 * Return the segment at {index} when splitting {string} on {separator}, without
 * allocating the intermediate array. Equivalent to
 * `string.split(separator, index + 1)[index]`, but `split` with a limit forces
 * V8 off its constant-limit fast path (per-call ToUint32 plus an array
 * allocation), making it 60-170% slower than this scan for the small inputs
 * tracer code splits (paths, request lines, version strings).
 *
 * @param {string} string
 * @param {string} separator
 * @param {number} index
 * @param {string} [fallback] returned when fewer than {index} + 1 segments exist
 * @returns {string | undefined}
 */
function getSegment (string, separator, index, fallback) {
  let start = 0
  for (let i = 0; i < index; i++) {
    const next = string.indexOf(separator, start)
    if (next === -1) return fallback
    start = next + separator.length
  }
  const end = string.indexOf(separator, start)
  return end === -1 ? string.slice(start) : string.slice(start, end)
}

/**
 * Return the path portion of a request target, dropping any query string and fragment.
 *
 * @param {string} target
 */
function stripQueryAndFragment (target) {
  let query = target.indexOf('?')
  // For a long query, the fragment search only needs the prefix before it.
  if (query !== -1 && target.length - query >= 64) {
    target = target.slice(0, query)
    query = -1
  }
  const fragment = target.indexOf('#')
  const cut = query === -1 || (fragment !== -1 && fragment < query) ? fragment : query
  return cut === -1 ? target : target.slice(0, cut)
}

function calculateDDBasePath (dirname) {
  // Bundled into ESM output, `__dirname` is not defined. Bundled into CJS output, it is the bundle's directory,
  // which may contain an unrelated `packages` segment (e.g. a monorepo). Only this file's own directory identifies
  // where dd-trace lives.
  const suffix = path.sep + path.join('packages', 'dd-trace', 'src')
  if (dirname === undefined || !dirname.endsWith(suffix)) return
  return dirname.slice(0, -suffix.length) + path.sep
}

function normalizePluginEnvName (envPluginName, makeLowercase = false) {
  if (envPluginName.startsWith('@')) {
    envPluginName = envPluginName.slice(1)
  }
  envPluginName = envPluginName.replaceAll(/[^a-z0-9_]/ig, '_')
  return makeLowercase ? envPluginName.toLowerCase() : envPluginName
}

/**
 * @typedef {{ name?: unknown, message?: unknown, code?: unknown, stack?: unknown }} ErrorLike
 */

/**
 * Serializes a thrown value, or returns undefined when its custom inspection throws.
 *
 * @param {unknown} value
 */
function serializeError (value) {
  let serialized
  try {
    serialized = inspect(value)
  } catch {}
  return serialized
}

/**
 * @param {Record<string, unknown>} object
 * @param {ErrorLike} error
 * @returns {Record<string, unknown>}
 */
function addErrorProperties (object, error) {
  const message = error.message || error.code
  if (message != null) object[ERROR_MESSAGE] = message
  const type = getErrorType(error)
  if (type != null) object[ERROR_TYPE] = type
  if (error.stack != null) object[ERROR_STACK] = error.stack
  const serialized = serializeError(error)
  if (serialized !== undefined) object[ERROR_FULL_SERIALIZED] = serialized
  return object
}

/**
 * @param {import('./opentracing/span')} span
 * @param {unknown} error
 */
function addErrorTagsToSpan (span, error) {
  if (isError(error)) {
    span.addTags(addErrorProperties({}, /** @type {ErrorLike} */ (error)))
  } else if (error != null) {
    const serialized = serializeError(error)
    if (serialized !== undefined) span.setTag(ERROR_FULL_SERIALIZED, serialized)
  }
}

/**
 * Formats a sampling rate as a string with up to 6 decimal digits and no trailing zeros.
 *
 * @param {number} rate
 */
function formatKnuthRate (rate) {
  const string = rate.toFixed(6)
  for (let i = string.length - 1; i > 0; i--) {
    if (string[i] === '0') continue
    return string.slice(0, i + (string[i] === '.' ? 0 : 1))
  }
}

/**
 * @param {string} value
 * @param {number} maxBytes The largest allowed UTF-8 byte length.
 */
function exceedsUtf8ByteLimit (value, maxBytes) {
  // UTF-8 uses one to three bytes per UTF-16 code unit.
  const length = value.length
  if (length * 3 <= maxBytes) return false

  return length > maxBytes || Buffer.byteLength(value, 'utf8') > maxBytes
}

/**
 * Truncates an oversized string without retaining its original backing store.
 *
 * @param {string} value
 * @param {number} maxLength
 * @param {string} [suffix]
 */
function truncateString (value, maxLength, suffix = '') {
  // V8 flattens this bounded concatenation before creating the slice.
  return (' ' + value.slice(0, maxLength - suffix.length)).slice(1) + suffix
}

/**
 * Decode percent-encoding like `decodeURIComponent`, but return the value as is if a `%` doesn't start an escape
 * sequence, as in a file named `100%.ts`.
 *
 * @param {string} value - The value to decode
 */
function safeDecodeURIComponent (value) {
  if (!value.includes('%')) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Decode the percent-encoding in the path of a file URL, but keep its query and fragment as they are, because URLs
 * whose queries only differ in their encoding load distinct ES modules.
 *
 * @param {string} url - The file URL, the part of it that follows `file://`, or a URL relative to a file URL
 */
function decodeFileUrl (url) {
  const path = stripQueryAndFragment(url)
  return path === url ? safeDecodeURIComponent(url) : safeDecodeURIComponent(path) + url.slice(path.length)
}

module.exports = {
  addErrorProperties,
  addErrorTagsToSpan,
  isEmpty,
  isTrue,
  isFalse,
  isError,
  getErrorType,
  globMatch,
  getSegment,
  stripQueryAndFragment,
  safeDecodeURIComponent,
  decodeFileUrl,
  ddBasePath: globalThis.__DD_ESBUILD_BASEPATH ||
    calculateDDBasePath(typeof __dirname === 'string' ? __dirname : undefined),
  normalizePluginEnvName,
  serializeError,
  formatKnuthRate,
  exceedsUtf8ByteLimit,
  truncateString,
  typedArrayLength,
}
