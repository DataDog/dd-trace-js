'use strict'

const tracerVersion = require('../../../../package.json').version
const { createAgents } = require('../exporters/common/agents')
const request = require('../exporters/common/request')
const metrics = require('../telemetry/metrics').manager.namespace('ai_guard')
const { getAgentRoute } = require('./agent')
const { AIGuardClientError } = require('./errors')
const { parseEvaluationResponse } = require('./evaluation')
const TAGS = require('./tags')

/**
 * @typedef {import('../config/config-base')} Config
 * @typedef {Pick<Config, 'DD_API_KEY' | 'DD_APP_KEY'> & {
 *   agent: Pick<Config['agent'], 'DD_SITE' | 'DD_TRACE_AGENT_URL'>,
 *   aiguard: Pick<Config['aiguard'], 'DD_AI_GUARD_ENDPOINT' | 'DD_AI_GUARD_TIMEOUT'>
 * }} ClientConfig
 */

// Evaluations can run concurrently on the application's request path.
const { httpAgent, httpsAgent } = createAgents(16)
const sdkHeaders = {
  'Content-Type': 'application/json',
  'DD-AI-GUARD-VERSION': tracerVersion,
  'DD-AI-GUARD-SOURCE': 'SDK',
  'DD-AI-GUARD-LANGUAGE': 'nodejs',
}

/**
 * Resolves the AI Guard host for a Datadog site.
 *
 * @param {string} site
 */
function aiGuardHost (site) {
  return site.split('.').length === 2 ? `app.${site}` : site
}

/**
 * Sends a request to the AI Guard service.
 *
 * @param {string} postData
 * @param {{ url: URL, path?: string }} target
 * @param {number} timeout
 * @param {Record<string, string|undefined>} headers
 * @returns {Promise<{ status: number, text?: string|null, headers: import('node:http').IncomingHttpHeaders }>}
 */
function executeRequest (postData, target, timeout, headers) {
  return new Promise((resolve, reject) => {
    request(postData, {
      ...target,
      method: 'POST',
      headers,
      agent: target.url.protocol === 'https:' ? httpsAgent : httpAgent,
      timeout,
      signal: AbortSignal.timeout(timeout),
      retry: false,
      includeErrorResponseBody: true,
    }, (error, result, status, responseHeaders = {}) => {
      if (status === undefined) {
        reject(error || new Error('AI Guard request completed without a status'))
        return
      }

      const text = error ? /** @type {Error & { responseBody?: string }} */ (error).responseBody : result
      resolve({ status, text, headers: responseHeaders })
    })
  })
}

/** @param {ClientConfig} config */
function createTransport (config) {
  const timeout = config.aiguard.DD_AI_GUARD_TIMEOUT
  if (config.DD_API_KEY && config.DD_APP_KEY) {
    const headers = {
      ...sdkHeaders,
      'DD-API-KEY': config.DD_API_KEY,
      'DD-APPLICATION-KEY': config.DD_APP_KEY,
    }
    const endpoint = config.aiguard.DD_AI_GUARD_ENDPOINT ||
      `https://${aiGuardHost(config.agent.DD_SITE)}/api/v2/ai-guard`
    return {
      name: 'direct',
      /** @param {string} data */
      send (data) {
        return executeRequest(data, { url: new URL(`${endpoint}/evaluate`) }, timeout, headers)
      },
    }
  }

  const agent = getAgentRoute(config.agent.DD_TRACE_AGENT_URL)
  return {
    name: 'agent',
    /** @param {string} data */
    async send (data) {
      const target = await agent.resolve(timeout)
      let response
      try {
        response = await executeRequest(data, target, timeout, sdkHeaders)
      } catch (error) {
        throw agent.onError(error)
      }
      agent.onResponse(target, response.status, response.headers)
      return response
    },
  }
}

class AIGuardClient {
  #transport

  /**
   * @param {ClientConfig} config
   */
  constructor (config) {
    this.#transport = createTransport(config)
  }

  /**
   * Evaluates messages and converts the service response to the internal evaluation contract.
   *
   * @param {import('../../../../index').aiguard.Message[]} messages
   * @param {{ service: string, env?: string }} meta
   * @param {import('../../../../index').aiguard.McpServer[]} [mcpServers] Servers that the MCP tool calls reference.
   * @returns {Promise<NonNullable<ReturnType<typeof parseEvaluationResponse>>>}
   */
  async evaluate (messages, meta, mcpServers) {
    // A request without MCP tool calls keeps the exact payload of earlier versions.
    const attributes = mcpServers?.length
      ? { messages, meta, mcp_servers: mcpServers }
      : { messages, meta }
    const payload = { data: { attributes } }
    // Gauges append samples until the next telemetry flush. One point identifies the transport.
    const transport = metrics.gauge(TAGS.TELEMETRY_TRANSPORT, { transport: this.#transport.name })
    if (!transport.hasPoints()) transport.mark(1)
    try {
      const { status, text } = await this.#transport.send(JSON.stringify(payload))
      if (typeof text !== 'string') throw new TypeError('AI Guard response body is missing')
      let body
      try {
        body = JSON.parse(text)
      } catch (error) {
        // An Agent or reverse proxy can send plain text. JSON.parse quotes that text in its error.
        if (this.#transport.name === 'direct') throw error
        if (status === 200) {
          throw new AIGuardClientError('AI Guard returned invalid JSON', { telemetryType: TAGS.ERROR_TYPE_RESPONSE })
        }
      }
      return this.#parseResponse({ status, body })
    } catch (cause) {
      if (cause instanceof AIGuardClientError) throw cause

      throw new AIGuardClientError(`Unexpected error calling AI Guard service: ${cause.message}`, {
        cause,
        telemetryType: TAGS.ERROR_TYPE_CLIENT,
      })
    }
  }

  /**
   * Validates an AI Guard HTTP response.
   *
   * @param {{ status: number, body: unknown }} response
   * @returns {NonNullable<ReturnType<typeof parseEvaluationResponse>>}
   */
  #parseResponse ({ status, body }) {
    if (status !== 200) {
      const message = this.#transport.name === 'agent' && (status === 401 || status === 403)
        ? `AI Guard rejected the Agent's credentials, status ${status}. Check the Agent's API and application keys.`
        : `AI Guard service call failed, status ${status}`
      throw new AIGuardClientError(message, {
        errors: /** @type {{ errors?: Array<unknown> }|undefined} */ (body)?.errors,
        telemetryType: TAGS.ERROR_TYPE_STATUS,
      })
    }

    const evaluation = parseEvaluationResponse(body)
    if (!evaluation) {
      throw new AIGuardClientError('AI Guard service returned an unexpected response', {
        telemetryType: TAGS.ERROR_TYPE_RESPONSE,
      })
    }

    return evaluation
  }
}

module.exports = AIGuardClient
