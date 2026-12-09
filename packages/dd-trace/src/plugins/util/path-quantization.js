'use strict'

const PLACEHOLDER = '*'

/**
 * Preserve ASCII letters, hyphens, underscores, and API versions such as v2.
 *
 * @param {string} path request path or decoded segment
 * @param {number} start inclusive segment start
 * @param {number} end exclusive segment end
 */
function isPreservedSegment (path, start, end) {
  if (path.charCodeAt(start) === 118 && start + 1 < end) {
    const next = path.charCodeAt(start + 1)
    if (next >= 48 && next <= 57) {
      for (let i = start + 2; i < end; i++) {
        const code = path.charCodeAt(i)
        if (code < 48 || code > 57) return false
      }
      return true
    }
  }

  for (let i = start; i < end; i++) {
    const code = path.charCodeAt(i)
    const lower = code | 32
    if ((lower < 97 || lower > 122) && code !== 45 && code !== 95) return false
  }
  return true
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
 * Decode within the original segment boundary. Each non-ASCII byte or invalid
 * escape makes the segment ineligible for preservation.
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
    if (high === -1) return
    const low = hexValue(path.charCodeAt(escape + 2))
    if (low === -1) return

    decoded += path.slice(start, escape) + String.fromCharCode(high * 16 + low)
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
    const slash = path.indexOf('/', start)
    const end = slash === -1 ? length : slash
    let replacement

    if (escape < end) {
      const decoded = decodeSegment(path, start, end, escape)
      replacement = decoded && isPreservedSegment(decoded, 0, decoded.length) ? decoded : PLACEHOLDER
      escape = path.indexOf('%', end + 1)
      if (escape === -1) escape = length
    } else if (start !== end && !isPreservedSegment(path, start, end)) {
      replacement = PLACEHOLDER
    }

    if (replacement !== undefined) {
      quantized += path.slice(copyFrom, start) + replacement
      copyFrom = end
    }
    start = end + 1
  }

  return quantized + path.slice(copyFrom)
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

    // Both http:// and https:// have a slash at index 6.
    if ((firstChar === 'h' || firstChar === 'H') && path[6] === '/') {
      const prefix = path.slice(0, 8).toLowerCase()
      const authorityStart = prefix.startsWith('http://') ? 7 : prefix === 'https://' ? 8 : 0
      if (authorityStart) {
        const pathStart = path.indexOf('/', authorityStart)
        path = pathStart === -1 ? '/' : path.slice(pathStart)
      }
    }
  }

  return `${method} ${quantizePath(path)}`
}

module.exports = {
  clientResourceName,
  quantizePath,
}
