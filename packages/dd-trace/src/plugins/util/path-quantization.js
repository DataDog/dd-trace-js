'use strict'

const PLACEHOLDER = '*'
const ABSOLUTE_HTTP_TARGET = /^https?:\/\//i
const PRESERVED_PATH_PREFIX = /(?:v[0-9]+|[A-Za-z_-]+)?(?:\/(?:v[0-9]+|[A-Za-z_-]+)?)*/y

/**
 * Allow letters, hyphens and underscores in static path segments.
 *
 * @param {number} code character code
 */
function isStaticPathCharacter (code) {
  const lower = code | 32
  return (lower >= 97 && lower <= 122) || code === 45 || code === 95
}

/**
 * Scan preserved segments from the start of the path or a slash.
 *
 * @param {string} path request path or decoded segment
 * @param {number} start inclusive scan offset
 */
function preservedPathEnd (path, start) {
  PRESERVED_PATH_PREFIX.lastIndex = start
  PRESERVED_PATH_PREFIX.test(path)
  return PRESERVED_PATH_PREFIX.lastIndex
}

/**
 * Value of a single hex digit, or -1 for an invalid digit.
 *
 * @param {number} code character code
 */
function hexValue (code) {
  if (code >= 48 && code <= 57) return code - 48 // 0-9
  if (code >= 65 && code <= 70) return code - 55 // A-F
  if (code >= 97 && code <= 102) return code - 87 // a-f
  return -1
}

/**
 * Decode within the original segment boundary. Stop as soon as a byte rules
 * out preserving the segment.
 *
 * @param {string} path request path
 * @param {number} start inclusive segment start
 * @param {number} end exclusive segment end
 * @param {number} escape index of the first percent sign in the segment
 */
function decodeSegment (path, start, end, escape) {
  let decoded = ''

  do {
    if (escape + 2 >= end) return
    const high = hexValue(path.charCodeAt(escape + 1))
    // The preserved ASCII characters fall between '-' (0x2d) and 'z' (0x7a).
    if (high < 2 || high > 7) return
    const low = hexValue(path.charCodeAt(escape + 2))
    if (low === -1) return

    const code = high * 16 + low
    if (!isStaticPathCharacter(code) && (code < 48 || code > 57)) return

    decoded += path.slice(start, escape) + String.fromCharCode(code)
    start = escape + 3
    escape = path.indexOf('%', start)
  } while (escape !== -1 && escape < end)

  return decoded + path.slice(start, end)
}

/**
 * Quantize an HTTP request path into a more generic form that resembles a
 * route, replacing segments that carry request-specific values.
 *
 * This is intentionally separate from `calculateHttpEndpoint` in `./url`, which
 * computes the server-side `http.endpoint` grouping key: that one caps the
 * segment count and classifies segments by type (`{param:int}` and friends),
 * because it optimizes for low cardinality rather than for a resource name that
 * still reads like the request that was made.
 *
 * The path must already have its query string and fragment removed: a `?` or
 * `#` reaching this function is treated as an ordinary special character.
 *
 * The result is always rooted at `/`.
 *
 * @param {string} path query-stripped request path
 */
function quantizePath (path) {
  if (!path || path === '/') return '/'

  const length = path.length
  let quantized = path[0] === '/' ? '' : '/'
  let copyFrom = 0

  while (copyFrom < length) {
    const stop = preservedPathEnd(path, copyFrom)
    if (stop === length) break

    const segmentStart = path.lastIndexOf('/', stop - 1) + 1
    const slash = path.indexOf('/', stop)
    const end = slash === -1 ? length : slash
    let replacement = PLACEHOLDER

    if (path[stop] === '%') {
      const decoded = decodeSegment(path, segmentStart, end, stop)
      if (decoded && preservedPathEnd(decoded, 0) === decoded.length) {
        replacement = decoded
      }
    }

    quantized += path.slice(copyFrom, segmentStart) + replacement
    copyFrom = end
  }

  return quantized + (copyFrom === 0 ? path : path.slice(copyFrom))
}

/**
 * Build an HTTP client span's resource name, appending a quantized path when
 * the feature is enabled.
 *
 * @param {string} method upper-cased HTTP method
 * @param {string} path request target without a query string or fragment
 * @param {boolean} [enabled] whether quantization is enabled
 */
function clientResourceName (method, path, enabled) {
  if (!enabled) {
    return method
  }

  const firstChar = path?.[0]
  if (firstChar !== '/') {
    if (path === '*') return `${method} *`

    if ((firstChar === 'h' || firstChar === 'H') && ABSOLUTE_HTTP_TARGET.test(path)) {
      const authorityStart = path[4] === ':' ? 7 : 8
      const pathStart = path.indexOf('/', authorityStart)
      path = pathStart === -1 ? '/' : path.slice(pathStart)
    } else if (method === 'CONNECT') {
      return method
    }
  }

  return `${method} ${quantizePath(path)}`
}

module.exports = {
  clientResourceName,
  quantizePath,
}
