'use strict'

const http = require('http')
const https = require('https')
const { storage } = require('../../../../datadog-core')
const { settings } = require('./settings')

const legacyStorage = storage('legacy')

const keepAlive = true

/**
 * Destroys the socket with a retriable ETIMEDOUT unless it connects within the configured timeout.
 *
 * The request timeout only starts once a request is assigned a socket, so a connect that hangs until the operating
 * system gives up would otherwise stall every request queued behind it on a bounded pool.
 *
 * @param {import('net').Socket} socket
 */
function limitConnectTime (socket) {
  const timeoutMs = settings.connectTimeoutMs
  if (!timeoutMs) return

  // Waiting in two halves gives the connect at least half the timeout of running event loop: a blocked event loop,
  // such as synchronous module loading at startup, can otherwise use up the whole timeout before the connect runs.
  const half = timeoutMs >> 1
  let timer = setTimeout(() => {
    timer = setTimeout(() => {
      const error = new Error(`Connection timed out after ${timeoutMs}ms`)
      socket.destroy(Object.assign(error, { code: 'ETIMEDOUT' }))
    }, timeoutMs - half)
    timer.unref?.()
  }, half)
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
