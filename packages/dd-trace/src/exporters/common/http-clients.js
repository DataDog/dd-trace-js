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
let proxiedHttpRequest
let proxiedHttpsRequest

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
  if (!httpClient) return protocol === 'https:' ? https : http

  // Remember global-agent's wrappers so a later ordinary global agent does not take its proxy away.
  if (globalThis.GLOBAL_AGENT ||
      isProxyAgent(http.globalAgent, httpGlobalAgent) ||
      isProxyAgent(https.globalAgent, httpsGlobalAgent)) {
    proxiedHttpRequest = http.request
    proxiedHttpsRequest = https.request
  }

  if (protocol === 'https:') return https.request === proxiedHttpsRequest ? https : httpsClient
  return http.request === proxiedHttpRequest ? http : httpClient
}

/**
 * global-agent routes egress through a proxy by patching the request functions, and its patch looks like a mock's.
 * Both bootstrap(), which also sets globalThis.GLOBAL_AGENT, and createGlobalProxyAgent() replace the global agents
 * with proxy agents that, unlike the ordinary agents test setups install, do not extend http.Agent. Mocks leave the
 * global agents alone.
 *
 * @param {unknown} agent
 * @param {unknown} capturedAgent
 */
function isProxyAgent (agent, capturedAgent) {
  return agent !== capturedAgent && !(agent instanceof http.Agent)
}

module.exports = { captureHttpClients, getHttpClient }
