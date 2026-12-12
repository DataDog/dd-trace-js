'use strict'

const http = require('http')
const https = require('https')

// HTTP mocking libraries such as nock and MSW replace these module exports when test code sets them up. Test
// Optimization runs inside those test processes, so it captures the request functions when its exporter starts,
// before test code runs, and sends with them to keep its requests from being intercepted, reported as unhandled, or
// failed by the mocks.
let httpClient
let httpsClient
let httpGlobalAgent
let httpsGlobalAgent

/**
 * Captures the HTTP and HTTPS request functions for Test Optimization requests. Later calls keep the first capture.
 */
function captureHttpClients () {
  if (httpClient) return
  httpClient = { request: http.request }
  httpsClient = { request: https.request }
  httpGlobalAgent = http.globalAgent
  httpsGlobalAgent = https.globalAgent
}

/**
 * Returns the client Test Optimization sends with for the given protocol: the captured one once Test Optimization
 * starts, and the live module before that or once global-agent installs a proxy.
 *
 * @param {string | undefined} protocol
 * @returns {{ request: typeof http.request }}
 */
function getHttpClient (protocol) {
  // global-agent routes egress through a proxy by patching these functions, and its patch looks like a mock's. Both
  // bootstrap() and createGlobalProxyAgent() also replace the global agents, which mocks leave alone, so a replaced
  // global agent means requests keep going through the patched functions.
  if (protocol === 'https:') {
    return httpsClient && https.globalAgent === httpsGlobalAgent ? httpsClient : https
  }
  return httpClient && http.globalAgent === httpGlobalAgent ? httpClient : http
}

module.exports = { captureHttpClients, getHttpClient }
