'use strict'

const os = require('os')
const { inspect } = require('util')
const tracerVersion = require('../../../package.json').version
const { info, infoStderr, warn } = require('./log/writer')
const startupConfig = require('./opentelemetry/startup-config')

const errors = {}
let config
let otelConfig
let pluginManager
let writeSummary = warn
/** @type {import('./sampling_rule')[]} */
let samplingRules = []
let configAlreadyRan = false
let integrationsAlreadyRan = false
let agentErrorAlreadyRan = false

/**
 * Logs DATADOG TRACER CONFIGURATION immediately at init time.
 * Excludes integrations_loaded since plugins haven't loaded yet.
 */
function startupLog () {
  if (configAlreadyRan || !config || !config.startupLogs) {
    return
  }

  configAlreadyRan = true

  const out = configInfo()

  writeSummary('DATADOG TRACER CONFIGURATION - ' + out)
}

/**
 * Logs loaded integrations. Called from writer.js on first agent payload,
 * by which time the app has loaded its dependencies.
 */
function logIntegrations () {
  if (integrationsAlreadyRan || !config || !config.startupLogs || !pluginManager) {
    return
  }

  integrationsAlreadyRan = true

  writeSummary('DATADOG TRACER INTEGRATIONS LOADED - ' + JSON.stringify(Object.keys(pluginManager._pluginsByName)))
}

/**
 * Logs agent error diagnostic.
 * @param {{ status: number, message: string }} agentError
 */
function logAgentError (agentError) {
  if (agentErrorAlreadyRan || !config || !config.startupLogs) {
    return
  }

  agentErrorAlreadyRan = true

  warn('DATADOG TRACER DIAGNOSTIC - Agent Error: ' + agentError.message)
  errors.agentError = {
    code: agentError.status,
    message: `Agent Error: ${agentError.message}`,
  }
}

function logGenericError (message) {
  if (!config?.startupLogs) {
    return
  }

  warn('DATADOG TRACER DIAGNOSTIC - Generic Error: ' + message)
}

/**
 * Returns config info without integrations (used by startupLog).
 * @returns {Record<string, unknown>}
 */
function configInfo () {
  const url = config.agent.DD_TRACE_AGENT_URL
  const profilingEnabled = config.profiling.DD_PROFILING_ENABLED

  const startupLog = {
    [inspect.custom] () {
      return String(this)
    },
    toString () {
      return JSON.stringify(this, (_key_, value) => {
        return typeof value === 'bigint' || typeof value === 'symbol' ? String(value) : value
      })
    },
    date: new Date().toISOString(),
    os_name: os.type(),
    os_version: os.release(),
    architecture: os.arch(),
    version: tracerVersion,
    lang: 'nodejs',
    lang_version: process.versions.node,
    env: config.resource.DD_ENV,
    enabled: config.enabled,
    service: config.resource.DD_SERVICE,
    agent_url: url,
    debug: !!config.debug,
    sample_rate: config.sampling.DD_TRACE_SAMPLE_RATE,
    sample_rate_limit: config.sampling.DD_TRACE_RATE_LIMIT,
    sampling_rules: samplingRules,
    tags: config.resource.DD_TAGS,
    log_injection_enabled: !!config.tracing.DD_LOGS_INJECTION,
    runtime_metrics_enabled: !!config.runtimeMetrics,
    profiling_enabled: profilingEnabled === 'true' || profilingEnabled === 'auto',
    appsec_enabled: config.appsec.DD_APPSEC_ENABLED,
    data_streams_enabled: !!config.dataStreams.DD_DATA_STREAMS_ENABLED,
    ...otelConfig,
  }
  if (config.resource.DD_TAGS?.version) startupLog.dd_version = config.resource.DD_TAGS.version
  return startupLog
}

/**
 * Returns full tracer info including integrations (used by flare module).
 * @returns {Record<string, unknown>}
 */
function tracerInfo () {
  const out = configInfo()
  out.integrations_loaded = Object.keys(pluginManager._pluginsByName)
  return out
}

/**
 * @param {ReturnType<import('./config')>} aConfig
 * @param {import('./opentelemetry/startup-config').Pipelines} [pipelines]
 */
function setStartupLogConfig (aConfig, pipelines) {
  config = aConfig
  switch (config.logging.DD_TRACE_STARTUP_LOGS_OUTPUT) {
    case 'stdout':
      writeSummary = info
      break
    case 'stderr-json':
      writeSummary = infoStderr
      break
    default:
      writeSummary = warn
  }
  otelConfig ??= startupConfig(config, samplingRules, pipelines)
}

/**
 * @param {import('./plugin_manager')} thePluginManager
 */
function setStartupLogPluginManager (thePluginManager) {
  pluginManager = thePluginManager
}

/**
 * @param {import('./sampling_rule')[]} theRules
 */
function setSamplingRules (theRules) {
  samplingRules = theRules
}

module.exports = {
  startupLog,
  logIntegrations,
  logAgentError,
  setStartupLogConfig,
  setStartupLogPluginManager,
  setSamplingRules,
  tracerInfo,
  errors,
  logGenericError,
}
