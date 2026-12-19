'use strict'

const { URL } = require('node:url')

/**
 * Extracts the hostname and explicit port of a request URL without allowing malformed SDK input to
 * break instrumentation.
 *
 * @param {string|URL} url Request URL.
 * @returns {{ hostname?: string, port?: string }} Parsed hostname and port (empty when the URL has none).
 */
function getHostAndPort (url) {
  try {
    const { hostname, port } = new URL(url)
    return { hostname, port: port || undefined }
  } catch {
    return {}
  }
}

module.exports = getHostAndPort
