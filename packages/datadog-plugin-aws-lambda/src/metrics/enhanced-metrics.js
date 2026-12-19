'use strict'

const { didFunctionColdStart, isProactiveInitialization } = require('../../../dd-trace/src/lambda/cold-start')
const { parseTagsFromARN } = require('../arn')

/**
 * @typedef {object} MetricContext
 * @property {string} [functionName] AWS function name.
 * @property {string} [invokedFunctionArn] Invoked ARN, including alias or version.
 * @property {string} [functionVersion] Executed function version.
 * @property {string} [memoryLimitInMB] Configured memory.
 */

function getRuntimeTag () {
  for (const major of ['18', '20', '22', '24', '26']) {
    if (process.version.startsWith(`v${major}`)) return `runtime:nodejs${major}.x`
  }
  return null
}

/**
 * @param {MetricContext|undefined} context Lambda context.
 * @param {string|undefined} shimVersion Raw published shim version, shared with invocation metadata.
 * @returns {string[]} Source-ordered enhanced metric tags.
 */
function getEnhancedMetricTags (context, shimVersion) {
  const tags = []
  if (context) {
    const arnTags = context.invokedFunctionArn
      ? parseTagsFromARN(context.invokedFunctionArn, context.functionVersion)
      : [`functionname:${context.functionName}`]
    tags.push(...arnTags, `memorysize:${context.memoryLimitInMB}`)
  }
  tags.push(`cold_start:${didFunctionColdStart()}`)
  if (isProactiveInitialization()) tags.push('proactive_initialization:true')
  // As with invocation tags, the tracer cannot invent the shim's independently released version.
  if (shimVersion !== undefined) tags.push(`datadog_lambda:v${shimVersion}`)
  const runtimeTag = getRuntimeTag()
  if (runtimeTag) tags.push(runtimeTag)
  return tags
}

/**
 * @param {import('./listener').MetricsListener} listener Invocation's metrics listener.
 * @param {string} name Enhanced metric name.
 * @param {number} value Distribution value.
 * @param {MetricContext|undefined} context Lambda context.
 * @param {string|undefined} shimVersion Raw published shim version.
 */
function sendEnhancedMetric (listener, name, value, context, shimVersion) {
  listener.sendDistributionMetric(`aws.lambda.enhanced.${name}`, value, true,
    ...getEnhancedMetricTags(context, shimVersion))
}

/**
 * @param {import('./listener').MetricsListener} listener Invocation's metrics listener.
 * @param {MetricContext} context Lambda context.
 * @param {string} [shimVersion] Raw published shim version.
 */
function incrementInvocationsMetric (listener, context, shimVersion) {
  sendEnhancedMetric(listener, 'invocations', 1, context, shimVersion)
}

/**
 * @param {import('./listener').MetricsListener} listener Invocation's metrics listener.
 * @param {MetricContext} [context] Lambda context.
 * @param {string} [shimVersion] Raw published shim version.
 */
function incrementErrorsMetric (listener, context, shimVersion) {
  sendEnhancedMetric(listener, 'errors', 1, context, shimVersion)
}

/**
 * @param {import('./listener').MetricsListener} listener Invocation's metrics listener.
 * @param {number} count Failed batch item count.
 * @param {MetricContext} context Lambda context.
 * @param {string} [shimVersion] Raw published shim version.
 */
function incrementBatchItemFailureMetric (listener, count, context, shimVersion) {
  sendEnhancedMetric(listener, 'batch_item_failures', count, context, shimVersion)
}

module.exports = {
  getRuntimeTag,
  getEnhancedMetricTags,
  incrementInvocationsMetric,
  incrementErrorsMetric,
  incrementBatchItemFailureMetric,
}
