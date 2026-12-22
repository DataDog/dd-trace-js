'use strict'

const http = require('http')
const https = require('https')
const { storage } = require('../../../../datadog-core')

const legacyStorage = storage('legacy')

const keepAlive = true

/** @type {typeof import('../../config') | undefined} */
let getConfig

/**
 * Destroys the socket with a retriable ETIMEDOUT unless it connects within the configured timeout.
 *
 * The request timeout only starts once a request is assigned a socket, so a connect that hangs until the operating
 * system gives up would otherwise stall every request queued behind it on a bounded pool.
 *
 * @param {import('net').Socket} socket
 */
function limitConnectTime (socket) {
  // Required lazily: the config module loads request.js, which loads this module.
  getConfig ??= require('../../config')
  const timeoutMs = getConfig().exporter.DD_TRACE_AGENT_CONNECT_TIMEOUT_MS
  if (!timeoutMs) return

  const timer = setTimeout(() => {
    const error = new Error(`Connection timed out after ${timeoutMs}ms`)
    socket.destroy(Object.assign(error, { code: 'ETIMEDOUT' }))
  }, timeoutMs)
  timer.unref?.()

  const clear = () => {
    clearTimeout(timer)
    socket.off('connect', clear)
    socket.off('close', clear)
  }
  socket.once('connect', clear)
  socket.once('close', clear)
}

/**
 * Creates an agent class that suppresses tracing around socket lifecycle operations.
 *
 * @param {typeof http.Agent|typeof https.Agent} BaseAgent
 * @param {number} maxSockets
 * @returns {typeof http.Agent|typeof https.Agent}
 */
function createAgentClass (BaseAgent, maxSockets) {
  class CustomAgent extends BaseAgent {
    constructor () {
      super({ keepAlive, maxSockets })
    }

    createConnection (...args) {
      return this._noop(() => {
        const socket = super.createConnection(...args)
        if (socket) limitConnectTime(socket)
        return socket
      })
    }

    keepSocketAlive (...args) {
      return this._noop(() => super.keepSocketAlive(...args))
    }

    reuseSocket (...args) {
      return this._noop(() => super.reuseSocket(...args))
    }

    _noop (callback) {
      return legacyStorage.run({ noop: true }, callback)
    }
  }

  return CustomAgent
}

/**
 * Creates isolated HTTP and HTTPS agents with a bounded connection pool.
 *
 * @param {number} maxSockets
 * @returns {{ httpAgent: http.Agent, httpsAgent: https.Agent }}
 */
function createAgents (maxSockets) {
  const HttpAgent = createAgentClass(http.Agent, maxSockets)
  const HttpsAgent = createAgentClass(https.Agent, maxSockets)

  return {
    httpAgent: new HttpAgent(),
    httpsAgent: new HttpsAgent(),
  }
}

const { httpAgent, httpsAgent } = createAgents(1)

module.exports = {
  createAgents,
  httpAgent,
  httpsAgent,
}
