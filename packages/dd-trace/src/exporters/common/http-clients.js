'use strict'

const http = require('http')
const https = require('https')

// HTTP mocking libraries such as nock and MSW replace these module exports when test code sets them up. Capturing
// them when the tracer loads keeps its own requests from being intercepted, reported as unhandled, or failed by those
// mocks.
const httpClient = { request: http.request }
const httpsClient = { request: https.request }

/**
 * Returns the client the tracer uses to send a request with the given protocol.
 *
 * @param {string | undefined} protocol
 * @returns {{ request: typeof http.request }}
 */
function getHttpClient (protocol) {
  return protocol === 'https:' ? httpsClient : httpClient
}

module.exports = { getHttpClient }
