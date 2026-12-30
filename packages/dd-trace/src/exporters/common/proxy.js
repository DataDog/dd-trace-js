'use strict'

const { isIPv6 } = require('node:net')

const { settings } = require('./settings')

let defaultAgentKey
let getProxyForUrl
let proxyAgents
let ProxyAgent

/**
 * Returns an HttpsProxyAgent that fails a proxy connection with a retriable ETIMEDOUT unless the proxy accepts the
 * tunnel within the configured connect timeout. The proxy agent opens its own sockets, so the timeout in
 * `agents.js` does not reach them.
 */
function getProxyAgentClass () {
  if (ProxyAgent) return ProxyAgent

  const { HttpsProxyAgent } = require('../../../../../vendor/dist/https-proxy-agent')

  ProxyAgent = class ProxyAgent extends HttpsProxyAgent {
    /**
     * @param {import('node:http').ClientRequest} request
     * @param {import('../../../../../vendor/node_modules/agent-base').AgentConnectOpts} options
     * @returns {Promise<import('node:net').Socket>}
     */
    async connect (request, options) {
      const timeoutMs = settings.connectTimeoutMs
      if (!timeoutMs) return super.connect(request, options)

      const controller = new AbortController()
      // In two halves for the same reason as in `agents.js`.
      const half = timeoutMs >> 1
      let timer = setTimeout(() => {
        timer = setTimeout(() => controller.abort(), timeoutMs - half)
        timer.unref?.()
      }, half)
      timer.unref?.()

      // The socket to the proxy is created synchronously from `connectOpts` when `connect()` starts.
      const { connectOpts } = this
      this.connectOpts = { ...connectOpts, signal: controller.signal }
      let connecting
      try {
        connecting = super.connect(request, options)
      } finally {
        this.connectOpts = connectOpts
      }

      try {
        return await connecting
      } catch (error) {
        if (!controller.signal.aborted) throw error
        throw Object.assign(new Error(`Connection timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' })
      } finally {
        clearTimeout(timer)
      }
    }

    /**
     * @param {import('node:http').ClientRequest} request
     * @param {import('node:https').RequestOptions} options
     * @param {(error: Error | null, socket?: import('node:net').Socket) => void} callback
     */
    createSocket (request, options, callback) {
      super.createSocket(request, options, (error, socket) => {
        // Node.js can reconnect twice for one queued request when several pooled sockets close together. Only
        // report a failure to a request that has neither failed already nor received the other connection.
        if (!error || (!request.closed && !request.socket)) callback(error, socket)
        if (error) this.#serveNextRequest(request, options)
      })
    }

    /**
     * Node.js serves queued requests when a pooled socket is freed or closes. A connection that fails before
     * `connect()` returns a socket never joins the pool, so the requests queued behind it are served here.
     *
     * @param {import('node:http').ClientRequest} failedRequest
     * @param {import('node:https').RequestOptions} options
     */
    #serveNextRequest (failedRequest, options) {
      // AgentBase otherwise infers this from the node:https call stack, which is gone by now.
      options = { ...options, secureEndpoint: true }
      const name = this.getName(options)
      const queue = this.requests[name]
      if (queue === undefined) return

      // Node.js leaves the request in the queue when it reconnects for it after a pooled socket closed.
      const failedIndex = queue.indexOf(failedRequest)
      if (failedIndex !== -1) queue.splice(failedIndex, 1)

      const next = queue.shift()
      if (queue.length === 0) delete this.requests[name]
      if (next !== undefined) this.addRequest(next, options)
    }
  }

  return ProxyAgent
}

/**
 * Selects a proxy agent for an HTTPS target while preserving the direct agent's pool boundaries.
 *
 * @param {string|URL|object} url
 * @param {import('node:http').Agent|false} [directAgent]
 * @returns {import('node:http').Agent|false|undefined}
 */
function getHttpsProxyAgent (url, directAgent) {
  getProxyForUrl ??= require('../../../../../vendor/dist/proxy-from-env').getProxyForUrl

  const host = typeof url === 'string' ? undefined : url.host ?? url.hostname
  const isUnbracketedIPv6 = typeof host === 'string' && host.includes(':') && isIPv6(host)
  const target = typeof url === 'string'
    ? url
    : { protocol: url.protocol, host: isUnbracketedIPv6 ? `[${host}]` : host, port: url.port }
  const proxyUrl = getProxyForUrl(target)
  if (!proxyUrl) return directAgent

  directAgent ??= require('node:https').globalAgent

  if (proxyAgents === undefined) {
    defaultAgentKey = {}
    proxyAgents = new WeakMap()
  }
  const cacheKey = directAgent || defaultAgentKey
  let agents = proxyAgents.get(cacheKey)
  if (agents === undefined) {
    agents = new Map()
    proxyAgents.set(cacheKey, agents)
  }

  let agent = agents.get(proxyUrl)
  if (agent === undefined) {
    const HttpsProxyAgent = getProxyAgentClass()
    const options = directAgent
      ? { keepAlive: directAgent.keepAlive, maxSockets: directAgent.maxSockets }
      : undefined
    agent = new HttpsProxyAgent(proxyUrl, options)
    // AgentBase normally infers this from the node:https call stack. Interceptors such as MSW
    // construct http.ClientRequest directly, so identify the target protocol explicitly.
    agent.protocol = 'https:'
    agents.set(proxyUrl, agent)
  }
  return agent
}

module.exports = { getHttpsProxyAgent }
