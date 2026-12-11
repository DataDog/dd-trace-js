'use strict'

const http = require('http')
const https = require('https')

// HTTP mocking libraries such as nock and MSW replace these module exports when test code sets them up. Test
// Optimization runs inside those test processes, so it sends its requests with the functions captured when the
// tracer loads, keeping them from being intercepted, reported as unhandled, or failed by the mocks.
const httpClient = { request: http.request }
const httpsClient = { request: https.request }

/**
 * Returns the client captured when the tracer loaded for the given protocol.
 *
 * @param {string | undefined} protocol
 * @returns {{ request: typeof http.request }}
 */
function getHttpClient (protocol) {
  return protocol === 'https:' ? httpsClient : httpClient
}

module.exports = { getHttpClient }
