'use strict'

const request = require('../exporters/common/request')
const log = require('../log')
const getAgentlessTelemetryUrl = require('./agentless-url')

/**
 * @typedef {Record<string, unknown>} TelemetryPayloadObject
 */
/**
 * Telemetry "request_type" values sent by this library.
 *
 * @typedef {'app-started'
 *   | 'app-integrations-change'
 *   | 'app-heartbeat'
 *   | 'app-extended-heartbeat'
 *   | 'app-client-configuration-change'
 *   | 'app-product-change'
 *   | 'app-closing'
 *   | 'app-dependencies-loaded'
 *   | 'app-endpoints'
 *   | 'generate-metrics'
 *   | 'distributions'
 *   | 'sketches'
 *   | 'logs'
 *   | 'message-batch'} TelemetryRequestType
 */
/**
 * @typedef {{ request_type: string, payload: TelemetryPayloadObject }} MessageBatchItem
 */
/**
 * @typedef {MessageBatchItem[]} MessageBatchPayload
 */
/**
 * Telemetry payloads are usually single objects, but some request types (e.g. `message-batch`)
 * send arrays.
 *
 * @typedef {TelemetryPayloadObject | MessageBatchPayload} TelemetryPayload
 */
/**
 * @typedef {{language_name: string, tracer_version: string} & Record<string, unknown>} TelemetryApplication
 */
/**
 * @typedef {Exclude<TelemetryRequestType, 'message-batch'>} NonBatchTelemetryRequestType
 */
/**
 * @typedef {{
 *   payload: TelemetryPayloadObject,
 *   reqType: NonBatchTelemetryRequestType
 * } | {
 *   payload: MessageBatchPayload,
 *   reqType: 'message-batch'
 * }} SendDataRetryObject
 */
/**
 * @typedef {{
 *   hostname: string,
 *   os: string,
 *   architecture: string,
 *   os_version?: string,
 *   kernel_version?: string,
 *   kernel_release?: string,
 *   kernel_name?: string
 * } & Record<string, unknown>} TelemetryHost
 */
/**
 * @callback SendDataCallback
 * @param {Error | null | undefined} error
 * @param {SendDataRetryObject} retryObj
 * @returns {void}
 */

let agentTelemetry = true
let getTestOptimizationAgent
let testOptimizationRequest

/**
 * @param {import('../config/config-base')} config
 * @param {TelemetryApplication} application
 * @param {TelemetryRequestType} reqType
 * @param {string} [apiKey]
 * @returns {Record<string, string>}
 */
function getHeaders (config, application, reqType, apiKey) {
  const headers = {
    'DD-Client-Library-Language': application.language_name,
    'DD-Client-Library-Version': application.tracer_version,
    'content-type': 'application/json',
    'dd-telemetry-api-version': 'v2',
    'dd-telemetry-request-type': reqType,
    'dd-session-id': config.resource.DD_TAGS['runtime-id'],
  }
  if (config.DD_ROOT_JS_SESSION_ID) {
    headers['dd-root-session-id'] = config.DD_ROOT_JS_SESSION_ID
  }
  const debug = config.telemetry && config.telemetry.DD_TELEMETRY_DEBUG
  if (debug) {
    headers['dd-telemetry-debug-enabled'] = 'true'
  }
  if (apiKey) {
    headers['dd-api-key'] = apiKey
  }
  return headers
}

let seqId = 0

/**
 * @param {TelemetryPayload} payload
 * @returns {TelemetryPayload}
 */
function getPayload (payload) {
  // Some telemetry endpoints payloads accept collections of elements such as the 'logs' endpoint.
  // 'logs' request type payload is meant to send library logs to Datadog’s backend.
  if (Array.isArray(payload)) {
    return payload
  }
  const { logger, tags, serviceMapping, ...trimmedPayload } = payload
  return trimmedPayload
}

// TODO(BridgeAR): Simplify this code. A lot does not need to be recalculated on every call.
/**
 * @param {import('../config/config-base')} config
 * @param {TelemetryApplication} application
 * @param {TelemetryHost} host
 * @param {TelemetryRequestType} reqType
 * @param {TelemetryPayload} [payload]
 * @param {SendDataCallback} [cb]
 */
function sendData (config, application, host, reqType, payload = {}, cb = () => {}) {
  const {
    agent: { DD_AGENT_HOST: hostname, DD_TRACE_AGENT_PORT: port },
    isCiVisibility,
    testOptimization,
  } = config

  let url = config.agent.DD_TRACE_AGENT_URL

  const isCiVisibilityAgentlessMode = isCiVisibility && testOptimization.DD_CIVISIBILITY_AGENTLESS_ENABLED
  const isApmTracingAgentlessMode =
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER === 'agentless'
  const isAgentlessMode = isCiVisibilityAgentlessMode || isApmTracingAgentlessMode

  if (isCiVisibility) {
    if (getTestOptimizationAgent === undefined) {
      ({ getAgent: getTestOptimizationAgent } = require('../ci-visibility/exporters/agents'))
    }
    if (testOptimizationRequest === undefined) {
      ({ sendRequest: testOptimizationRequest } = require('../ci-visibility/exporters/telemetry-request'))
    }
  }

  if (isAgentlessMode) {
    try {
      url = isCiVisibilityAgentlessMode
        ? testOptimization.DD_CIVISIBILITY_AGENTLESS_URL ?? getAgentlessTelemetryUrl(config.agent.DD_SITE)
        : getAgentlessTelemetryUrl(config.agent.DD_SITE)
    } catch (err) {
      log.error('Telemetry endpoint url is invalid', err)
      // No point to do the request if the URL is invalid
      return cb(err, { payload, reqType })
    }
  }

  const options = {
    url,
    hostname,
    port,
    method: 'POST',
    path: isAgentlessMode ? '/api/v2/apmtelemetry' : '/telemetry/proxy/api/v2/apmtelemetry',
    headers: getHeaders(config, application, reqType, isAgentlessMode ? config.DD_API_KEY : undefined),
  }
  if (isCiVisibility) {
    options.agent = getTestOptimizationAgent(url)
    // Test Optimization runs inside test processes, where HTTP mocks can intercept its telemetry.
    options.bypassInterceptors = true
  }

  const data = JSON.stringify({
    api_version: 'v2',
    naming_schema_version: config.tracing.DD_TRACE_SPAN_ATTRIBUTE_SCHEMA ?? '',
    request_type: reqType,
    tracer_time: Math.floor(Date.now() / 1000),
    runtime_id: config.resource.DD_TAGS['runtime-id'],
    seq_id: ++seqId,
    payload: getPayload(payload),
    application,
    host,
  })

  const sendRequest = isCiVisibility ? testOptimizationRequest : request

  sendRequest(data, options, (error) => {
    if (!isAgentlessMode && error && config.DD_API_KEY && config.agent.DD_SITE) {
      if (agentTelemetry) {
        log.warn('Agent telemetry failed, started agentless telemetry')
        agentTelemetry = false
      }
      // figure out which data center to send to
      let backendUrl
      try {
        backendUrl = getAgentlessTelemetryUrl(config.agent.DD_SITE)
      } catch {
        log.error('Invalid Telemetry URL')
        return
      }
      const backendHeader = { ...options.headers, 'DD-API-KEY': config.DD_API_KEY }
      const backendOptions = {
        ...options,
        url: backendUrl,
        headers: backendHeader,
        path: '/api/v2/apmtelemetry',
      }
      if (isCiVisibility) backendOptions.agent = getTestOptimizationAgent(backendUrl)
      sendRequest(data, backendOptions, (error) => {
        if (error) {
          log.error('Error sending telemetry data', error)
        }
      })
    }

    if (!isAgentlessMode && !error && !agentTelemetry) {
      agentTelemetry = true
      log.info('Started agent telemetry')
    }

    // call the callback function so that we can track the error and payload
    cb(error, { payload, reqType })
  })
}

module.exports = { sendData }
