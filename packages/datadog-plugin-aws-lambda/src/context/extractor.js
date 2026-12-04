'use strict'

// Ported from datadog-lambda-js at da9fc3c0; propagation itself stays core-owned.
const log = require('../../../dd-trace/src/log')
const guards = require('../event-type-guards')
const { addMetadata, addStepFunctionContext } = require('../xray')
const {
  getSNSHeaders,
  getSNSSQSHeaders,
  getSQSHeaders,
  getEventBridgeSQSHeaders,
  extractKinesis,
  extractMSK,
  extractDurableExecution,
} = require('./events')
const { extractHTTP } = require('./http')
const { fromTraceContext, AUTO_KEEP } = require('./span-context')
const { getStepFunctionContext, extractStepFunctionContext } = require('./step-functions')
const { extractDatadogContext, extractXrayContext, getAWSTraceHeader } = require('./xray')

/**
 * @typedef {object} ExtractedContext
 * @property {import('../../../dd-trace/src/opentracing/span_context')|null} spanContext
 * @property {'event'|'xray'|'ddtrace'|undefined} source
 * @property {import('./step-functions').StepFunctionContext|undefined} [stepFunctionContext]
 */

class TraceContextExtractor {
  #tracer
  #config
  #stepFunction
  #xrayMetadata

  /**
   * One extractor per invocation keeps source first-use Step Functions caching invocation-local.
   * @param {import('../../../dd-trace/src/opentracing/tracer')} tracer Core tracer.
   * @param {import('./types').ExtractorConfig} config Lambda configuration.
   * @param {{ stepFunctionContext?: import('./step-functions').StepFunctionContext }} [xrayMetadata] Wrapper state.
   */
  constructor (tracer, config, xrayMetadata = {}) {
    this.#tracer = tracer
    this.#config = config
    this.#xrayMetadata = xrayMetadata
  }

  /**
   * @param {Record<string, unknown>} event Lambda event.
   * @param {Record<string, unknown>} context Lambda context.
   * @returns {ExtractedContext|Promise<ExtractedContext>}
   */
  extract (event, context) {
    if (this.#config.traceExtractor) return this.#extractCustom(event, context)
    return this.#extractFallback(event, context)
  }

  /**
   * Preserve the shim callback contract: pass the original event (of any shape) and AWS Lambda Context unchanged.
   * Existing typed extractors return a trace context synchronously or through a Promise. It contains decimal
   * traceId/parentId strings, numeric sampleMode (-1, 0, 1, 2) and source ('event', 'xray', 'ddtrace'); legacy
   * traceID/parentID names remain accepted. Preparation awaits extraction before the invocation span starts.
   * Failed extraction resumes the event, Step Functions, Lambda client-context and X-Ray fallback chain.
   *
   * @param {Record<string, unknown>} event Lambda event.
   * @param {Record<string, unknown>} context Lambda context.
   * @returns {Promise<ExtractedContext>}
   */
  async #extractCustom (event, context) {
    try {
      const custom = await this.#config.traceExtractor(event, context)
      const spanContext = fromTraceContext(custom)
      if (spanContext !== null) {
        this.#addTraceContextToXray(spanContext)
        return { spanContext, source: custom.source }
      }
    } catch (error) {
      log.error('Unable to extract trace context. Custom extractor function failed: %s', error)
    }
    return this.#extractFallback(event, context)
  }

  /**
   * @param {Record<string, unknown>} event Lambda event.
   * @param {Record<string, unknown>} context Lambda context.
   * @returns {ExtractedContext}
   */
  #extractFallback (event, context) {
    let spanContext = this.#extractEvent(event)
    if (spanContext === null) {
      spanContext = this.#extractStepFunction(event)
      this.#xrayMetadata.stepFunctionContext = this.#stepFunction?.context
    }
    if (spanContext === null && context && typeof context === 'object') {
      const custom = context.clientContext?.custom
      if (custom && typeof custom === 'object') {
        spanContext = this.#tracer.extract('text_map', custom._datadog === undefined ? custom : custom._datadog)
      }
    }
    if (spanContext !== null) {
      this.#addTraceContextToXray(spanContext)
      return { spanContext, source: 'event', stepFunctionContext: this.#stepFunction?.context }
    }
    return { spanContext: extractXrayContext(), source: 'xray', stepFunctionContext: this.#stepFunction?.context }
  }

  /**
   * The source extractor retains its last outer-fallback context across invocations until that
   * branch runs again. Message extraction updates invocation state, not this metadata selection.
   * @param {import('../../../dd-trace/src/opentracing/span_context')} spanContext Extracted parent.
   */
  #addTraceContextToXray (spanContext) {
    try {
      const stepFunctionContext = this.#xrayMetadata.stepFunctionContext
      if (stepFunctionContext === undefined) {
        const priority = spanContext._sampling?.priority ?? AUTO_KEEP
        addMetadata({
          'trace-id': spanContext.toTraceId(),
          'parent-id': spanContext.toSpanId(),
          // Source Step Functions message contexts serialize this field as a string. Keep core sampling numeric.
          'sampling-priority': this.#stepFunction?.context ? String(priority) : priority,
        })
      } else {
        addStepFunctionContext(stepFunctionContext)
      }
    } catch (error) {
      log.debug('Unable to add Lambda trace context to X-Ray metadata: %s', error)
    }
  }

  /**
   * @param {Record<string, unknown>} event Lambda event.
   * @returns {import('../../../dd-trace/src/opentracing/span_context')|null}
   */
  #extractEvent (event) {
    if (!event || typeof event !== 'object') return null
    if (guards.isDurableExecutionEvent(event)) return extractDurableExecution(event, this.#tracer)
    const headers = event.headers ?? event.multiValueHeaders
    if (headers !== null && typeof headers === 'object') {
      return extractHTTP(event, this.#tracer, this.#config.decodeAuthorizerContext)
    }
    if (guards.isSNSEvent(event)) {
      return this.#extractMessage(getSNSHeaders(event.Records[0]), getAWSTraceHeader())
    }
    if (guards.isSNSSQSEvent(event)) {
      return this.#extractMessage(getSNSSQSHeaders(event.Records[0]), event.Records[0]?.attributes?.AWSTraceHeader)
    }
    if (guards.isEventBridgeSQSEvent(event)) {
      return this.#extractMessage(getEventBridgeSQSHeaders(event.Records[0]))
    }
    if (guards.isAppSyncResolverEvent(event)) {
      event.headers = event.request.headers
      return extractHTTP(event, this.#tracer, false)
    }
    if (guards.isMSKEvent(event)) return extractMSK(event, this.#tracer)
    if (guards.isSQSEvent(event)) {
      return this.#extractMessage(getSQSHeaders(event.Records[0]), event.Records[0]?.attributes?.AWSTraceHeader)
    }
    if (guards.isKinesisStreamEvent(event)) return extractKinesis(event, this.#tracer)
    if (guards.isEventBridgeEvent(event)) return this.#extractMessage(event?.detail?._datadog)
    return null
  }

  /**
   * Message carriers may contain Step Functions context instead of propagation headers.
   * @param {Record<string, string>|null|undefined} headers Message carrier.
   * @param {string} [awsTraceHeader] Optional Java-injected Datadog context.
   * @returns {import('../../../dd-trace/src/opentracing/span_context')|null}
   */
  #extractMessage (headers, awsTraceHeader) {
    try {
      if (headers) {
        const spanContext = this.#tracer.extract('text_map', headers) || this.#extractStepFunction(headers)
        if (spanContext) return spanContext
      }
      if (awsTraceHeader !== undefined) return extractDatadogContext(awsTraceHeader)
    } catch (error) {
      log.debug('Unable to extract trace context from message: %s', error)
    }
    return null
  }

  /**
   * @param {Record<string, unknown>} event Event or message carrier.
   * @returns {import('../../../dd-trace/src/opentracing/span_context')|null}
   */
  #extractStepFunction (event) {
    this.#stepFunction ??= { context: getStepFunctionContext(event) }
    return extractStepFunctionContext(this.#stepFunction.context)
  }
}

module.exports = TraceContextExtractor
