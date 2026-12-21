'use strict'

// Internal bridge for datadog-lambda-js. Applications should use that package's wrapper API.

const tracer = require('../../../..')
const { AUTO_KEEP } = require('../../../../ext/priority')
const { writeDatadogTraceId, writeDatadogParentId, writeDatadogSamplingPriority } = require('../carrier')
const { wrapLambdaHandler } = require('./wrap')

/**
 * @typedef {object} ShimConfig
 * @property {string} datadogLambdaVersion Raw shim package version.
 * @property {Record<string, unknown>} [userConfig] Overrides before shim normalization.
 * @property {() => import('../../../datadog-plugin-aws-lambda/src/metrics/listener').MetricsConfig} getConfig
 * Resolves shim defaults only after an init-failure span has finished, preserving source ordering.
 */

/**
 * Returns Datadog propagation headers for the active Lambda invocation span.
 *
 * @returns {Record<string, string>} Trace propagation headers, or an empty object outside an invocation.
 */
function getTraceHeaders () {
  const span = tracer.scope().active()
  if (!span) return {}

  // Ported from datadog-lambda-js's TraceContextService.currentTraceHeaders and
  // SpanContextWrapper.sampleMode. This fixed Datadog carrier must not depend on the configured
  // injection styles or force a sampling decision as tracer.inject() does.
  const context = span.context()
  const headers = {}
  writeDatadogTraceId(headers, context.toTraceId())
  writeDatadogParentId(headers, context.toSpanId())
  writeDatadogSamplingPriority(headers, String(context._sampling?.priority ?? AUTO_KEEP))
  return headers
}

const { sendDistributionMetric, sendDistributionMetricWithDate } = require('./metrics')

const { reportInitFailure } = require('./init-failure')

module.exports = {
  getTraceHeaders,
  reportInitFailure,
  sendDistributionMetric,
  sendDistributionMetricWithDate,
  wrap: wrapLambdaHandler,
}
