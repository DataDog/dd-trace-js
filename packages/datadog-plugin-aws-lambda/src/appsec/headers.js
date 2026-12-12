'use strict'

/**
 * Normalizes header names to lowercase and collapses multi-value headers into a single
 * value for the WAF. Cookie values use semicolons to preserve cookie boundaries; other values use
 * commas. When a name appears in both maps the multi-value one wins.
 *
 * API Gateway v1 and application load balancer payloads carry `headers` and `multiValueHeaders`,
 * both on the request event and on the handler result.
 */
/**
 * @param {Record<string, unknown>} [headers]
 * @param {Record<string, unknown[]>} [multiValueHeaders]
 */
function normalizeHeaders (headers, multiValueHeaders) {
  if (!headers && !multiValueHeaders) { return {} }
  const result = {}
  if (multiValueHeaders) {
    for (const [key, values] of Object.entries(multiValueHeaders)) {
      if (Array.isArray(values) && values.length > 0) {
        const lowerKey = key.toLowerCase()
        result[lowerKey] = values.join(lowerKey === 'cookie' ? '; ' : ', ')
      }
    }
  }
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      const lowerKey = key.toLowerCase()
      if (!(lowerKey in result) && value !== undefined && value !== null) {
        result[lowerKey] = String(value)
      }
    }
  }
  return result
}

module.exports = { normalizeHeaders }
