'use strict'

const http = require('node:http')

const AgentWriter = require('../../../exporters/agent/writer')
const AgentlessWriter = require('../agentless/writer')
const CoverageWriter = require('../agentless/coverage-writer')
const CiVisibilityExporter = require('../ci-visibility-exporter')
const request = require('../request')
const commonRequest = require('../../../exporters/common/request')
const { FINAL_FLUSH_TIMEOUT } = require('../../final-flush')
const { incrementCountMetric, TELEMETRY_AGENT_DISCOVERY } = require('../../telemetry')
const { fetchAgentInfo } = require('../../../agent/info')
const { DEBUGGER_INPUT_V1 } = require('../../../debugger/constants')
const { isRetriableNetworkError } = require('../../../exporters/common/retry')
const log = require('../../../log')

// Product-specific discovery: newest advertised version, skip v3 (citestcycle), gzip if >= v4.
// Shared `evp_proxy` discovery is an explicit path allowlist and does not cover this contract.
// Test runners wait for library settings before starting tests, so settings only wait this long for the Agent.
const AGENT_INFO_SETTINGS_TIMEOUT_MS = 5000
// Discovery keeps going so an Agent sidecar that starts late still receives session, module and suite events.
// A final flush waits for it, which costs no extra time without an Agent: the fallback writer's final flush
// already retries until its own deadline, which is never earlier than this one.
const AGENT_INFO_TIMEOUT_MS = FINAL_FLUSH_TIMEOUT
// Code of the request layer's attempt timeout: an Agent that accepts connections but is not serving yet.
const REQUEST_TIMEOUT_CODE = 'ERR_DD_TEST_OPTIMIZATION_REQUEST_TIMEOUT'
const AGENT_EVP_PROXY_PATH_PREFIX = '/evp_proxy/v'
const AGENT_EVP_PROXY_PATH_REGEX = /\/evp_proxy\/v(\d+)\/?/

function getLatestEvpProxyVersion (err, agentInfo) {
  if (err || !Array.isArray(agentInfo?.endpoints)) {
    return 0
  }
  return agentInfo.endpoints.reduce((acc, endpoint) => {
    if (typeof endpoint === 'string' && endpoint.includes(AGENT_EVP_PROXY_PATH_PREFIX)) {
      const version = Number(endpoint.replace(AGENT_EVP_PROXY_PATH_REGEX, '$1'))
      if (Number.isNaN(version)) {
        return acc
      }
      return Math.max(version, acc)
    }
    return acc
  }, 0)
}

function getCanForwardDebuggerLogs (err, agentInfo) {
  return !err && Array.isArray(agentInfo?.endpoints) && agentInfo.endpoints.includes(DEBUGGER_INPUT_V1)
}

/**
 * Whether the Agent may still show up: it is not listening or not answering yet.
 *
 * @param {(Error & { code?: string }) | null} error
 */
function isAgentNotReady (error) {
  return isRetriableNetworkError(error) || error?.code === REQUEST_TIMEOUT_CODE
}

/**
 * Single-attempt transport for late discovery: an Agent that answers with an HTTP error is final, not late.
 *
 * @param {Parameters<typeof commonRequest>} args
 */
function lateAgentInfoTransport (...args) {
  const callback = args[2]
  args[2] = (error, ...rest) => {
    if (error?.status !== undefined) error.retryable = false
    callback(error, ...rest)
  }
  return commonRequest(...args)
}
Object.defineProperty(lateAgentInfoTransport, 'writable', { get: () => commonRequest.writable })

// Late discovery must not keep an otherwise finished process alive while a request to a stalled Agent is open.
// A final flush that waits for discovery keeps the process alive with its own timer.
class UnrefHttpAgent extends http.Agent {
  createConnection (...args) {
    const socket = super.createConnection(...args)
    socket.unref?.()
    return socket
  }
}
const lateAgentInfoAgent = new UnrefHttpAgent()

/**
 * Agent URL without credentials, path or query, which are not safe to log.
 *
 * @param {URL} url
 */
function getLoggableUrl (url) {
  return url.host ? `${url.protocol}//${url.host}` : url.protocol
}

/**
 * Reports how Agent discovery ended and warns when Test Optimization data or features are lost.
 *
 * @param {URL} url
 * @param {boolean} isEvpCompatible
 * @param {Error | undefined} agentInfoError
 * @param {boolean} isLate whether library settings had already given up on the Agent
 */
function reportAgentDiscovery (url, isEvpCompatible, agentInfoError, isLate) {
  let result
  if (isEvpCompatible) {
    result = isLate ? 'evp_late' : 'evp'
    if (isLate) log.debug('Datadog Agent at %s became reachable; test sessions will be reported', getLoggableUrl(url))
  } else if (agentInfoError) {
    result = 'legacy_unreachable'
    log.warn(
      'Datadog Agent at %s unreachable (%s): no test sessions, modules or suites, and no Test Optimization features',
      getLoggableUrl(url),
      agentInfoError.code ?? agentInfoError.status ?? agentInfoError.name
    )
  } else {
    result = 'legacy_no_evp'
    log.warn(
      'Datadog Agent at %s has no EVP proxy: no test sessions, modules or suites, and no Test Optimization features',
      getLoggableUrl(url)
    )
  }
  incrementCountMetric(TELEMETRY_AGENT_DISCOVERY, { result })
}

class AgentProxyCiVisibilityExporter extends CiVisibilityExporter {
  constructor (config, prioritySampler) {
    super(config)

    const {
      tags,
      lookup,
      protocolVersion,
      headers,
      testOptimization,
    } = config

    const initializationController = new AbortController()
    const startedAt = Date.now()
    const initializationOptions = {
      deadline: startedAt + AGENT_INFO_SETTINGS_TIMEOUT_MS,
      signal: initializationController.signal,
      // Test runners await agent discovery before starting. A detached retry can let Node exit
      // while that promise is still pending because promises alone do not keep the event loop alive.
      keepProcessAlive: true,
    }
    let resolveInitialized
    this._initializationRequest = {
      controller: initializationController,
      options: initializationOptions,
      initialized: new Promise(resolve => { resolveInitialized = resolve }),
    }

    let isLate = false
    const onAgentInfo = (err, agentInfo) => {
      this._initializationRequest = undefined
      const initializationAborted = initializationController.signal.aborted
      const agentInfoError = err || (initializationAborted ? initializationController.signal.reason : undefined)

      this._isInitialized = true
      let latestEvpProxyVersion = getLatestEvpProxyVersion(agentInfoError, agentInfo)
      const isEvpCompatible = latestEvpProxyVersion >= 2
      this._isGzipCompatible = latestEvpProxyVersion >= 4

      // v3 does not work well citestcycle, so we downgrade to v2
      if (latestEvpProxyVersion === 3) {
        latestEvpProxyVersion = 2
      }

      const evpProxyPrefix = `${AGENT_EVP_PROXY_PATH_PREFIX}${latestEvpProxyVersion}`
      if (isEvpCompatible) {
        this._isUsingEvpProxy = true
        this.evpProxyPrefix = evpProxyPrefix
        this._writer = new AgentlessWriter({
          url: this._url,
          tags,
          evpProxyPrefix,
          isGzipCompatible: this._isGzipCompatible,
        })
        this._coverageWriter = new CoverageWriter({
          url: this._url,
          evpProxyPrefix,
        })
        this._codeCoverageReportUrl = this._url
        // Screenshot media uploads go through the Agent's evp_proxy: the uploader prefixes the
        // path with evpProxyPrefix and sets X-Datadog-EVP-Subdomain: api (see uploadTestScreenshot).
        this._testScreenshotUploadUrl = this._url
        if (testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED) {
          const canFowardLogs = getCanForwardDebuggerLogs(agentInfoError, agentInfo)
          if (canFowardLogs) {
            const DynamicInstrumentationLogsWriter = require('../agentless/di-logs-writer')
            this._logsWriter = new DynamicInstrumentationLogsWriter({
              url: this._url,
              isAgentProxy: true,
            })
            this._canForwardLogs = true
          }
        }
      } else {
        this._writer = new AgentWriter({
          url: this._url,
          prioritySampler,
          lookup,
          protocolVersion,
          headers,
          isTestOptimization: true,
        })
        // coverages will never be used, so we discard them
        this._coverageBuffer = []
      }
      this.exportUncodedMetadataTags()
      this._resolveCanUseCiVisProtocol(isEvpCompatible)
      resolveInitialized()
      if (initializationAborted) {
        this.resetUncodedTraces()
        return
      }
      reportAgentDiscovery(this._url, isEvpCompatible, agentInfoError, isLate)
      this.exportUncodedTraces()
      this.exportUncodedCoverages()
    }

    fetchAgentInfo(this._url, (err, agentInfo) => {
      // Only an Agent that is not ready yet can still show up; any other answer is final.
      if (!isAgentNotReady(err) || initializationController.signal.aborted) return onAgentInfo(err, agentInfo)

      isLate = true
      log.warn(
        'Datadog Agent at %s not reachable (%s): Test Optimization features are disabled for this run',
        getLoggableUrl(this._url),
        err.code
      )
      this._resolveCanUseCiVisProtocol(false)
      // Keep looking for a late Agent sidecar without holding a finished test run open; a final flush waits for it.
      // ponytail: traces and coverages stay buffered unbounded for up to a minute; cap them if a shard's output
      // in that window gets large enough to matter.
      fetchAgentInfo(this._url, onAgentInfo, {
        deadline: startedAt + AGENT_INFO_TIMEOUT_MS,
        signal: initializationController.signal,
        transport: lateAgentInfoTransport,
        // ponytail: HTTPS Agent URLs keep the default agent, so a stalled HTTPS Agent can hold the process open.
        agent: this._url.protocol === 'https:' ? undefined : lateAgentInfoAgent,
      }, request)
    }, initializationOptions, request)
  }

  setUrl (url, coverageUrl) {
    this._setUrl(url, coverageUrl)
  }
}

module.exports = AgentProxyCiVisibilityExporter
