'use strict'

const assert = require('assert')
const { once } = require('node:events')
const http = require('http')
const util = require('util')
const { setTimeout: wait } = require('timers/promises')

const bodyParser = require('body-parser')
const express = require('express')
const msgpack = require('@msgpack/msgpack')
const semifies = require('semifies')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
const { decodeOtlpTraceRequest } = require('../../../../integration-tests/helpers/otlp')
const { storage } = require('../../../datadog-core')
const { httpAgent } = require('../../src/exporters/common/agents')
const { usesOtlpTraceExporter } = require('../../src/exporter')

// Modules that close over the previous `Config` / `TracerProxy` singletons.
// Evicted whenever `agent.load`'s gate decides the tracer must rebuild.
// `datadog-instrumentations/*` and `plugin_manager.js` stay cached so RITM
// hooks live for the whole process — see `agent.spec.js` for the regression
// that pins the single-evaluation invariant.
const RELOAD_EVICTION_IDS = [
  '../../../..', // root index.js → `module.exports = require('./packages/dd-trace')`
  '../..',
  '../../src',
  '../../src/bootstrap',
  '../../src/proxy',
  '../../src/config',
  '../../src/config/defaults',
  '../../src/serverless',
]

const traceHandlers = new Set()
const statsHandlers = new Set()
let llmobsSpanEventsRequests = []
let llmobsEvaluationMetricsRequests = []
let sockets = []
let agent = null
let listener = null
/** @type {import('../../src/index') | null} */
let tracer = null
/** @type {string[]} */
let plugins = []
const testedPlugins = []
let dsmStats = []
let currentIntegrationName = null
let loaded = false

// Non-prefix env vars `dd-trace` reads at module load or in instrumentation
// hot paths. Every non-`DD_*` / non-`OTEL_*` / non-`_DD_*` env read via
// `getEnvironmentVariable`, `getValueFromEnvSources`, or a destructured
// `getEnvironmentVariables(...)` in `src/` is registered here so the gate
// below rebuilds the tracer when a spec mocks the value between two
// `agent.load()` calls. The `eslint-non-prefix-env-names` rule extracts
// this Set at lint time and reports new reads that bypass it.
const TRACKED_NON_PREFIX_ENV_NAMES = new Set([
  // serverless / IS_SERVERLESS detection
  'AWS_LAMBDA_FUNCTION_NAME',
  'AWS_LAMBDA_INITIALIZATION_TYPE',
  'AzureFunctionsJobHost__extensions__http__routePrefix',
  'AzureWebJobsScriptRoot',
  'FUNCTION_NAME',
  'FUNCTION_TARGET',
  'FUNCTIONS_EXTENSION_VERSION',
  'FUNCTIONS_WORKER_RUNTIME',
  // azure container app detection (azure-functions plugin aas/aca prefix)
  'CONTAINER_APP_NAME',
  'GCP_PROJECT',
  'K_SERVICE',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_PROJECT_ID',
  'VERCEL_REGION',
  'WEBSITE_SKU',
  // lambda RITM target path (computed once at module load)
  'AWS_REGION',
  'LAMBDA_TASK_ROOT',
  // MicroVM clone-resume identity reseed hook registration
  'AWS_LAMBDA_MICROVM_IMAGE_ARN',
  // serverless service-name fallbacks (Config singleton)
  'WEBSITE_SITE_NAME',
  // azure metadata payload (cached at first build)
  'COMPUTERNAME',
  'FUNCTIONS_WORKER_RUNTIME_VERSION',
  'WEBSITE_INSTANCE_ID',
  'WEBSITE_OWNER_NAME',
  'WEBSITE_OS',
  'WEBSITE_RESOURCE_GROUP',
  // LLM judge provider defaults
  'AWS_DEFAULT_REGION',
  'AWS_REGION',
  'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_REGION',
  // CI-visibility runner detection (test plugins, ci-visibility exporters)
  'CUCUMBER_WORKER_ID',
  'JEST_JASMINE',
  'JEST_WORKER_ID',
  'MOCHA_WORKER_ID',
  'TINYPOOL_WORKER_ID',
  'npm_config_user_agent',
  'npm_lifecycle_script',
  // GitHub Actions CI plugin metadata
  'GITHUB_EVENT_PATH',
  'RUNNER_TEMP',
  // misc CI provider / build tooling reads
  'HOME',
  'LAGE_PACKAGE_NAME',
  'NX_TASK_TARGET_PROJECT',
  'NYC_CONFIG',
  // instrumentation reads at module load / hot path
  'DATABASE_URL',
  'NODE_ENV',
  'NODE_OPTIONS',
  'UV_THREADPOOL_SIZE',
])

/**
 * @param {string} key
 */
function isTrackedEnvKey (key) {
  return key.startsWith('DD_') ||
    key.startsWith('OTEL_') ||
    key.startsWith('_DD_') ||
    TRACKED_NON_PREFIX_ENV_NAMES.has(key)
}

/**
 * @returns {Record<string, string | undefined>}
 */
function captureEnvSnapshot () {
  const snapshot = Object.create(null)
  for (const [key, value] of Object.entries(process.env)) {
    if (isTrackedEnvKey(key)) {
      snapshot[key] = value
    }
  }
  return snapshot
}

/**
 * @param {Record<string, string | undefined>} snapshot
 */
function envChangedSince (snapshot) {
  const seen = new Set()
  for (const [key, value] of Object.entries(process.env)) {
    if (isTrackedEnvKey(key)) {
      if (snapshot[key] !== value) return true
      seen.add(key)
    }
  }
  for (const key of Object.keys(snapshot)) {
    if (!seen.has(key)) return true
  }
  return false
}

/**
 * @param {import('node:net').Socket} socket
 */
function waitForExporterTransition (socket) {
  return new Promise(resolve => {
    function done () {
      socket.removeListener('close', done)
      socket.removeListener('free', done)
      resolve()
    }

    socket.once('close', done)
    socket.once('free', done)
  })
}

/**
 * @param {import('node:net').Socket} socket
 */
function waitForSocketClose (socket) {
  return new Promise(resolve => socket.once('close', resolve))
}

/**
 * @param {string} origin
 */
async function waitForExporterIdle (origin) {
  while (httpAgent.sockets[origin]) {
    await waitForExporterTransition(httpAgent.sockets[origin][0])
  }
}

// Captured at agent.js evaluation, before any `before` hook runs.
let envSnapshot = captureEnvSnapshot()
// Stored as a JSON snapshot rather than a reference: a spec that keeps the
// same `tracerConfig` object alive and mutates it between two `agent.load`
// calls would otherwise hand the gate `same === same` and skip the rebuild
// even though the values changed.
let lastTracerConfigJson = '{}'

/** @type {Map<string, Record<string, unknown> | undefined>} */
const loadedPlugins = new Map()

function isMatchingTrace (spans, spanResourceMatch) {
  if (!spanResourceMatch) {
    return true
  }
  return !!spans.find(span => spanResourceMatch.test(span.resource))
}

/**
 * Pick the span an `assertFirstTraceSpan` assertion runs against. With a
 * `spanResourceMatch` the first span whose resource matches wins, so callers can
 * target a nested child (e.g. a per-command write under a `bulkWrite` parent)
 * without it having to be `traces[0][0]`. Without a matcher the first span of the
 * first trace is used.
 *
 * @param {SerializedSpan[][]} traces
 * @param {RegExp} [spanResourceMatch]
 * @returns {SerializedSpan}
 */
function findFirstTraceSpan (traces, spanResourceMatch) {
  if (spanResourceMatch) {
    for (const trace of traces) {
      for (const span of trace) {
        if (spanResourceMatch.test(span.resource)) {
          return span
        }
      }
    }
  }
  return traces[0][0]
}

function ciVisRequestHandler (request, response) {
  response.status(200).send('OK')
  for (const { handler, spanResourceMatch } of traceHandlers) {
    const { events } = request.body
    const spans = events.map(event => event.content)
    if (isMatchingTrace(spans, spanResourceMatch)) {
      handler(request.body, request)
    }
  }
}

/**
 * Checks if a DSM stats object exists with a given hash and edge tags.
 *
 * @param {import('../../src/index')} agent
 * @param {string} expectedHash
 * @param {string[]} expectedEdgeTags
 */
function dsmStatsExist (agent, expectedHash, expectedEdgeTags) {
  const dsmStats = agent.getDsmStats()
  const foundHashes = new Set()
  if (dsmStats.length !== 0) {
    for (const statsTimeBucket of dsmStats) {
      for (const statsBucket of statsTimeBucket.Stats) {
        for (const stats of statsBucket.Stats) {
          const currentHash = stats.Hash.toString()
          foundHashes.add(currentHash)
          if (currentHash === expectedHash) {
            if (expectedEdgeTags) {
              const expected = expectedEdgeTags.slice().sort()
              const actual = stats.EdgeTags.slice().sort()
              assert.deepStrictEqual(actual, expected, 'EdgeTags mismatch')
            }
            return true
          }
        }
      }
    }
  }
  throw new Error(`Hash not found. Expected: ${expectedHash}, Found hashes: ${util.inspect(foundHashes)}`)
}

/**
 * Checks if a DSM stats object exists with a given parent hash.
 *
 * @param {import('../../src/index')} agent
 * @param {string} expectedParentHash
 */
function dsmStatsExistWithParentHash (agent, expectedParentHash) {
  const dsmStats = agent.getDsmStats()
  let hashFound = false
  if (dsmStats.length !== 0) {
    for (const statsTimeBucket of dsmStats) {
      for (const statsBucket of statsTimeBucket.Stats) {
        for (const stats of statsBucket.Stats) {
          if (stats.ParentHash.toString() === expectedParentHash) {
            hashFound = true
            return hashFound
          }
        }
      }
    }
  }
  return hashFound
}

/**
 * Unformats span events.
 *
 * @param {SerializedSpan} span
 * @returns {SerializedSpanEvent[]}
 */
function unformatSpanEvents (span) {
  if (span.meta?.events) {
    // Parse the JSON string back into an object
    const events = JSON.parse(span.meta.events)

    // Create the _events array
    return events.map(event => {
      return {
        name: event.name,
        startTime: event.time_unix_nano / 1e6, // Convert from nanoseconds back to milliseconds
        attributes: event.attributes ? event.attributes : undefined,
      }
    })
  }

  return [] // Return an empty array if no events are found
}

/**
 * @typedef {object} OtlpAttribute
 * @property {string} key
 * @property {{ stringValue?: string, intValue?: number|string, doubleValue?: number, boolValue?: boolean }} value
 * @typedef {object} OtlpSpan
 * @property {string} traceId
 * @property {string} spanId
 * @property {string} [parentSpanId]
 * @property {string} name
 * @property {number} kind
 * @property {number|string} startTimeUnixNano
 * @property {number|string} endTimeUnixNano
 * @property {OtlpAttribute[]} attributes
 * @property {{ code: number }} status
 * @typedef {object} OtlpTraceRequest
 * @property {{ resource: { attributes: OtlpAttribute[] }, scopeSpans: { spans: OtlpSpan[] }[] }[]} resourceSpans
 */

/** @param {OtlpTraceRequest} payload */
function decodeOtlpTraces (payload) {
  const traces = new Map()
  const kinds = ['', 'internal', 'server', 'client', 'producer', 'consumer']

  for (const { resource, scopeSpans } of payload.resourceSpans) {
    for (const { spans } of scopeSpans) {
      for (const span of spans) {
        const meta = {}
        const metrics = {}
        for (const { key, value } of [...resource.attributes, ...span.attributes]) {
          if (value.stringValue !== undefined) {
            meta[key] = value.stringValue
          } else if (value.boolValue !== undefined) {
            meta[key] = String(value.boolValue)
          } else if (value.intValue !== undefined || value.doubleValue !== undefined) {
            metrics[key] = Number(value.intValue ?? value.doubleValue)
          }
        }
        if (kinds[span.kind]) meta['span.kind'] = kinds[span.kind]
        const decoded = {
          trace_id: BigInt(`0x${span.traceId.slice(-16)}`),
          span_id: BigInt(`0x${span.spanId}`),
          parent_id: span.parentSpanId ? BigInt(`0x${span.parentSpanId}`) : 0n,
          name: meta['operation.name'] ?? span.name,
          resource: span.name,
          service: meta['service.name'],
          type: meta['span.type'],
          error: span.status.code === 2 ? 1 : 0,
          meta,
          metrics,
          start: Number(span.startTimeUnixNano),
          duration: Number(span.endTimeUnixNano) - Number(span.startTimeUnixNano),
        }
        let trace = traces.get(span.traceId)
        if (!trace) {
          trace = []
          traces.set(span.traceId, trace)
        }
        trace.push(decoded)
      }
    }
  }

  return [...traces.values()]
}

/**
 * @param {express.Request} req
 * @param {express.Response} res
 */
function handleTraceRequest (req, res) {
  const protobuf = req.is('application/x-protobuf')
  const otlp = protobuf || req.is('application/json')
  const trace = otlp
    ? decodeOtlpTraces(protobuf ? decodeOtlpTraceRequest(req.body) : JSON.parse(req.body))
    : req.body
  res.status(200).send(otlp ? {} : { rate_by_service: { 'service:,env:': 1 } })
  for (const { handler, spanResourceMatch } of traceHandlers) {
    const spans = trace.flatMap(span => span)
    if (isMatchingTrace(spans, spanResourceMatch)) {
      handler(trace)
    }
  }
}

function getDsmStats () {
  return dsmStats
}

function getCurrentIntegrationName () {
  // gets the current integration name from the stack trace, used to determine if these tests are
  // integration tests or not
  const stack = new Error().stack
  // The regex looks for /packages/datadog-plugin-NAME/test/ in the stack trace
  const pluginTestRegex = /packages\/datadog-plugin-([^/]+)\/test/
  const match = stack?.match(pluginTestRegex)

  return match ? match[1] : null
}

/**
 * @param {SerializedSpan[][]} traces
 */
function assertIntegrationName (traces) {
  // we want to assert that all spans generated by an instrumentation have the right `_dd.integration` tag set
  if (currentIntegrationName) {
    // TODO(BridgeAR): Should we just fail, if we do not receive an array of traces?
    if (Array.isArray(traces)) {
      traces.forEach(trace => {
        if (Array.isArray(trace)) {
          trace.forEach(span => {
            // ignore everything that has no component (i.e. manual span)
            // ignore everything that has already the component == _dd.integration
            if (span?.meta?.component && span.meta.component !== span.meta['_dd.integration']) {
              assert.strictEqual(span.meta['_dd.integration'],
                currentIntegrationName,
                  `Expected span to have "_dd.integration" tag "${currentIntegrationName}"
                  but found "${span.meta['_dd.integration']}" for span ID ${span.span_id}`
              )
            }
          })
        }
      })
    }
  }
}

const DEFAULT_AVAILABLE_ENDPOINTS = ['/evp_proxy/v2']
let availableEndpoints = DEFAULT_AVAILABLE_ENDPOINTS

/**
 * The options for the runCallbackAgainstTraces function.
 *
 * If a number is provided, it will be used as the timeoutMs.
 *
 * Defaults:
 * - timeoutMs: 1000
 * - rejectFirst: false
 * - spanResourceMatch: undefined
 *
 * @typedef {object} RunCallbackAgainstTracesOptions
 * @property {number} [timeoutMs=1000] - The timeout in ms.
 * @property {boolean} [rejectFirst=false] - If true, reject the first time the callback throws.
 * @property {RegExp} [spanResourceMatch] - A regex to match against the span resource.
 * @property {() => void | PromiseLike<unknown>} [operation] - Runs after subscription.
 *   The assertion waits for the operation and the matching payload. The timeout starts after the operation succeeds.
 * @typedef {object} SerializedSpan
 * @property {bigint} trace_id
 * @property {bigint} span_id
 * @property {bigint} parent_id
 * @property {string} name
 * @property {string} resource
 * @property {string} service
 * @property {string} type
 * @property {number} error
 * @property {Record<string, string>} meta
 * @property {Record<string, number>} metrics
 * @property {number} start
 * @property {number} duration
 * @typedef {object} SerializedSpanEvent
 * @property {string} name
 * @property {number} startTime
 * @property {Record<string, unknown> | undefined} attributes
 * For a given payload, an array of traces, each trace is an array of spans.
 * @typedef {(traces: SerializedSpan[][]) => void} TracesCallback
 * @typedef {(agentlessPayload: {events: Event[]}, request: Request) => void} AgentlessCallback
 * @typedef {TracesCallback | AgentlessCallback} RunCallbackAgainstTracesCallback
 */
/**
 * @template T
 * @typedef {Promise<T> & { cancel: () => void }} CancelablePromise
 */
/**
 * Register a callback with expectations to be run on every tracing or stats payload sent to the agent depending
 * on the handlers inputted. If the callback does not throw, the returned promise resolves. If it does,
 * then the agent will wait for additional payloads up until the timeout
 * (default 1000 ms) and if any of them succeed, the promise will resolve.
 * Otherwise, it will reject.
 *
 * @param {RunCallbackAgainstTracesCallback} callback - A function that tests a payload as it's received.
 * @param {RunCallbackAgainstTracesOptions} options = {} - An options object
 * @param {Set} handlers - Set of handlers to add the callback to.
 * @returns {Promise<void>} A promise resolving if expectations are met
 */
function runCallbackAgainstTraces (callback, options = {}, handlers) {
  /** @type {Error[]} */
  const errors = []
  let resolve
  let reject
  const promise = /** @type {CancelablePromise<unknown>} */ (new Promise((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  }))

  const { operation } = options
  const timeoutMs = options.timeoutMs || 1000
  let rejectionTimeout
  let traceSettled = false
  function onTimeout () {
    // The promise settles here, so drop the handler from the set. Otherwise reset()'s leak guard
    // would flag this already-rejected expectation as still armed at teardown.
    handlers.delete(handlerPayload)
    if (errors.length === 0) {
      reject(new Error(`No matching trace received within ${timeoutMs}ms.`))
      return
    }
    let error = errors[0]
    if (errors.length > 1) {
      error = new AggregateError(errors, 'Asserting traces failed. No result matched the expected one.')
      // Mark errors enumerable for older Node.js versions to be visible.
      Object.defineProperty(error, 'errors', {
        enumerable: true,
      })
    }
    // Hack for the information to be fully visible.
    error.message = util.inspect(error, { depth: null })
    reject(error)
  }

  const handlerPayload = {
    handler,
    spanResourceMatch: options.spanResourceMatch,
    cancel () {
      handlers.delete(handlerPayload)
      clearTimeout(rejectionTimeout)
    },
  }

  /**
   * @type {TracesCallback | AgentlessCallback}
   */
  function handler (...args) {
    if (traceSettled) return

    // we assert integration name being tagged on all spans (when running integration tests)
    assertIntegrationName(args[0])

    try {
      // @ts-expect-error The number of arguments can either be one or two. TS expects it to be stricter typed.
      const result = callback(...args)
      finishTrace()
      resolve(result)
    } catch (error) {
      if (/** @type {RunCallbackAgainstTracesOptions} */ (options).rejectFirst) {
        finishTrace()
        reject(error)
      } else {
        errors.push(error)
      }
    }
  }

  function finishTrace () {
    traceSettled = true
    clearTimeout(rejectionTimeout)
    if (operation === undefined) handlers.delete(handlerPayload)
  }

  handlers.add(handlerPayload)

  if (operation === undefined) {
    rejectionTimeout = setTimeout(onTimeout, timeoutMs)
    promise.cancel = handlerPayload.cancel
    return promise
  }

  const traceResult = Promise.allSettled([promise])
  const disarm = handlerPayload.cancel
  const result = /** @type {CancelablePromise<unknown>} */ (Promise.resolve().then(operation).then(async () => {
    if (!traceSettled && handlers.has(handlerPayload)) {
      rejectionTimeout = setTimeout(onTimeout, timeoutMs)
    }
    const [trace] = await traceResult
    if (trace.status === 'rejected') throw trace.reason
    return trace.value
  }).finally(disarm))
  handlerPayload.cancel = () => {
    disarm()
    Promise.allSettled([result])
  }
  result.cancel = handlerPayload.cancel
  return result
}

/**
 * The options for the runCallbackAgainstNoTraces function.
 *
 * @typedef {object} RunCallbackAgainstNoTracesOptions
 * @property {number} [timeoutMs=1000] - How long to wait for a forbidden payload before resolving.
 * @property {RegExp} [spanResourceMatch] - A regex to match against the span resource.
 */
/**
 * Register a callback that runs against every payload but expects none to match. The callback
 * inspects each payload and throws when a forbidden trace arrives; the returned promise then
 * rejects with that error. If no payload makes the callback throw within the timeout
 * (default 1000 ms), the promise resolves — the absence of a matching trace is the success case.
 *
 * The mirror of {@link runCallbackAgainstTraces}: there a throw defers and a clean payload
 * resolves; here a clean payload keeps waiting and a throw rejects.
 *
 * @param {RunCallbackAgainstTracesCallback} callback - Inspects a payload; throws on a forbidden trace.
 * @param {RunCallbackAgainstNoTracesOptions} [options] - An options object.
 * @param {Set} handlers - Set of handlers to add the callback to.
 * @returns {Promise<void>} A promise resolving when no forbidden trace arrives before the timeout.
 */
function runCallbackAgainstNoTraces (callback, options = {}, handlers) {
  let resolve
  let reject
  const promise = /** @type {CancelablePromise<void>} */ (new Promise((_resolve, _reject) => {
    resolve = _resolve
    reject = _reject
  }))

  const resolveTimeout = setTimeout(() => {
    handlers.delete(handlerPayload)
    resolve()
  }, options.timeoutMs || 1000)

  const handlerPayload = {
    handler,
    spanResourceMatch: options.spanResourceMatch,
    cancel () {
      handlers.delete(handlerPayload)
      clearTimeout(resolveTimeout)
    },
  }

  /**
   * @type {TracesCallback | AgentlessCallback}
   */
  function handler (...args) {
    // we assert integration name being tagged on all spans (when running integration tests)
    assertIntegrationName(args[0])

    try {
      // @ts-expect-error The number of arguments can either be one or two. TS expects it to be stricter typed.
      callback(...args)
    } catch (error) {
      handlers.delete(handlerPayload)
      clearTimeout(resolveTimeout)
      reject(error)
    }
  }

  handlers.add(handlerPayload)

  promise.cancel = handlerPayload.cancel

  return promise
}

/**
 * Cancel every still-pending timer-bearing expectation in a handler set and clear the set.
 * Returns how many carried a timer, so the caller can treat a non-zero count as a leak. Bare
 * `subscribe` handlers have no timer and no promise, so they are cleared but never counted.
 *
 * @param {Set<{ cancel?: () => void }>} handlers
 */
function disarmHandlers (handlers) {
  let armed = 0
  for (const handlerPayload of handlers) {
    if (handlerPayload.cancel !== undefined) {
      handlerPayload.cancel()
      armed++
    }
  }
  handlers.clear()
  return armed
}

module.exports = {
  /**
   * Load the plugin on the tracer with an optional config and start a
   * mock agent. The returned promise resolves with the live
   * `TracerProxy`; specs should bind `tracer` from this return value
   * rather than capturing `require('../../dd-trace')` themselves, since
   * the gate-fired rebuild path evicts `dd-trace` from `require.cache`
   * and rebinds `global._ddtrace`.
   *
   * @overload
   * @param {string | string[]} pluginNames
   * @param {Record<string, unknown>} [config]
   * @param {Record<string, unknown>} [tracerConfig]
   * @returns {Promise<import('../../..').default>}
   */
  /**
   * @overload
   * @param {string[]} pluginNames
   * @param {Record<string, unknown>[]} config
   * @param {Record<string, unknown>} [tracerConfig]
   * @returns {Promise<import('../../..').default>}
   */
  async load (pluginNames, config, tracerConfig = {}) {
    if (!Array.isArray(pluginNames)) {
      pluginNames = [pluginNames]
    }

    if (!Array.isArray(config)) {
      config = [config]
    }

    currentIntegrationName = getCurrentIntegrationName()

    const getExistingConfig = require('../../src/config')
    const tracerConfigJson = JSON.stringify(tracerConfig)
    if (
      !loaded ||
      global._ddtrace === undefined ||
      usesOtlpTraceExporter(getExistingConfig()) ||
      envChangedSince(envSnapshot) ||
      lastTracerConfigJson !== tracerConfigJson
    ) {
      if (global._ddtrace !== undefined) {
        global._ddtrace._pluginManager.destroy()
      }
      // Filter `mainBeforeExit` by name rather than calling
      // `process.removeAllListeners`: nyc registers a coverage-flush
      // listener on the same events, and dropping it leaves coverage
      // unwritten and, after enough rebuilds, hangs the next test.
      const ddTraceSymbol = Symbol.for('dd-trace')
      globalThis[ddTraceSymbol]?.beforeExitHandlers?.clear()
      for (const event of ['exit', 'beforeExit']) {
        for (const listener of process.listeners(event)) {
          if (listener.name === 'mainBeforeExit') {
            process.removeListener(event, listener)
          }
        }
      }
      delete global._ddtrace

      for (const id of RELOAD_EVICTION_IDS) {
        delete require.cache[require.resolve(id)]
      }

      tracer = require('../..')
      envSnapshot = captureEnvSnapshot()
      lastTracerConfigJson = tracerConfigJson
      loaded = true
    } else {
      tracer = require('../..')
    }

    for (let i = 0; i < pluginNames.length; i++) {
      loadedPlugins.set(pluginNames[i], config[i])
    }

    agent = express()
    agent.use(bodyParser.raw({ limit: Infinity, type: 'application/msgpack' }))
    agent.use(bodyParser.text({ limit: Infinity, type: 'application/json' }))
    agent.use((req, res, next) => {
      if (req.is('application/msgpack')) {
        if (!req.body.length) return res.status(200).send()
        req.body = msgpack.decode(req.body, { useBigInt64: true })
      }
      next()
    })

    // This is a workaround to ensure that the agent is ready to receive
    // requests without being cleaned up properly.
    // TODO: Fix the root cause.
    const innerAgent = agent

    await wait(1)

    if (agent !== innerAgent) {
      throw new Error('Agent got replaced since last load')
    }

    agent.get('/info', (req, res) => {
      res.status(202).send({
        endpoints: availableEndpoints,
      })
    })

    // v0.5 is not implemented here: answer 404 so a writer probing it falls back
    // to v0.4, as it would against an Agent that does not advertise the endpoint.
    agent.all('/v0.5/traces', (req, res) => {
      res.status(404).end()
    })

    // Both methods the Agent accepts for trace intake: the legacy writer sends
    // PUT, and a writer built on libdatadog sends POST.
    agent.put('/v0.4/traces', handleTraceRequest)
    agent.post('/v0.4/traces', handleTraceRequest)
    agent.post('/v1/traces', bodyParser.raw({ limit: Infinity, type: 'application/x-protobuf' }), handleTraceRequest)
    agent.post('/api/v2/citestcycle', ciVisRequestHandler)
    agent.post('/evp_proxy/v2/api/v2/citestcycle', ciVisRequestHandler)

    agent.post('/evp_proxy/v2/api/v2/llmobs', (req, res) => {
      llmobsSpanEventsRequests.push(JSON.parse(req.body))
      res.status(200).send()
    })

    agent.post('/evp_proxy/v2/api/intake/llm-obs/v2/eval-metric', (req, res) => {
      llmobsEvaluationMetricsRequests.push(JSON.parse(req.body))
      res.status(200).send()
    })

    dsmStats = []
    agent.post('/v0.1/pipeline_stats', (req, res) => {
      dsmStats.push(req.body)
      for (const { handler } of statsHandlers) {
        handler(dsmStats)
      }
      res.status(200).send()
    })

    const server = this.server = http.createServer(agent)
    const emit = server.emit

    /** @type {(this: server, event: string, ...args: unknown[]) => boolean} */
    const originalEmit = emit
    server.emit = function (event, ...args) {
      return storage('legacy').run({ noop: true }, () => originalEmit.call(this, event, ...args))
    }

    server.on('connection', socket => sockets.push(socket))

    const promise = /** @type {Promise<import('../../..').default>} */ (new Promise((resolve, _reject) => {
      listener = server.listen(0, '127.0.0.1', () => {
        const port = this.port = listener.address().port

        const url = `http://127.0.0.1:${port}`
        const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
        process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${url}/v1/traces`
        try {
          tracer.init({
            service: 'test',
            env: 'tester',
            url,
            port,
            flushInterval: 0,
            plugins: false,
            ...tracerConfig,
          })
        } finally {
          if (endpoint === undefined) {
            delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
          } else {
            process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = endpoint
          }
        }

        const createConfig = require('../../src/config')
        createConfig().setRemoteConfig({ DD_TRACE_AGENT_URL: url })

        for (const [name, pluginConfig] of loadedPlugins) {
          tracer.use(name, pluginConfig)
        }

        resolve(tracer)
      })
    }))

    plugins = pluginNames

    server.on('close', () => {
      tracer = null
      dsmStats = []
      currentIntegrationName = null
    })

    return promise
  },

  /**
   * @param {string} pluginName
   * @param {Record<string, unknown>} [config]
   */
  reload (pluginName, config) {
    plugins = [pluginName]
    dsmStats = []

    tracer.use(pluginName, config)
  },

  /**
   * Register handler to be executed on each agent call, multiple times
   * @param {Function} handler
   */
  subscribe (handler) {
    traceHandlers.add({ handler })
  },

  /**
   * Remove a handler
   * @param {Function} handler
   */
  unsubscribe (handler) {
    for (const traceHandler of traceHandlers) {
      if (traceHandler.handler === handler) {
        traceHandlers.delete(traceHandler)
      }
    }
  },

  /**
   * Callback for running test assertions against a span.
   *
   * @callback testAssertionSpanCallback
   * @param {SerializedSpan} span - For a given payload, the first span of the first trace.
   */

  /**
   * This callback gets executed once for every payload received by the agent.
   * It calls the callback with a `traces` argument which is an array of traces.
   * Each of these traces is an array of spans.
   *
   * @param {RunCallbackAgainstTracesCallback} callback - runs once per agent payload
   * @param {RunCallbackAgainstTracesOptions} [options] - An options object
   */
  assertSomeTraces (callback, options) {
    return runCallbackAgainstTraces(callback, options, traceHandlers)
  },

  /**
   * Assert that no payload makes the callback throw before the timeout. Use for "should not be
   * traced" cases: the callback throws on a forbidden trace (rejecting the promise), and the
   * promise resolves once the timeout passes without one. Await or return the promise directly
   * instead of pairing a bare `assertSomeTraces` with a separate `setTimeout(done, …)`.
   *
   * @param {RunCallbackAgainstTracesCallback} callback - Inspects a payload; throws on a forbidden trace.
   * @param {RunCallbackAgainstNoTracesOptions} [options] - An options object.
   * @returns {Promise<void>} A promise resolving when no forbidden trace arrives before the timeout.
   */
  assertNoTraces (callback, options) {
    return runCallbackAgainstNoTraces(callback, options, traceHandlers)
  },

  /**
   * Same as assertSomeTraces() but only provides a single span. By default that
   * is the first span of the first trace (traces[0][0]); pass a
   * `spanResourceMatch` in the options to target the first span whose resource
   * matches it instead, which lets a nested child span (e.g. a per-command write
   * under a `bulkWrite` parent) be asserted without being traces[0][0].
   * This callback gets executed once for every payload received by the agent.
   *
   * @param {testAssertionSpanCallback|Record<string|symbol, unknown>} callbackOrExpected - runs once per agent payload
   * @param {RunCallbackAgainstTracesOptions} [options] - An options object
   */
  assertFirstTraceSpan (callbackOrExpected, options) {
    return runCallbackAgainstTraces(function (traces) {
      const span = findFirstTraceSpan(traces, options?.spanResourceMatch)
      if (typeof callbackOrExpected !== 'function') {
        try {
          assertObjectContains(span, callbackOrExpected)
        } catch (error) {
          // Enrich error with actual and expected traces for Node.js < 22.17.0
          if (semifies(process.version, '<22.17.0')) {
            error.actualTraces = util.inspect(traces, { depth: null })
            error.expectedTraces = util.inspect(callbackOrExpected, { depth: null })
          }
          throw error
        }
      } else {
        return callbackOrExpected(span)
      }
    }, options, traceHandlers)
  },

  /**
   * Register a callback with expectations to be run on every stats payload sent to the agent.
   *
   * @param {RunCallbackAgainstTracesCallback} callback - runs once per agent payload
   * @param {RunCallbackAgainstTracesOptions} [options] - An options object
   */
  expectPipelineStats (callback, options) {
    return runCallbackAgainstTraces(callback, options, statsHandlers)
  },

  /**
   * Get the LLM Observability span events requests.
   * @param {boolean} clear - Clear the requests after getting them.
   * @returns {Array<object>} The LLM Observability span events requests.
   */
  getLlmObsSpanEventsRequests (clear = false) {
    const requests = llmobsSpanEventsRequests
    if (clear) {
      llmobsSpanEventsRequests = []
    }

    return requests
  },

  /**
   * Get the LLM Observability evaluation metrics requests.
   * @param {boolean} clear - Clear the requests after getting them.
   * @returns {Array<object>} The LLM Observability evaluation metrics requests.
   */
  getLlmObsEvaluationMetricsRequests (clear = false) {
    const requests = llmobsEvaluationMetricsRequests
    if (clear) {
      llmobsEvaluationMetricsRequests = []
    }

    return requests
  },

  /**
   * Framework-only — called from `packages/dd-trace/test/setup/mocha.js`'s
   * global `afterEach` to drop every test's outstanding expectation
   * callbacks before the next test runs. Tests should never call this:
   * `agent.close` already covers per-suite teardown, and per-test
   * expectations are scoped to whichever assertion helper added them.
   *
   * This is the framework leak boundary: reset first disarms timers, then fails the test
   * that left an expectation armed.
   */
  reset () {
    const leaked = disarmHandlers(traceHandlers) + disarmHandlers(statsHandlers)
    llmobsSpanEventsRequests = []
    llmobsEvaluationMetricsRequests = []
    if (leaked !== 0) {
      throw new Error(
        `${leaked} trace expectation(s) were still armed at test teardown. Await or cancel ` +
        'every assertSomeTraces/assertNoTraces promise before the test ends.'
      )
    }
  },

  /**
   * Tear down the mock agent and reset every per-test expectation. Idempotent.
   * The next `agent.load` decides for itself whether to reuse the cached
   * tracer or rebuild it; tests do not pass options here.
   */
  async close () {
    if (listener === null) {
      return
    }

    const closingListener = listener
    const closingServer = this.server
    const origin = httpAgent.getName({ host: '127.0.0.1', port: this.port })
    listener = null
    agent = null
    disarmHandlers(traceHandlers)
    disarmHandlers(statsHandlers)
    llmobsSpanEventsRequests = []
    llmobsEvaluationMetricsRequests = []
    for (const plugin of plugins) {
      tracer.use(plugin, { enabled: false })
    }
    loadedPlugins.clear()
    // The propagation-hash singleton is not in `RELOAD_EVICTION_IDS`, so the
    // `Config` this tracer installed would stay live for every later spec file.
    require('../../src/propagation-hash').configure(null)
    // Force the next `agent.load` through the gate-fired rebuild path
    // so cross-file leaks (`code_origin` tags sticking across files,
    // `router`'s path-stack accumulating, …) cannot silently inherit
    // the previous file's `Config` when both load with default
    // `tracerConfig: {}`.
    loaded = false
    this.setAvailableEndpoints(DEFAULT_AVAILABLE_ENDPOINTS)
    currentIntegrationName = null

    tracer.llmobs.disable()

    const serverClosed = once(closingServer, 'close')

    closingListener.close()
    for (const socket of sockets) {
      socket.end()
    }
    sockets = []

    await waitForExporterIdle(origin)

    const exporterSockets = httpAgent.freeSockets[origin] ?? []
    const exporterSocketsClosed = exporterSockets.map(waitForSocketClose)

    await Promise.all([serverClosed, ...exporterSocketsClosed])
    this.server = null
    this.port = null
  },

  setAvailableEndpoints (newEndpoints) {
    availableEndpoints = newEndpoints
  },

  tracer,
  testedPlugins,
  getDsmStats,
  dsmStatsExist,
  dsmStatsExistWithParentHash,
  unformatSpanEvents,
}
