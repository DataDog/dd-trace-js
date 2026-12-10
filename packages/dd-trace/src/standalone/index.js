'use strict'

const { channel } = require('dc-polyfill')
const { USER_KEEP } = require('../../../../ext/priority')
const TraceSourcePrioritySampler = require('./tracesource_priority_sampler')
const { hasTraceSourcePropagationTag } = require('./tracesource')

const extractCh = channel('dd-trace:span:extract')

/**
 * @param {import('../config/config-base')} config - Tracer configuration
 */
function configure (config) {
  if (extractCh.hasSubscribers) extractCh.unsubscribe(onSpanExtract)

  if (config.tracing.DD_APM_TRACING_ENABLED !== false) return

  extractCh.subscribe(onSpanExtract)

  return new TraceSourcePrioritySampler(config.serviceIdentity.DD_ENV)
}

function onSpanExtract ({ spanContext = {} }) {
  if (!spanContext._trace?.tags || !spanContext._sampling) return

  if (hasTraceSourcePropagationTag(spanContext._trace.tags)) {
    spanContext._sampling.priority = USER_KEEP
    spanContext._sampling.isProbabilityDecision = false
  } else {
    // Reset upstream priority if _dd.p.ts is not found.
    spanContext._sampling.priority = undefined
  }
}

module.exports = {
  configure,
  hasTraceSourcePropagationTag,
}
