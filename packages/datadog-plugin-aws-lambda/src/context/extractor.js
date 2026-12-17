'use strict'

// Context extraction ported from datadog-lambda-js at da9fc3c0.
// DSM checkpoints and Kinesis decoding follow e9cf0369; propagation stays core-owned.
const log = require('../../../dd-trace/src/log')
const guards = require('../event-type-guards')
const { addMetadata, addStepFunctionContext } = require('../xray')
const { checkpointRecords, setConsumeCheckpoint } = require('./data-streams')
const {
  getSNSHeaders,
  getSNSSQSHeaders,
  getSQSHeaders,
  getEventBridgeSQSHeaders,
  getKinesisHeaders,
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
  #xrayStepFunction

  /**
   * One extractor per invocation keeps source first-use Step Functions caching invocation-local.
   * @param {import('../../../dd-trace/src/tracer')} tracer Core tracer.
   * @param {import('./types').ExtractorConfig} config Lambda configuration.
   */
  constructor (tracer, config) {
    this.#tracer = tracer
    this.#config = config
  }

  /**
   * @param {Record<string, unknown>} event Lambda event.
   * @param {Record<string, unknown>} context Lambda context.
   * @returns {ExtractedContext|Promise<ExtractedContext>}
   */
  extract (event, context) {
    if (this.#config.traceExtractor) {
      // The shim awaits its custom extractor before event fallback, including a synchronous throw.
      return this.#extractCustom(event, context).then(extracted => {
        if (extracted !== null) {
          this.#addTraceContextToXray(extracted.spanContext)
          return extracted
        }
        return this.#extractFallback(event, context)
      })
    }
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
   * @returns {Promise<ExtractedContext|null>}
   */
  async #extractCustom (event, context) {
    try {
      const custom = await this.#config.traceExtractor(event, context)
      const spanContext = fromTraceContext(custom)
      if (spanContext !== null) return { spanContext, source: custom.source }
    } catch (error) {
      log.error('Unable to extract trace context. Custom extractor function failed: %s', error)
    }
    return null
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
      this.#xrayStepFunction = this.#stepFunction?.context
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
   * Only this invocation's outer Step Functions fallback selects root metadata. Step Functions
   * extracted from message carriers keep the trace metadata protocol.
   * @param {import('../../../dd-trace/src/opentracing/span_context')} spanContext Extracted parent.
   */
  #addTraceContextToXray (spanContext) {
    try {
      const stepFunctionContext = this.#xrayStepFunction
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
      const headers = checkpointRecords(event, this.#tracer, this.#config.dataStreamsEnabled, 'sns', getSNSHeaders)
      return this.#extractMessage(headers || getSNSHeaders(event.Records[0]), getAWSTraceHeader())
    }
    if (guards.isSNSSQSEvent(event)) {
      const headers = checkpointRecords(event, this.#tracer, this.#config.dataStreamsEnabled, 'sqs', getSNSSQSHeaders)
      return this.#extractMessage(
        headers || getSNSSQSHeaders(event.Records[0]), event.Records[0]?.attributes?.AWSTraceHeader)
    }
    if (guards.isEventBridgeSQSEvent(event)) {
      const headers = checkpointRecords(
        event, this.#tracer, this.#config.dataStreamsEnabled, 'sqs', getEventBridgeSQSHeaders)
      return this.#extractMessage(headers || getEventBridgeSQSHeaders(event.Records[0]))
    }
    if (guards.isAppSyncResolverEvent(event)) {
      event.headers = event.request.headers
      return extractHTTP(event, this.#tracer, false)
    }
    if (guards.isMSKEvent(event)) return extractMSK(event, this.#tracer)
    if (guards.isSQSEvent(event)) {
      const headers = checkpointRecords(event, this.#tracer, this.#config.dataStreamsEnabled, 'sqs', getSQSHeaders)
      return this.#extractMessage(
        headers || getSQSHeaders(event.Records[0]), event.Records[0]?.attributes?.AWSTraceHeader)
    }
    if (guards.isKinesisStreamEvent(event)) {
      const headers = checkpointRecords(
        event, this.#tracer, this.#config.dataStreamsEnabled, 'kinesis', getKinesisHeaders)
      return extractKinesis(event, this.#tracer, headers)
    }
    if (guards.isEventBridgeEvent(event)) {
      const headers = event?.detail?._datadog
      if (this.#config.dataStreamsEnabled) {
        setConsumeCheckpoint(this.#tracer, headers, 'eventbridge', event?.['detail-type'])
      }
      return this.#extractMessage(headers)
    }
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
