'use strict'

const { incrementErrorsMetric } = require('../../../datadog-plugin-aws-lambda/src/metrics/enhanced-metrics')
const { KMSService } = require('../../../datadog-plugin-aws-lambda/src/metrics/kms-service')
const { MetricsListener } = require('../../../datadog-plugin-aws-lambda/src/metrics/listener')

const tracer = require('../../../..')
const { getEnvironmentVariable } = require('../config/helper')
const { getConfig } = require('./config')

const SPAN_NAME = 'aws.lambda'

/**
 * @typedef {object} InitFailure
 * @property {Error} error Original handler-load error.
 * @property {string} functionName Handler name supplied by the shim.
 * @property {number} startTime Source timestamp in milliseconds, used verbatim.
 * @property {string} [datadogLambdaVersion] Raw shim version, independent of the tracer version.
 */

/**
 * Renders a load failure before a handler exists, separately from invocation instrumentation.
 * @param {InitFailure} failure Source error and metadata.
 * @param {import('./config').ShimConfig} [shimConfig] Shim-owned defaults and version.
 */
async function reportInitFailure (failure, shimConfig) {
  if ((getEnvironmentVariable('DD_TRACE_ENABLED') ?? 'true').toLowerCase() === 'true') {
    const options = {
      tags: {
        service: SPAN_NAME,
        operation_name: SPAN_NAME,
        resource_names: failure.functionName,
        'resource.name': failure.functionName,
        'span.type': 'serverless',
        'error.status': 500,
        'error.type': failure.error.name,
        'error.message': failure.error.message,
        'error.stack': failure.error.stack,
      },
      startTime: failure.startTime,
    }
    // Preserve TracerWrapper's availability contract; the shim initializes tracing before reporting.
    const available = tracer._tracer !== undefined && '_service' in tracer._tracer
    const span = available ? tracer.startSpan(SPAN_NAME, options) : null
    // SpanWrapper.finish supplies Date.now() explicitly, including for a zero-duration load failure.
    span.finish(Date.now())
  }
  const config = getConfig(undefined, shimConfig?.defaultConfig, shimConfig?.getEnvValue)
  if (config.enhancedMetrics) {
    const listener = new MetricsListener(new KMSService(), config, tracer)
    // eslint-disable-next-line unicorn/no-useless-undefined -- Required event parameter; no invocation exists.
    await listener.onStartInvocation(undefined)
    incrementErrorsMetric(listener, undefined, shimConfig?.datadogLambdaVersion ?? failure.datadogLambdaVersion)
    await listener.onCompleteInvocation()
  }
}

module.exports = { reportInitFailure }
