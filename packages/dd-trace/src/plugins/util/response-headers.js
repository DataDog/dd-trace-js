'use strict'

/** @typedef {import('node:http').OutgoingHttpHeader} HeaderValue */
/** @typedef {import('node:http').OutgoingHttpHeaders | Array<HeaderValue | [string, HeaderValue]>} ResponseHeaders */

/**
 * @param {ResponseHeaders} headers
 * @param {string} name
 */
function findHeader (headers, name) {
  if (!headers) return
  if (Array.isArray(headers)) {
    const tuples = Array.isArray(headers[0])
    for (let i = headers.length - (tuples ? 1 : 2); i >= 0; i -= tuples ? 1 : 2) {
      const key = tuples ? headers[i][0] : headers[i]
      if (typeof key === 'string' && key.toLowerCase() === name) return tuples ? i : i + 1
    }
  } else {
    const keys = Object.keys(headers)
    for (let i = keys.length - 1; i >= 0; i--) {
      if (keys[i].toLowerCase() === name) return keys[i]
    }
  }
}

/**
 * @param {ResponseHeaders} headers
 * @param {string | number} key
 */
function getHeaderValue (headers, key) {
  return Array.isArray(headers) && Array.isArray(headers[0]) ? headers[key][1] : headers[key]
}

/**
 * @param {ResponseHeaders} headers
 * @param {string | number | undefined} key
 * @param {string} name
 * @param {HeaderValue} value
 */
function setHeaderValue (headers, key, name, value) {
  if (Array.isArray(headers)) {
    const result = []
    const tuples = Array.isArray(headers[0])
    // Native writeHead ignores custom array iterators.
    for (let i = 0; i < headers.length; i++) result.push(headers[i])
    if (key !== undefined) {
      result[key] = tuples ? [headers[key][0], value] : value
    } else if (tuples) {
      result.push([name, value])
    } else {
      result.push(name, value)
    }
    return result
  }
  return { ...headers, [key ?? name]: value }
}

module.exports = { findHeader, getHeaderValue, setHeaderValue }
