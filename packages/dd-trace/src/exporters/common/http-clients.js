'use strict'

const http = require('http')
const https = require('https')

// HTTP mocking libraries such as nock and MSW replace these module exports when test code sets them up. Test
// Optimization runs inside those test processes, so it captures the request functions when its exporter starts,
// before test code runs, and sends with them to keep its requests from being intercepted, reported as unhandled, or
// failed by the mocks.
let httpClient
let httpsClient

/**
 * Captures the HTTP and HTTPS request functions for Test Optimization requests. Later calls keep the first capture.
 */
function captureHttpClients () {
  httpClient ??= { request: http.request }
  httpsClient ??= { request: https.request }
}

/**
 * Returns the client Test Optimization sends with for the given protocol: the captured one once Test Optimization
 * starts, and the live module before that.
 *
 * @param {string | undefined} protocol
 * @returns {{ request: typeof http.request }}
 */
function getHttpClient (protocol) {
  return protocol === 'https:' ? httpsClient ?? https : httpClient ?? http
}

module.exports = { captureHttpClients, getHttpClient }
