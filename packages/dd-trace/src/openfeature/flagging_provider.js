'use strict'

const { channel } = require('dc-polyfill')

const {
  DatadogNodeServerProvider,
  DependencyTelemetrySidecar,
} = require('../../../../vendor/dist/@datadog/openfeature-node-server')
const log = require('../log')
const { debugChannel } = require('../log/channels')
const { warn } = require('../log/writer')
const configurationSource = require('./configuration_source')
const { EXPOSURE_CHANNEL } = require('./constants/constants')
const DebugLoggingHook = require('./debug-logging-hook')
const EvalMetricsHook = require('./eval-metrics-hook')
const EvaluationTelemetryOptOutHook = require('./evaluation-telemetry-opt-out-hook')
const SpanEnrichmentHook = require('./span-enrichment-hook')
const DatadogTelemetryHook = require('./writers/datadog-telemetry-hook')

const RAW_EVALUATION_DATA_WARNING = 'Feature Flags: debug logging is enabled, so feature flag logs include raw ' +
  'evaluation data (targeting keys, evaluation context attributes, flag values, and default values) that may ' +
  'contain personal or sensitive information. Unset DD_TRACE_DEBUG when you no longer need it.'
const SOURCE_UNAVAILABLE_CONSEQUENCE = 'Provider initialization fails and flag evaluations return their default values.'

/**
 * OpenFeature provider that integrates with Datadog's feature flagging system.
 * Extends DatadogNodeServerProvider to add tracer integration and configuration management.
 */
class FlaggingProvider extends DatadogNodeServerProvider {
  // Track this wrapper's logging lifecycle without reading the upstream provider's private state.
  #waitingForConfiguration = false

  /** @type {SpanEnrichmentHook | undefined} */
  #spanEnrichmentHook

  /** @type {DatadogTelemetryHook | undefined} */
  #datadogTelemetryHook

  /** @type {{ start: Function, stop: Function } | undefined} */
  #configurationSource

  /** @type {Error | undefined} */
  #configurationSourceError

  /** @type {number} */
  #initializationTimeoutMs

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  #initializationHold

  /**
   * @param {import('../tracer')} tracer - Datadog tracer instance
   * @param {import('../config/config-base')} config - Tracer configuration object
   */
  constructor (tracer, config) {
    const evaluationCountsEnabled = config.featureFlags.DD_FLAGGING_EVALUATION_COUNTS_ENABLED !== false
    const enableOptOut =
      config.featureFlags.DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED === true
    const evalMetricsHook = config.DD_METRICS_OTEL_ENABLED === true
      ? new EvalMetricsHook(config)
      : undefined
    const dependencyTelemetrySidecar = new DependencyTelemetrySidecar(
      evaluationCountsEnabled || evalMetricsHook !== undefined
    )
    super({
      exposureChannel: channel(EXPOSURE_CHANNEL),
      dependencyTelemetrySidecar,
      initializationTimeoutMs: config.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS,
    })

    /** @param {import('@openfeature/server-sdk').Hook} hook */
    const telemetryHook = hook => enableOptOut ? new EvaluationTelemetryOptOutHook(hook) : hook

    if (evalMetricsHook === undefined) {
      log.debug('Feature Flags: evaluation metrics disabled; set %s=true to enable', 'DD_METRICS_OTEL_ENABLED')
    } else {
      // OTel evaluation counts are operational metrics, not evaluation telemetry.
      // They intentionally bypass the per-subject evaluation-telemetry opt-out.
      this.hooks.push(evalMetricsHook)
    }

    if (config.debug && debugChannel.hasSubscribers) {
      this.hooks.push(new DebugLoggingHook(() => this.getConfiguration()))
      log.warn(RAW_EVALUATION_DATA_WARNING)
    }

    if (config.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_SPAN_ENRICHMENT_ENABLED) {
      this.#spanEnrichmentHook = new SpanEnrichmentHook(tracer)
      // @ts-expect-error The upstream constructor always initializes its optional hooks property.
      this.hooks.push(telemetryHook(this.#spanEnrichmentHook))
      log.info('%s span enrichment enabled', this.constructor.name)
    } else {
      log.info('%s span enrichment disabled', this.constructor.name)
    }

    this.#initializationTimeoutMs = config.featureFlags.DD_EXPERIMENTAL_FLAGGING_PROVIDER_INITIALIZATION_TIMEOUT_MS
    log.debug('Feature Flags: %s created (configuration source %s, sdk env=%s, initialization timeout %dms)',
      this.constructor.name,
      config.featureFlags.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE,
      config.resource.DD_ENV ?? 'unset',
      this.#initializationTimeoutMs)

    if (evaluationCountsEnabled || evalMetricsHook !== undefined) {
      this.#datadogTelemetryHook = new DatadogTelemetryHook(config, dependencyTelemetrySidecar, evalMetricsHook)
      this.hooks.push(telemetryHook(this.#datadogTelemetryHook))
    }

    try {
      this.#configurationSource = configurationSource.create(config, this.setConfiguration.bind(this))
    } catch (error) {
      this.#configurationSourceError = error
      log.error('Unable to configure Feature Flagging configuration source', error)
      // log.error prints only with debug logging enabled, so write the diagnostic like the startup logs do.
      // Only an explicit startupLogs=false (option or DD_TRACE_STARTUP_LOGS) hides it: v5 defaults it to false.
      if (config.startupLogs || config.getOrigin('startupLogs') === 'default') {
        warn(`DATADOG TRACER DIAGNOSTIC - Feature Flags: ${error.message}. ${SOURCE_UNAVAILABLE_CONSEQUENCE}`)
      }
    }
    this.#configurationSource?.start()
  }

  /**
   * @param {import('@openfeature/core').EvaluationContext} [context]
   * @returns {Promise<void>}
   */
  initialize (context) {
    const hasConfiguration = this.getConfiguration() !== undefined

    this.#waitingForConfiguration = !hasConfiguration
    const promise = super.initialize(context)

    if (hasConfiguration) {
      this.#logInitialConfiguration()
    } else if (this.#configurationSourceError) {
      // No configuration can arrive, so fail now instead of waiting for the timeout.
      this.setError(this.#configurationSourceError)
    } else {
      // The upstream initialization timer and every configuration source poll timer are unref'd. Without a ref'd
      // handle, an otherwise idle process awaiting `setProviderAndWait` exits with code 0 while initialization is
      // still pending. Hold the process until initialization settles, which the timeout bounds.
      clearTimeout(this.#initializationHold)
      this.#initializationHold = setTimeout(() => {}, this.#initializationTimeoutMs)
      log.debug('Feature Flags: waiting for provider initialization (timeout %dms)...', this.#initializationTimeoutMs)
    }

    return promise
  }

  /**
   * @param {Parameters<DatadogNodeServerProvider['setConfiguration']>[0]} configuration
   */
  setConfiguration (configuration) {
    const wasWaiting = this.#waitingForConfiguration
    // The upstream provider emits PROVIDER_READY for this transition without logging it.
    const recovering = !wasWaiting && configuration != null && this.getConfiguration() == null &&
      this.initController !== undefined && !this.initController.isInitializing()

    super.setConfiguration(configuration)
    // An empty update leaves upstream initialization pending until configuration arrives or it times out.
    if (configuration == null) return
    this.#waitingForConfiguration = false
    this.#releaseInitializationHold()

    if (wasWaiting) {
      this.#logInitialConfiguration()
    } else if (recovering) {
      this.#logRecovery()
    }
  }

  /**
   * @param {unknown} error
   */
  setError (error) {
    const wasWaiting = this.#waitingForConfiguration
    super.setError(error)
    this.#waitingForConfiguration = false
    this.#releaseInitializationHold()
    if (!wasWaiting) return

    try {
      // Avoid inflating telemetry volume for routine initialization timeouts.
      log.errorWithoutTelemetry(
        'Feature Flags: provider failed to initialize: %s',
        error instanceof Error ? error.message : String(error)
      )
    } catch { /* logging failure must not affect initialization */ }
  }

  #releaseInitializationHold () {
    clearTimeout(this.#initializationHold)
    this.#initializationHold = undefined
  }

  #logInitialConfiguration () {
    try {
      log.debug('Feature Flags: initial configuration available')
    } catch { /* logging failure must not affect initialization */ }
  }

  #logRecovery () {
    try {
      log.debug('Feature Flags: configuration applied after the provider was not ready; provider is ready again')
    } catch { /* logging failure must not affect applying the configuration */ }
  }

  /**
   * Called when the provider is shut down.
   * Cleans up resources including channel subscriptions.
   */
  onClose () {
    this.#configurationSource?.stop()
    this.#configurationSource = undefined
    // No configuration can arrive once the source stops, so a pending initialization must not hold the process.
    this.#releaseInitializationHold()
    this.#spanEnrichmentHook?.destroy()
    this.#spanEnrichmentHook = undefined
    this.#datadogTelemetryHook?.destroy()
    this.#datadogTelemetryHook = undefined
    log.debug('Feature Flags: provider closed')
  }
}

module.exports = FlaggingProvider
