'use strict'

const { fetchAgentInfo } = require('../agent/info')
const { joinAgentURLPath } = require('../evp_proxy/path')
const metrics = require('../telemetry/metrics').manager.namespace('ai_guard')
const { AIGuardClientError } = require('./errors')
const TAGS = require('./tags')

// Match the Agent information cache lifetime when a route is known to be absent.
const RETRY_INTERVAL_MS = 60_000
const PROXY = '/ai_guard/proxy/'
const STATUSES = new Set([200, 400, 401, 403, 404, 408, 413, 429, 500, 502, 503, 504])
const PROXY_ERRORS = new Set(['path_not_allowed', 'payload_too_large', 'connection_failed', 'network_error'])

/**
 * @param {Error & { code?: string }} error
 */
function errorType (error) {
  switch (error.code) {
    case 'ABORT_ERR':
    case 'ETIMEDOUT':
      return 'timeout'
    case 'ECONNREFUSED':
    case 'ENOENT':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'connection_failed'
    case 'ECONNRESET':
    case 'EPIPE':
      return 'network_error'
    default:
      return 'other'
  }
}

/**
 * @param {string} reason
 */
function unavailable (reason) {
  return new AIGuardClientError(
    `To reach AI Guard, provide DD_API_KEY and DD_APP_KEY or configure the Agent with an application key (${reason})`,
    { telemetryType: TAGS.ERROR_TYPE_CLIENT }
  )
}

/**
 * Discovery errors can quote an Agent URL or response body. Only return stable reasons.
 * @param {URL} url
 * @param {number} timeout
 * @returns {Promise<string|void>} Reason for an unsupported route, or nothing on success.
 */
function discover (url, timeout) {
  return new Promise((resolve, reject) => {
    fetchAgentInfo(url, (error, info) => {
      if (error?.status === 404) {
        resolve('the Agent does not expose /info')
      } else if (error) {
        reject(unavailable('could not read Agent /info'))
      } else if (Array.isArray(info?.endpoints) &&
        info.endpoints.some(endpoint => endpoint === PROXY || endpoint === PROXY.slice(1))) {
        resolve()
      } else {
        resolve('the Agent does not advertise the AI Guard proxy route')
      }
    }, { path: joinAgentURLPath(url, '/info'), signal: AbortSignal.timeout(timeout), retry: false })
  })
}

class AgentRoute {
  #pending
  #route
  #retryAt = 0
  #reason

  /** @param {URL} url */
  constructor (url) {
    this.url = url
  }

  /** @param {number} timeout */
  resolve (timeout) {
    if (this.#route) return this.#route
    if (Date.now() < this.#retryAt) throw unavailable(this.#reason)
    this.#pending ??= this.#probe(timeout)
    return this.#pending
  }

  /** @param {number} timeout */
  async #probe (timeout) {
    try {
      const reason = await discover(this.url, timeout)
      if (reason) {
        this.#backOff(reason)
        throw unavailable(reason)
      }
      this.#route = { url: this.url, path: joinAgentURLPath(this.url, PROXY, 'api/v2/ai-guard/evaluate') }
      return this.#route
    } catch (error) {
      if (error instanceof AIGuardClientError) throw error
      throw unavailable('could not read Agent /info')
    } finally {
      this.#pending = undefined
    }
  }

  /** @param {string} reason */
  #backOff (reason) {
    this.#route = undefined
    this.#reason = reason
    this.#retryAt = Date.now() + RETRY_INTERVAL_MS
  }

  /**
   * @param {{ url: URL, path: string }} route
   * @param {number} status
   * @param {import('node:http').IncomingHttpHeaders} headers
   */
  onResponse (route, status, headers) {
    const code = headers['datadog-agent-proxy-error']
    metrics.count(TAGS.TELEMETRY_AGENT_REQUESTS, {
      status_code: STATUSES.has(status) ? String(status) : 'other',
      error_type: 'none',
      agent_error: code ? (typeof code === 'string' && PROXY_ERRORS.has(code) ? code : 'other') : 'none',
    }).inc(1)

    if (status === 401 || status === 403) {
      throw new AIGuardClientError(
        `AI Guard rejected the Agent's credentials, status ${status}. Check the Agent's API and application keys.`,
        { telemetryType: TAGS.ERROR_TYPE_STATUS }
      )
    }
    // Registered Agent handlers set a version even on a forwarded 404. A late response from
    // a previous route must not invalidate a newly discovered one.
    if (status === 404 && headers['datadog-agent-version'] === undefined) {
      if (route === this.#route) this.#backOff('the Agent no longer advertises the AI Guard proxy route')
      throw new AIGuardClientError('The Agent no longer serves the AI Guard proxy route, status 404', {
        telemetryType: TAGS.ERROR_TYPE_STATUS,
      })
    }
  }

  /** @param {Error & { code?: string }} error */
  onError (error) {
    const type = errorType(error)
    metrics.count(TAGS.TELEMETRY_AGENT_REQUESTS, {
      status_code: 'none', error_type: type, agent_error: 'none',
    }).inc(1)
    return new AIGuardClientError(`AI Guard Agent request failed: ${type}`, { telemetryType: TAGS.ERROR_TYPE_CLIENT })
  }
}

// The SDK and auto-instrumentation each construct a client for the same tracer.
let current

/** @param {URL} url */
function getAgentRoute (url) {
  if (current?.url.href !== url.href) current = new AgentRoute(url)
  return current
}

module.exports = { getAgentRoute }
