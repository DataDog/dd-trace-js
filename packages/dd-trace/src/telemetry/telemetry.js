'use strict'

const os = require('os')
const dc = require('dc-polyfill')

const tracerVersion = require('../../../../package.json').version
const { errors } = require('../startup-log')
const logger = require('../log')
const processTags = require('../process-tags')
const dependencies = require('./dependencies')
const endpoints = require('./endpoints')
const { sendData } = require('./send-data')
const { manager: metricsManager } = require('./metrics')
const telemetryLogger = require('./logs')
const sessionPropagation = require('./session-propagation')

/**
 * @typedef {Record<string, unknown>} TelemetryPayloadObject
 */
/**
 * @typedef {string | number | boolean | null | URL | Record<string, unknown> | unknown[] | Function} ConfigValue
 */
/**
 * @typedef {{ [K in keyof processTags]: typeof processTags.tagsObject[K] }} ProcessTags
 */
/**
 * @typedef {{
 *   name: string,
 *   enabled: boolean,
 *   auto_enabled: boolean,
 * } & Partial<ProcessTags>} Integration
 */
/**
 * @typedef {{ _enabled: boolean }} Plugin
 */
/**
 * @typedef {{ _pluginsByName: Record<string, Plugin> }} PluginManager
 */
/**
 * @typedef {{
 *   service_name: string | undefined,
 *   env: string | undefined,
 *   service_version: string | undefined,
 *   tracer_version: string,
 *   language_name: 'nodejs',
 *   language_version: string,
 *   runtime_name: 'nodejs' | 'bun',
 *   runtime_version: string,
 *   process_tags: typeof processTags.tagsObject
 * }} TelemetryApplication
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
 * }} TelemetryHost
 */

const telemetryStartChannel = dc.channel('datadog:telemetry:start')
const telemetryAppClosingChannel = dc.channel('datadog:telemetry:app-closing')

/** @type {import('../config/config-base') | undefined} */
let config

/** @type {PluginManager} */
let pluginManager

/** @type {TelemetryApplication} */
let application

/** @type {TelemetryHost} */
const host = createHostObject()

/** @type {Integration[]} */
let integrations

/**
 * Retry information that `telemetry.js` keeps in-memory to be merged into the next payload.
 *
 * @typedef {{ payload: TelemetryPayloadObject, reqType: string }} RetryData
 */
/** @type {{ payload: TelemetryPayloadObject, reqType: string } | null} */
let retryData = null

/** @type {TelemetryPayloadObject[]} */
let heartbeatFailedIntegrations = []

/** @type {TelemetryPayloadObject[]} */
let heartbeatFailedDependencies = []

const sentIntegrations = new Set()

function getRetryData () {
  if (retryData?.reqType === 'app-dependencies-loaded') {
    retryData.payload = dependencies.refreshPayload(retryData.payload)
  }
  return retryData
}

/**
 * @param {Error | null | undefined} error
 * @param {import('./send-data').SendDataRetryObject} retryObj
 */
function updateRetryData (error, retryObj) {
  if (!error) {
    retryData = null
    return
  }
  // A failed request that carried an outdated profiler state isn't retried, so it doesn't displace a
  // retry pending since.
  if (retryObj.reqType !== 'message-batch') {
    if (!isOutdatedProfilerChange(retryObj.reqType, retryObj.payload)) retryData = retryObj
    return
  }

  const [failed] = retryObj.payload
  if (!isOutdatedProfilerChange(failed.request_type, failed.payload)) {
    retryData = {
      payload: failed.payload,
      reqType: failed.request_type,
    }
  }

  // Since this payload failed twice it now gets save in to the extended heartbeat
  const failedPayload = retryObj.payload[1].payload
  const failedReqType = retryObj.payload[1].request_type

  // save away the dependencies and integration request for extended heartbeat.
  if (failedReqType === 'app-integrations-change') {
    heartbeatFailedIntegrations.push(failedPayload)
  } else if (failedReqType === 'app-dependencies-loaded') {
    heartbeatFailedDependencies.push(failedPayload)
  }
}

function getIntegrations () {
  const newIntegrations = /** @type {Integration[]} */ ([])
  for (const pluginName of Object.keys(pluginManager._pluginsByName)) {
    if (!sentIntegrations.has(pluginName)) {
      newIntegrations.push({
        name: pluginName,
        enabled: pluginManager._pluginsByName[pluginName]._enabled,
        auto_enabled: true,
        [processTags.TELEMETRY_FIELD_NAME]: processTags.tagsObject,
      })
      sentIntegrations.add(pluginName)
    }
  }
  return newIntegrations
}

/**
 * @param {import('../config/config-base')} config
 */
function getProducts (config) {
  return {
    appsec: {
      enabled: config.appsec.DD_APPSEC_ENABLED,
    },
    profiler: {
      version: tracerVersion,
      enabled: profilerEnabled ?? config.profiling.DD_PROFILING_ENABLED === 'true',
    },
    dynamic_instrumentation: {
      enabled: config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_ENABLED,
    },
  }
}

/**
 * @param {import('../config/config-base')} config
 */
function getInstallSignature (config) {
  const id = config.DD_INSTRUMENTATION_INSTALL_ID
  const time = config.DD_INSTRUMENTATION_INSTALL_TIME
  const type = config.DD_INSTRUMENTATION_INSTALL_TYPE
  if (id || time || type) {
    return {
      install_id: id,
      install_time: time,
      install_type: type,
    }
  }
}

/** @param {import('../config/config-base')} config */
function appStarted (config) {
  const products = getProducts(config)
  sentProfilerEnabled = products.profiler.enabled
  const app = {
    products,
    configuration: latestConfiguration,
  }
  const installSignature = getInstallSignature(config)
  if (installSignature) {
    app.install_signature = installSignature
  }
  if (errors.agentError) {
    app.error = errors.agentError
    errors.agentError = undefined
  }
  return app
}

function appClosing () {
  if (!config?.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) {
    return
  }
  // Give chance to listeners to update metrics before shutting down.
  telemetryAppClosingChannel.publish()
  dependencies.flush()
  const { reqType, payload } = createPayload('app-closing')
  sendData(config, application, host, reqType, payload)
  flush()
}

function flush (onDone) {
  const hasCallback = typeof onDone === 'function'
  if (!config?.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) {
    if (hasCallback) onDone()
    return
  }

  if (!hasCallback) {
    metricsManager.send(config, application, host)
    telemetryLogger.send(config, application, host)
    return
  }

  let pending = 1
  let completed = false
  const completeOne = () => {
    if (--pending === 0 && !completed) {
      completed = true
      onDone()
    }
  }

  pending++
  metricsManager.send(config, application, host, completeOne)
  pending++
  telemetryLogger.send(config, application, host, completeOne)
  completeOne()
}

/**
 * @param {import('../config/config-base')} config
 * @returns {TelemetryApplication}
 */
function createAppObject (config) {
  /** @type {TelemetryApplication} */
  const appObject = {
    service_name: config.resource.DD_SERVICE,
    env: config.resource.DD_ENV,
    service_version: config.resource.DD_VERSION,
    tracer_version: tracerVersion,
    language_name: 'nodejs',
    language_version: process.versions.node,
    runtime_name: 'nodejs',
    runtime_version: process.versions.node,
    process_tags: processTags.tagsObject,
  }
  if (process.versions.bun) {
    appObject.runtime_name = 'bun'
    appObject.runtime_version = process.versions.bun
  }
  return appObject
}

/**
 * @returns {TelemetryHost}
 */
function createHostObject () {
  const osName = os.type()
  const base = {
    hostname: os.hostname(),
    os: osName,
    architecture: os.arch(),
  }

  if (os.platform() === 'win32') {
    base.os_version = os.version() // Optional
  } else {
    base.kernel_version = os.version()
    base.kernel_release = os.release()
    base.kernel_name = osName
  }

  return base
}

function getTelemetryData () {
  return { config, application, host, heartbeatInterval: config?.telemetry.DD_TELEMETRY_HEARTBEAT_INTERVAL }
}

/**
 * @param {{ reqType: string, payload: TelemetryPayloadObject }[]} payload
 */
function createBatchPayload (payload) {
  return payload.map(item => {
    return {
      request_type: item.reqType,
      payload: item.payload,
    }
  })
}

/**
 * @param {import('./send-data').NonBatchTelemetryRequestType} currReqType
 * @param {TelemetryPayloadObject} [currPayload]
 * @returns {{
 *   reqType: 'message-batch',
 *   payload: import('./send-data').MessageBatchPayload
 * } | {
 *   reqType: import('./send-data').NonBatchTelemetryRequestType,
 *   payload: TelemetryPayloadObject
 * }}
 */
function createPayload (currReqType, currPayload = {}) {
  if (retryData && isOutdatedProfilerChange(retryData.reqType, retryData.payload)) retryData = null
  if (getRetryData()) {
    const payload = { reqType: currReqType, payload: currPayload }
    const batchPayload = createBatchPayload([payload, retryData])
    return { reqType: 'message-batch', payload: batchPayload }
  }

  return { reqType: currReqType, payload: currPayload }
}

/**
 * @param {import('../config/config-base')} config
 * @param {TelemetryApplication} application
 */
function heartbeat (config, application) {
  setInterval(() => {
    metricsManager.send(config, application, host)
    telemetryLogger.send(config, application, host)

    const { reqType, payload } = createPayload('app-heartbeat')
    sendData(config, application, host, reqType, payload, updateRetryData)
  }, config.telemetry.DD_TELEMETRY_HEARTBEAT_INTERVAL).unref?.()
}

/** @param {import('../config/config-base')} config */
function extendedHeartbeat (config) {
  setInterval(() => {
    const appPayload = appStarted(config)
    if (heartbeatFailedIntegrations.length > 0) {
      appPayload.integrations = heartbeatFailedIntegrations
      heartbeatFailedIntegrations = []
    }
    const extendedHeartbeatDependencies = dependencies.getExtendedHeartbeatDependencies(heartbeatFailedDependencies)
    heartbeatFailedDependencies = []
    if (extendedHeartbeatDependencies.length > 0) {
      appPayload.dependencies = extendedHeartbeatDependencies
    }
    sendData(config, application, host, 'app-extended-heartbeat', appPayload)
  }, config.telemetry.DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL).unref?.()
}

/**
 * @param {import('../config/config-base')} aConfig
 * @param {PluginManager} thePluginManager
 * @param {import('./logs').TelemetryLogOptions} [logOptions]
 */
function start (aConfig, thePluginManager, logOptions) {
  if (!aConfig.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) {
    if (aConfig.appsec.DD_APPSEC_SCA_ENABLED) {
      logger.warn('DD_APPSEC_SCA_ENABLED requires enabling telemetry to work.')
    }

    return
  }
  config = aConfig
  pluginManager = thePluginManager
  application = createAppObject(config)
  integrations = getIntegrations()

  dependencies.start(config, application, host, getRetryData, updateRetryData)
  telemetryLogger.start(config, logOptions)
  endpoints.start(config, application, host, getRetryData, updateRetryData)
  sessionPropagation.start(config)

  sendData(config, application, host, 'app-started', appStarted(config))

  if (integrations.length > 0) {
    sendData(config, application, host, 'app-integrations-change', { integrations }, updateRetryData)
  }

  heartbeat(config, application)

  extendedHeartbeat(config)

  globalThis[Symbol.for('dd-trace')].beforeExitHandlers.add(appClosing)
  telemetryStartChannel.publish(getTelemetryData())
}

function updateIntegrations () {
  if (!config?.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) {
    return
  }
  const integrations = getIntegrations()
  if (integrations.length === 0) {
    return
  }

  const { reqType, payload } = createPayload('app-integrations-change', { integrations })

  sendData(config, application, host, reqType, payload, updateRetryData)
}

let latestConfiguration = []

/**
 * @param {{ name: string, value: ConfigValue, origin: string, seq_id: number }[]} configuration
 * @param {import('../config/config-base')} config
 */
function updateConfig (configuration, config) {
  if (!config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) return

  logger.trace(configuration)

  const application = createAppObject(config)

  if (latestConfiguration.length) {
    const { reqType, payload } = createPayload('app-client-configuration-change', {
      configuration,
    })
    sendData(config, application, host, reqType, payload, updateRetryData)
  }
  latestConfiguration = configuration
}

// Whether the profiler runs, once it has reported a state. Until then, app-started assumes that
// only DD_PROFILING_ENABLED=true starts it: under auto, the SSI heuristics may never start it.
/** @type {boolean | undefined} */
let profilerEnabled

// The profiler state last sent in app-started or app-product-change; undefined before app-started.
/** @type {boolean | undefined} */
let sentProfilerEnabled

/**
 * Whether a request is an app-product-change whose profiler state is outdated: a different state
 * was sent after it, so retrying it would leave the intake with the outdated state.
 *
 * @param {string} reqType
 * @param {TelemetryPayloadObject} payload
 */
function isOutdatedProfilerChange (reqType, payload) {
  if (reqType !== 'app-product-change') return false
  const { products } = /** @type {{ products: { profiler: { enabled: boolean } } }} */ (payload)
  return products.profiler.enabled !== sentProfilerEnabled
}

/**
 * Reports whether the profiler runs, sending app-product-change when that differs from the last
 * state sent. Before app-started, the state is only recorded, as app-started includes it.
 *
 * @param {boolean} enabled
 */
function updateProfilerEnabled (enabled) {
  profilerEnabled = enabled
  if (
    !config?.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED ||
    sentProfilerEnabled === undefined ||
    sentProfilerEnabled === enabled
  ) return

  sentProfilerEnabled = enabled
  const { reqType, payload } = createPayload('app-product-change', {
    products: { profiler: { version: tracerVersion, enabled } },
  })
  sendData(config, application, host, reqType, payload, updateRetryData)
}

module.exports = {
  start,
  updateIntegrations,
  updateConfig,
  updateProfilerEnabled,
  appClosing,
  flush,
}
