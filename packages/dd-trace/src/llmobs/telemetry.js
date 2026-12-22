'use strict'

const ERROR_TYPE = require('../constants')

const telemetryMetrics = require('../telemetry/metrics')
const { getSegment } = require('../util')
const {
  SPAN_KIND,
  MODEL_PROVIDER,
  ML_APP,
  PARENT_ID_KEY,
  SESSION_ID,
  ROOT_PARENT_ID,
  INTEGRATION,
  DECORATOR,
} = require('./constants/tags')

const LLMObsTagger = require('./tagger')

const llmobsMetrics = telemetryMetrics.manager.namespace('mlobs')

function extractIntegrationFromTags (tags) {
  if (!Array.isArray(tags)) return null
  const integrationTag = tags.find(tag => tag.startsWith('integration:'))
  if (!integrationTag) return null
  return getSegment(integrationTag, ':', 1) || null
}

function extractTagsFromSpanEvent (event) {
  const spanKind = event.meta?.['span.kind'] || event.meta?.span?.kind || ''
  const integration = extractIntegrationFromTags(event.tags)
  const error = event.status === 'error'
  const autoinstrumented = integration != null

  return {
    span_kind: spanKind,
    autoinstrumented: Number(autoinstrumented),
    error: error ? 1 : 0,
    integration: integration || 'N/A',
  }
}

function incrementLLMObsSpanStartCount (tags, value = 1) {
  llmobsMetrics.count('span.start', tags).inc(value)
}

function incrementLLMObsSpanFinishedCount (span, value = 1) {
  const mlObsTags = LLMObsTagger.tagMap.get(span)
  const spanTags = span.context().getTags()

  const isRootSpan = mlObsTags[PARENT_ID_KEY] === ROOT_PARENT_ID
  const hasSessionId = mlObsTags[SESSION_ID] != null
  const integration = mlObsTags[INTEGRATION]
  const autoInstrumented = integration != null
  const decorator = !!mlObsTags[DECORATOR]
  const spanKind = mlObsTags[SPAN_KIND]
  const modelProvider = mlObsTags[MODEL_PROVIDER]
  const error = spanTags.error || spanTags[ERROR_TYPE]

  const tags = {
    autoinstrumented: Number(autoInstrumented),
    has_session_id: Number(hasSessionId),
    is_root_span: Number(isRootSpan),
    span_kind: spanKind,
    integration: integration || 'N/A',
    error: error ? 1 : 0,
  }
  if (!autoInstrumented) {
    tags.decorator = Number(decorator)
  }
  if (modelProvider) {
    tags.model_provider = modelProvider
  }

  llmobsMetrics.count('span.finished', tags).inc(value)
}

function recordLLMObsEnabled (startTime, config, value = 1) {
  const initTimeMs = performance.now() - startTime
  // There isn't an easy way to determine if a user automatically enabled LLMObs via
  // in-code or command line setup. We'll use the presence of DD_LLMOBS_ENABLED env var
  // as a rough heuristic, but note that this isn't perfect since
  // a user may have env vars but enable manually in code.
  const autoEnabled = !!config._env?.['llmobs.enabled']
  const tags = {
    error: 0,
    agentless: Number(config.llmobs.DD_LLMOBS_AGENTLESS_ENABLED),
    site: config.agent.DD_SITE,
    auto: Number(autoEnabled),
    ml_app: config.llmobs.DD_LLMOBS_ML_APP,
    sample_rate: config.llmobs.DD_LLMOBS_SAMPLE_RATE,
  }
  llmobsMetrics.count('product_enabled', tags).inc(value)
  llmobsMetrics.distribution('init_time', tags).track(initTimeMs)
}

function recordLLMObsRawSpanSize (event, rawEventSize) {
  const tags = extractTagsFromSpanEvent(event)
  llmobsMetrics.distribution('span.raw_size', tags).track(rawEventSize)
}

function recordLLMObsSpanSize (event, eventSize, shouldTruncate) {
  const tags = extractTagsFromSpanEvent(event)
  tags.truncated = Number(shouldTruncate)
  llmobsMetrics.distribution('span.size', tags).track(eventSize)
}

function recordDroppedPayload (numEvents, eventType, error) {
  if (eventType !== 'span' && eventType !== 'evaluation_metric') return
  const metricName = eventType === 'span' ? 'dropped_span_event' : 'dropped_eval_event'
  const tags = { error }
  llmobsMetrics.count(metricName, tags).inc(numEvents)
}

function recordLLMObsAnnotate (span, err, value = 1) {
  const mlObsTags = LLMObsTagger.tagMap.get(span) || {}
  const spanKind = mlObsTags[SPAN_KIND] || 'N/A'
  const isRootSpan = mlObsTags[PARENT_ID_KEY] === ROOT_PARENT_ID

  const tags = {
    error: Number(!!err),
    span_kind: spanKind,
    is_root_span: Number(isRootSpan),
  }
  if (err) tags.error_type = err
  llmobsMetrics.count('annotations', tags).inc(value)
}

function recordCostTagsAnnotated (span, source, value = 1) {
  const mlObsTags = LLMObsTagger.tagMap.get(span) || {}
  const tags = {
    span_kind: mlObsTags[SPAN_KIND] || 'N/A',
    source,
    ml_app: mlObsTags[ML_APP] || 'N/A',
    model_provider: mlObsTags[MODEL_PROVIDER] || 'N/A',
  }

  llmobsMetrics.count('cost_tags.annotated', tags).inc(value)
}

function recordCostTagsSubmitted (span, count, source, state, reason = 'none') {
  const mlObsTags = LLMObsTagger.tagMap.get(span) || {}
  const tags = {
    span_kind: mlObsTags[SPAN_KIND] || 'N/A',
    source,
    ml_app: mlObsTags[ML_APP] || 'N/A',
    model_provider: mlObsTags[MODEL_PROVIDER] || 'N/A',
    state,
    reason,
  }

  llmobsMetrics.count('cost_tags.submitted', tags).inc(count)
}

function recordUserFlush (err, value = 1) {
  const tags = { error: Number(!!err) }
  if (err) tags.error_type = err
  llmobsMetrics.count('user_flush', tags).inc(value)
}

function recordExportSpan (span, err, value = 1) {
  const mlObsTags = LLMObsTagger.tagMap.get(span) || {}
  const spanKind = mlObsTags[SPAN_KIND] || 'N/A'
  const isRootSpan = mlObsTags[PARENT_ID_KEY] === ROOT_PARENT_ID

  const tags = {
    error: Number(!!err),
    span_kind: spanKind,
    is_root_span: Number(isRootSpan),
  }
  if (err) tags.error_type = err
  llmobsMetrics.count('spans_exported', tags).inc(value)
}

function recordSubmitEvaluation (options, err, value = 1) {
  const tags = {
    error: Number(!!err),
    custom_joining_key: 0,
  }
  const metricType = options?.metricType?.toLowerCase()
  if (metricType !== 'categorical' && metricType !== 'score') tags.metric_type = 'other'
  if (err) tags.error_type = err
  llmobsMetrics.count('evals_submitted', tags).inc(value)
}

/**
 * @param {string} metricType - The submitted metric type, `'other'` if unrecognized.
 * @param {string} targetType - The payload key the feedback was attached to, `'other'` if unresolved.
 * @param {string} err - The telemetry error tag, empty when the submission succeeded.
 * @param {number} [value]
 */
function recordSubmitFeedback (metricType, targetType, err, value = 1) {
  const tags = {
    error: Number(!!err),
    metric_type: metricType,
    target_type: targetType,
  }
  if (err) tags.error_type = err
  llmobsMetrics.count('feedback_submitted', tags).inc(value)
}

function recordLLMObsUserProcessorCalled (error, value = 1) {
  const tags = { error: error ? 1 : 0 }
  llmobsMetrics.count('user_processor_called', tags).inc(value)
}

/**
 * @param {'hot_cache'|'warm_cache'|'registry'|'resolve'|'fallback'|'ff'} source
 * @param {number} [value]
 */
function recordPromptSource (source, value = 1) {
  llmobsMetrics.count('prompt.source', { from: source }).inc(value)
}

/**
 * @param {'NotFound'|'FetchError'} errorType
 * @param {number} [value]
 */
function recordPromptFetchError (errorType, value = 1) {
  llmobsMetrics.count('prompt.fetch.error', { error_type: errorType }).inc(value)
}

/**
 * @param {'GET'|'POST'|'PATCH'|'DELETE'} method
 * @param {string} errorType
 * @param {number} status
 * @param {number} [value]
 */
function recordPromptCrudError (method, errorType, status, value = 1) {
  llmobsMetrics.count('prompt.crud.error', {
    method,
    error_type: errorType,
    status: String(status),
  }).inc(value)
}

module.exports = {
  recordLLMObsEnabled,
  incrementLLMObsSpanStartCount,
  incrementLLMObsSpanFinishedCount,
  recordLLMObsRawSpanSize,
  recordLLMObsSpanSize,
  recordDroppedPayload,
  recordLLMObsAnnotate,
  recordCostTagsAnnotated,
  recordCostTagsSubmitted,
  recordUserFlush,
  recordExportSpan,
  recordSubmitEvaluation,
  recordSubmitFeedback,
  recordLLMObsUserProcessorCalled,
  recordPromptSource,
  recordPromptFetchError,
  recordPromptCrudError,
}
