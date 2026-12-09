'use strict'

const PLACEHOLDER = '*'
const ABSOLUTE_HTTP_TARGET = /^https?:\/\//i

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
 * Find where a static segment or API version stops, up to the next escape.
 *
 * @param {string} path request path or decoded segment
 * @param {number} start inclusive segment start
 * @param {number} limit exclusive scan limit
 */
function preservedSegmentEnd (path, start, limit) {
  let end = start
  for (; end < limit; end++) {
    if (!isStaticPathCharacter(path.charCodeAt(end))) break
  }

  if (end === start + 1 && path.charCodeAt(start) === 118) {
    for (; end < limit; end++) {
      const code = path.charCodeAt(end)
      if (code < 48 || code > 57) break
    }
  }
  return end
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

  const rooted = path[0] === '/'
  const length = path.length
  let quantized = rooted ? '' : '/'
  let copyFrom = 0
  let escape = path.indexOf('%')
  if (escape === -1) escape = length
  let start = rooted ? 1 : 0

  while (start < length) {
    const stop = preservedSegmentEnd(path, start, escape)
    if (stop === length) break
    if (path.charCodeAt(stop) === 47) {
      start = stop + 1
      continue
    }

    const slash = path.indexOf('/', stop)
    const end = slash === -1 ? length : slash
    let replacement = PLACEHOLDER

    if (escape < end) {
      if (stop === escape) {
        const decoded = decodeSegment(path, start, end, escape)
        if (decoded && preservedSegmentEnd(decoded, 0, decoded.length) === decoded.length) {
          replacement = decoded
        }
      }
      escape = path.indexOf('%', end + 1)
      if (escape === -1) escape = length
    }

    quantized += path.slice(copyFrom, start) + replacement
    copyFrom = end
    start = end + 1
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
    if (method === 'CONNECT') return method

    if ((firstChar === 'h' || firstChar === 'H') && ABSOLUTE_HTTP_TARGET.test(path)) {
      const authorityStart = path[4] === ':' ? 7 : 8
      const pathStart = path.indexOf('/', authorityStart)
      path = pathStart === -1 ? '/' : path.slice(pathStart)
    }
  }

  return `${method} ${quantizePath(path)}`
}

module.exports = {
  clientResourceName,
  quantizePath,
}
