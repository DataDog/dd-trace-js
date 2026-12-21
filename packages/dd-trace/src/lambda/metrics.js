'use strict'

const { MetricsListener } = require('../../../datadog-plugin-aws-lambda/src/metrics/listener')
const { KMSService } = require('../../../datadog-plugin-aws-lambda/src/metrics/kms-service')
const { MetricsQueue } = require('../../../datadog-plugin-aws-lambda/src/metrics/queue')
const {
  getEnhancedMetricTags,
  incrementInvocationsMetric,
  incrementErrorsMetric,
  incrementBatchItemFailureMetric,
} = require('../../../datadog-plugin-aws-lambda/src/metrics/enhanced-metrics')
const { getEnvironmentVariable } = require('../config/helper')
const log = require('../log')
const { prepareForInvocation } = require('./cold-start')

// The source reuses this object when config is omitted, retaining its first nonempty key/site values.
const defaultMetricsConfig = {
  apiKey: '',
  apiKeyKMS: '',
  apiKeySecretARN: '',
  siteURL: '',
  shouldRetryMetrics: false,
  logForwarding: false,
  enhancedMetrics: true,
}

function getMetricsState () {
  const ddGlobal = globalThis[Symbol.for('dd-trace')] ??= { beforeExitHandlers: new Set() }
  const lambda = ddGlobal.lambda ??= {}
  lambda.metrics ??= { queue: new MetricsQueue(), currentListener: undefined }
  return lambda.metrics
}

/**
 * Metrics are independent of APM/plugin initialization, including when DD_TRACE_ENABLED=false.
 * @param {Partial<import('../../../datadog-plugin-aws-lambda/src/metrics/listener').MetricsConfig>} [config] Overrides.
 * @param {import('./facade').ShimConfig} [shimConfig] Metadata for an already-resolved shim config.
 * @returns {import('../../../datadog-instrumentations/src/aws-lambda').InvocationLifecycle} Private lifecycle.
 */
function createMetricsLifecycle (config, shimConfig) {
  const finalConfig = shimConfig ? config : getMetricsConfig(config)
  const tracer = require('../../../..')
  // Serverless tracers create this client lazily. The source's first flush loads it after cold-start
  // conversion, so the next warm invocation would get a stale require span; load it during init instead.
  void tracer.dogstatsd
  const listener = new MetricsListener(new KMSService(), finalConfig, tracer)
  const shimVersion = shimConfig?.datadogLambdaVersion ?? finalConfig.datadogLambdaVersion

  return {
    /** @param {object} context Invocation context before trace extraction. */
    initialize (context) {
      context.shimConfig = shimConfig
      context.metricsStartTime = new Date()
      prepareForInvocation(context, context.metricsStartTime.getTime())
      getMetricsState().currentListener = listener
      context.deferTraceCompletion = true
      context.onEndingInvocation = responseIs5xx => {
        if (context.metricsEndingCompleted) return
        context.metricsEndingCompleted = true
        if (responseIs5xx) incrementErrorsMetric(listener, context.context, shimVersion)
        const result = context.result
        if (typeof result === 'object' && result !== null && 'batchItemFailures' in result &&
          Array.isArray(result.batchItemFailures)) {
          incrementBatchItemFailureMetric(listener, result.batchItemFailures.length || 0, context.context, shimVersion)
        }
      }
    },

    /** @param {object} context Invocation context with the span active. */
    beforeHandler (context) {
      if (context.isResponseStream) {
        context.responseStream.once('drain', () => {
          listener.sendDistributionMetric('aws.lambda.enhanced.time_to_first_byte',
            Date.now() - context.metricsStartTime.getTime(), true,
            ...getEnhancedMetricTags(context.context, shimVersion))
        })
      }
    },

    /**
     * @param {object} context Invocation channel context.
     * @param {() => Promise<unknown>} invoke Invoke the monitored completion adapter once.
     */
    async invoke (context, invoke) {
      try {
        await context.preparation
        await listener.onStartInvocation(context.event, context.context)
        if (finalConfig.enhancedMetrics) incrementInvocationsMetric(listener, context.context, shimVersion)
        sendQueueMetrics(listener)
      } catch (error) {
        if (error instanceof Error) log.debug('Failed to start Lambda listeners: %s', error)
      }

      let result
      let error
      let didThrow = false
      try {
        result = await invoke()
      } catch (caught) {
        didThrow = true
        error = caught
      }
      try {
        // With tracing disabled there is no plugin ending handler, but batch metrics still apply.
        if (!context.metricsEndingCompleted) {
          context.result = result
          context.onEndingInvocation(false)
        }
        if (didThrow && finalConfig.enhancedMetrics) incrementErrorsMetric(listener, context.context, shimVersion)
        await listener.onCompleteInvocation()
        await context.completeTrace?.()
      } catch (caught) {
        if (caught instanceof Error) log.debug('Failed to complete Lambda listeners: %s', caught)
      }
      getMetricsState().currentListener = undefined
      if (didThrow) throw error
      return result
    },
  }
}

/**
 * @param {string} name Metric name.
 * @param {number} value Metric value.
 * @param {...string} tags Customer tags.
 */
function sendDistributionMetric (name, value, ...tags) {
  tags = [...tags, getRuntimeTag()]
  const state = getMetricsState()
  if (state.currentListener !== undefined) {
    state.currentListener.sendDistributionMetric(name, value, false, ...tags)
    return
  }
  state.queue.push({ name, value, tags })
}

/**
 * @param {string} name Metric name.
 * @param {number} value Metric value.
 * @param {Date} metricTime Point timestamp.
 * @param {...string} tags Customer tags.
 */
function sendDistributionMetricWithDate (name, value, metricTime, ...tags) {
  // Source deliberately adds DD_TAGS/service/env only on the timestamped public API.
  tags = [...tags, getRuntimeTag(), ...getDDTags()]
  const state = getMetricsState()
  if (state.currentListener !== undefined) {
    state.currentListener.sendDistributionMetricWithDate(name, value, metricTime, false, ...tags)
    return
  }
  state.queue.push({ name, value, metricTime, tags })
}

/** @param {MetricsListener} listener Current invocation's listener. */
function sendQueueMetrics (listener) {
  const { queue } = getMetricsState()
  queue.reverse()
  while (queue.length > 0) {
    const { name, value, metricTime, tags } = queue.pop()
    if (metricTime === undefined) {
      listener.sendDistributionMetric(name, value, false, ...tags)
    } else {
      listener.sendDistributionMetricWithDate(name, value, metricTime, false, ...tags)
    }
  }
}

function getRuntimeTag () {
  return `dd_lambda_layer:datadog-node${process.version}`
}

function getDDTags () {
  const tags = (getEnvironmentVariable('DD_TAGS') ?? '').split(',')
  const service = getEnvironmentVariable('DD_SERVICE') ?? ''
  if (service.length > 0) tags.push(`service:${service}`)
  const env = getEnvironmentVariable('DD_ENV') ?? ''
  if (env.length > 0) tags.push(`env:${env}`)
  return tags
}

/**
 * @param {Partial<import('../../../datadog-plugin-aws-lambda/src/metrics/listener').MetricsConfig>} [config] Overrides.
 * @returns {import('../../../datadog-plugin-aws-lambda/src/metrics/listener').MetricsConfig} Source metric options.
 */
function getMetricsConfig (config) {
  const result = config === undefined ? defaultMetricsConfig : { ...defaultMetricsConfig, ...config }
  if (result.apiKey === '') result.apiKey = getEnvironmentVariable('DD_API_KEY') ?? ''
  if (result.apiKeyKMS === '') result.apiKeyKMS = getEnvironmentVariable('DD_KMS_API_KEY') ?? ''
  if (result.apiKeySecretARN === '') result.apiKeySecretARN = getEnvironmentVariable('DD_API_KEY_SECRET_ARN') ?? ''
  if (result.siteURL === '') result.siteURL = getEnvironmentVariable('DD_SITE') ?? 'datadoghq.com'
  if (config?.logForwarding === undefined) {
    result.logForwarding = (getEnvironmentVariable('DD_FLUSH_TO_LOG') ?? 'false').toLowerCase() === 'true'
  }
  if (config?.enhancedMetrics === undefined) {
    result.enhancedMetrics = (getEnvironmentVariable('DD_ENHANCED_METRICS') ?? 'true').toLowerCase() === 'true'
  }
  return result
}

module.exports = {
  createMetricsLifecycle,
  getMetricsConfig,
  sendDistributionMetric,
  sendDistributionMetricWithDate,
}
