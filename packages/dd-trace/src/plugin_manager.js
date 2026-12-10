'use strict'

const { channel } = require('dc-polyfill')

const {
  getValueFromEnvSources,
  isSupportedConfiguration,
} = require('./config/helper')
const { isFalse, isTrue, normalizePluginEnvName } = require('./util')
const plugins = require('./plugins')
const log = require('./log')

// Test optimization plugins that should only be enabled when isCiVisibility is true
const TEST_OPTIMIZATION_PLUGINS = new Set([
  'jest',
  'vitest',
  'cucumber',
  'mocha',
  'playwright',
])

const loadChannel = channel('dd-trace:instrumentation:load')

const DD_TRACE_DISABLED_PLUGINS = getValueFromEnvSources('DD_TRACE_DISABLED_PLUGINS')

const disabledPlugins = new Set(
  DD_TRACE_DISABLED_PLUGINS && DD_TRACE_DISABLED_PLUGINS.split(',').map(plugin => plugin.trim())
)

// TODO actually ... should we be looking at environment variables this deep down in the code?

const pluginClasses = {}

// Subscribe before requiring instrumentations so that loadChannel events fired
// during instrumentation initialization (e.g. re-requires in bundler contexts)
// are captured and populate pluginClasses correctly.
loadChannel.subscribe(({ name }) => {
  try {
    maybeEnable(plugins[name])
  } catch (error) {
    log.error('Error activating plugin %s', name, error)
  }
})

// instrument everything that needs Plugin System V2 instrumentation
require('../../datadog-instrumentations')

function maybeEnable (Plugin) {
  if (!Plugin || typeof Plugin !== 'function') return
  const disabled = disabledPlugins.has(Plugin.id)
  if (!pluginClasses[Plugin.id] || disabled) {
    const enabled = getEnabled(Plugin)

    // TODO: remove the need to load the plugin class in order to disable the plugin
    if (isFalse(enabled) || disabled) {
      log.debug('Plugin "%s" was disabled via configuration option.', Plugin.id)

      pluginClasses[Plugin.id] = null
    } else {
      pluginClasses[Plugin.id] = Plugin
    }
  }
}

function getEnabled (Plugin) {
  const envName = normalizePluginEnvName(`DD_TRACE_${Plugin.id.toUpperCase()}_ENABLED`)
  if (!isSupportedConfiguration(envName)) return

  // skipDefault: only an explicitly configured value should drive enablement here. A registered
  // default of `false` (e.g. an opt-in plugin like `nats`) must not be read as an explicit
  // "disabled via configuration option" — that path both logs a misleading line and nulls the
  // plugin class, bypassing the opt-in handled by `loadPlugin`.
  return getValueFromEnvSources(envName, true)
}

// TODO this must always be a singleton.
module.exports = class PluginManager {
  constructor (tracer) {
    this._tracer = tracer
    this._pluginsByName = {}
    this._configsByName = {}

    this._loadedSubscriber = ({ name }) => {
      try {
        const Plugin = plugins[name]

        if (!Plugin || typeof Plugin !== 'function') return

        this.loadPlugin(Plugin.id)
      } catch (error) {
        log.error('Error activating plugin %s', name, error)
      }
    }

    loadChannel.subscribe(this._loadedSubscriber)
  }

  loadPlugin (name) {
    const Plugin = pluginClasses[name]

    if (!Plugin || !this._tracerConfig) return // TODO: don't wait for tracer to be initialized

    // Check if this is a Test Optimization plugin and Test Optimization is not enabled
    if (TEST_OPTIMIZATION_PLUGINS.has(name) && !this._tracerConfig.isCiVisibility) {
      log.debug('Plugin "%s" is not initialized because Test Optimization mode is not enabled.', name)
      return
    }

    if (!this._pluginsByName[name]) {
      this._pluginsByName[name] = new Plugin(this._tracer, this._tracerConfig)
    }
    const pluginConfig = this._configsByName[name] || {
      enabled: this._tracerConfig.plugins !== false &&
        (!Plugin.optIn || isTrue(getEnabled(Plugin))),
    }

    // extracts predetermined configuration from tracer and combines it with plugin-specific config
    const config = {
      ...this.#getSharedConfig(name),
      ...pluginConfig,
    }
    const plugin = this._pluginsByName[name]
    try {
      plugin.configure(config)
    } catch (error) {
      try {
        plugin.configure({ enabled: false })
      } catch (disableError) {
        log.error('Error disabling plugin %s after failed activation', name, disableError)
      }
      throw error
    }
  }

  // TODO: merge config instead of replacing
  configurePlugin (name, pluginConfig) {
    const enabled = this._isEnabled(pluginConfig)

    this._configsByName[name] = {
      ...pluginConfig,
      enabled,
    }

    this.loadPlugin(name)
  }

  /**
   * Like instrumenter.enable()
   * @param {import('./config/config-base')} config - Tracer configuration
   */
  configure (config) {
    this._tracerConfig = config
    this._tracer._nomenclature.configure(config)

    for (const name in pluginClasses) {
      this.loadPlugin(name)
    }

    // Initialization can publish load events that configure plugins immediately; use the current settings.
    const initializeLambda = require('./lambda')
    initializeLambda()
  }

  // This is basically just for testing. like intrumenter.disable()
  destroy () {
    for (const name in this._pluginsByName) {
      this._pluginsByName[name].configure({ enabled: false })
    }

    loadChannel.unsubscribe(this._loadedSubscriber)
  }

  _isEnabled (pluginConfig) {
    if (typeof pluginConfig === 'boolean') return pluginConfig
    if (!pluginConfig) return true

    return pluginConfig.enabled !== false
  }

  // TODO: figure out a better way to handle this
  #getSharedConfig (name) {
    const {
      lambda,
      DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP,
      agent,
      codeOriginForSpans,
      dbm,
      dataStreams,
      DD_DATA_STREAMS_HTTP_ENABLED,
      DD_TRACE_HTTP_CLIENT_ERROR_STATUSES,
      DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE,
      DD_TRACE_HTTP_SERVER_ERROR_STATUSES,
      clientIp,
      DD_TRACE_MEMCACHED_COMMAND_ENABLED,
      DD_TRACE_OTEL_SEMANTICS_ENABLED,
      DD_TRACE_GRAPHQL_COLLAPSE,
      DD_TRACE_GRAPHQL_DEPTH,
      DD_TRACE_GRAPHQL_VARIABLES,
      DD_TRACE_GRAPHQL_ERROR_EXTENSIONS,
      DD_TEST_SESSION_NAME,
      DD_AGENTLESS_LOG_SUBMISSION_ENABLED,
      testOptimization,
      isServiceUserProvided,
      tracing,
      DD_TRACE_RESOURCE_RENAMING_ENABLED,
      DD_APM_FLUSH_DEADLINE_MILLISECONDS,
      DD_API_KEY,
      DD_TRACE_AWS_ADD_SPAN_POINTERS,
    } = /** @type {import('./config/config-base')} */ (this._tracerConfig)
    const {
      DD_LOGS_INJECTION: logInjection,
      DD_SERVICE_MAPPING: serviceMapping,
      DD_TRACE_HEADER_TAGS: headerTags,
      DD_TRACE_MIDDLEWARE_TRACING_ENABLED: middlewareTracingEnabled,
      DD_TRACE_WEBSOCKET_MESSAGES_ENABLED: traceWebsocketMessagesEnabled,
      DD_TRACE_WEBSOCKET_MESSAGES_INHERIT_SAMPLING: traceWebsocketMessagesInheritSampling,
      DD_TRACE_WEBSOCKET_MESSAGES_SEPARATE_TRACES: traceWebsocketMessagesSeparateTraces,
    } = tracing

    const sharedConfig = {
      codeOriginForSpans: {
        enabled: codeOriginForSpans.DD_CODE_ORIGIN_FOR_SPANS_ENABLED,
      },
      dbmPropagationMode: dbm.DD_DBM_PROPAGATION_MODE,
      dsmEnabled: dataStreams.DD_DATA_STREAMS_ENABLED,
      DD_DATA_STREAMS_HTTP_ENABLED,
      DD_TRACE_MEMCACHED_COMMAND_ENABLED,
      DD_TRACE_OTEL_SEMANTICS_ENABLED,
      site: agent.DD_SITE,
      url: agent.DD_TRACE_AGENT_URL,
      headers: headerTags || [],
      DD_TRACE_HTTP_CLIENT_ERROR_STATUSES,
      DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE,
      DD_TRACE_HTTP_SERVER_ERROR_STATUSES,
      clientIpHeader: clientIp.DD_TRACE_CLIENT_IP_HEADER,
      DD_TEST_SESSION_NAME,
      DD_AGENTLESS_LOG_SUBMISSION_ENABLED,
      isTestDynamicInstrumentationEnabled: testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED,
      isServiceUserProvided,
      traceWebsocketMessagesEnabled,
      traceWebsocketMessagesInheritSampling,
      traceWebsocketMessagesSeparateTraces,
      tracing,
      resourceRenamingEnabled: DD_TRACE_RESOURCE_RENAMING_ENABLED,
    }

    if (logInjection !== undefined) {
      sharedConfig.logInjection = logInjection
    }

    if (DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP !== undefined) {
      sharedConfig.queryStringObfuscation = DD_TRACE_OBFUSCATION_QUERY_STRING_REGEXP
    }

    if (serviceMapping && serviceMapping[name]) {
      sharedConfig.service = serviceMapping[name]
    }

    if (clientIp.DD_TRACE_CLIENT_IP_ENABLED !== undefined) {
      sharedConfig.clientIpEnabled = clientIp.DD_TRACE_CLIENT_IP_ENABLED
    }

    if (middlewareTracingEnabled !== undefined) {
      sharedConfig.middleware = middlewareTracingEnabled
    }

    // The graphql `DD_TRACE_GRAPHQL_*` options are global on purpose: they feed
    // the plugin config as a base that a programmatic `tracer.use('graphql', …)`
    // overrides, and stay on the Config singleton so remote config and config
    // telemetry observe them. Forwarded only for graphql so other plugins do not
    // carry keys they ignore. The plugin-facing names drop the prefix.
    if (name === 'graphql') {
      sharedConfig.collapse = DD_TRACE_GRAPHQL_COLLAPSE
      sharedConfig.depth = DD_TRACE_GRAPHQL_DEPTH
      sharedConfig.variables = DD_TRACE_GRAPHQL_VARIABLES
      sharedConfig.errorExtensions = DD_TRACE_GRAPHQL_ERROR_EXTENSIONS
    } else if (name === 'aws-lambda') {
      Object.assign(sharedConfig, {
        addSpanPointers: DD_TRACE_AWS_ADD_SPAN_POINTERS,
        apiKey: DD_API_KEY,
        apiKeyKms: lambda?.DD_KMS_API_KEY,
        apiKeySecretArn: lambda?.DD_API_KEY_SECRET_ARN,
        apmFlushDeadlineMs: DD_APM_FLUSH_DEADLINE_MILLISECONDS,
        captureLambdaPayload: lambda?.DD_CAPTURE_LAMBDA_PAYLOAD,
        captureLambdaPayloadMaxDepth: lambda?.DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH,
        coldStartTraceSkipLib: lambda?.DD_COLD_START_TRACE_SKIP_LIB,
        coldStartTracing: lambda?.DD_COLD_START_TRACING,
        createInferredSpan: lambda?.DD_TRACE_MANAGED_SERVICES,
        dataStreamsEnabled: dataStreams.DD_DATA_STREAMS_ENABLED,
        decodeAuthorizerContext: lambda?.DD_DECODE_AUTHORIZER_CONTEXT,
        encodeAuthorizerContext: lambda?.DD_ENCODE_AUTHORIZER_CONTEXT,
        enhancedMetrics: lambda?.DD_ENHANCED_METRICS,
        fipsMode: lambda?.DD_LAMBDA_FIPS_MODE,
        logForwarding: lambda?.DD_FLUSH_TO_LOG,
        logInjection,
        mergeXrayTraces: lambda?.DD_MERGE_XRAY_TRACES,
        minColdStartTraceDurationMs: lambda?.DD_MIN_COLD_START_DURATION,
        serviceRepresentationEnabled: lambda?.DD_TRACE_AWS_SERVICE_REPRESENTATION_ENABLED,
      })
    }

    return sharedConfig
  }
}
