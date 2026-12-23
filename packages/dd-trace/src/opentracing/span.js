'use strict'

// TODO (new internal tracer): use DC events for lifecycle metrics and test them
const { performance } = require('perf_hooks')
const now = performance.now.bind(performance)
const util = require('util')
const { channel } = require('dc-polyfill')
const id = require('../id')
const tagger = require('../tagger')
const runtimeMetrics = require('../runtime_metrics')
const log = require('../log')
const { storage } = require('../../../datadog-core')
const { resolveServiceSource } = require('../service-naming/source-resolver')
const telemetryMetrics = require('../telemetry/metrics')
const { getErrorType } = require('../util')
const { MANUAL_DROP, MANUAL_KEEP, SAMPLING_PRIORITY } = require('../../../../ext/tags')
const { DD_MAJOR } = require('../../../../version')
const SpanContext = require('./span_context')

const dateNow = Date.now

const tracerMetrics = telemetryMetrics.manager.namespace('tracers')
// Created on first use and reused: building a counter sorts and joins its tags, which is too slow for every span.
let segmentsNewCounter
let segmentsContinuedCounter

const unfinishedRegistry = createRegistry('unfinished')
const finishedRegistry = createRegistry('finished')

let OTEL_ENABLED = false
const ALLOWED = new Set(['string', 'number', 'boolean'])

/**
 * @typedef {object} RecordedException
 * @property {string} message
 * @property {string} [name]
 * @property {string} [stack]
 * @typedef {string | number | boolean} SpanEventAttributeScalar
 * @typedef {SpanEventAttributeScalar | string[] | number[] | boolean[]} SpanEventAttributeValue
 */

const integrationCounters = {
  spans_created: {},
  spans_finished: {},
}

const startCh = channel('dd-trace:span:start')
const finishCh = channel('dd-trace:span:finish')
const tagsUpdateCh = channel('dd-trace:span:tags:update')

// Module-scope so we don't allocate a fresh recursive closure on every
// `addLink` / `addEvent`.
/**
 * @param {Record<string, string> | undefined} out Accumulator, created lazily
 * on the first surviving entry so an all-dropped set stays `undefined`.
 * @param {string} key
 * @param {unknown} value
 * @returns {Record<string, string> | undefined}
 */
function addArrayOrScalarAttribute (out, key, value) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      out = addArrayOrScalarAttribute(out, `${key}.${i}`, value[i])
    }
    return out
  }
  if (ALLOWED.has(typeof value)) {
    out ??= {}
    out[key] = typeof value === 'string' ? value : String(value)
    return out
  }
  log.warn('Dropping span link attribute. It is not of an allowed type')
  return out
}

function getIntegrationCounter (event, integration) {
  const counters = integrationCounters[event]

  if (integration in counters) {
    return counters[integration]
  }

  const counter = tracerMetrics.count(event, [
    `integration_name:${integration.toLowerCase()}`,
    `otel_enabled:${OTEL_ENABLED}`,
  ])

  integrationCounters[event][integration] = counter

  return counter
}

class DatadogSpan {
  #parentTracer

  constructor (tracer, processor, prioritySampler, fields, debug) {
    OTEL_ENABLED = tracer._config.DD_TRACE_OTEL_ENABLED

    const operationName = fields.operationName
    const parent = fields.parent || null
    const hostname = fields.hostname

    this.#parentTracer = tracer
    this._debug = debug
    this._processor = processor
    this._prioritySampler = prioritySampler
    this._store = storage('legacy').getHandle()
    this._duration = undefined

    this._events = []

    // For internal use only. You probably want `context()._name`.
    // This name property is not updated when the span name changes.
    // This is necessary for span count metrics.
    this._name = operationName
    this._integrationName = fields.integrationName || 'opentracing'

    getIntegrationCounter('spans_created', this._integrationName).inc()

    this._spanContext = this._createContext(parent, fields)
    this._spanContext._name = operationName
    if (fields.tags) Object.assign(this._spanContext.getTags(), fields.tags)
    this._spanContext._hostname = hostname

    this._spanContext._trace.started.push(this)
    processor.spanMetricsLifecycle?.start(this._spanContext)

    this._startTime = fields.startTime || this._getTime()

    this._links = fields.links?.map(link => ({
      context: link.context._ddContext ?? link.context,
      attributes: this._sanitizeAttributes(link.attributes),
    })) ?? []

    if (this.#parentTracer._config.DD_TRACE_EXPERIMENTAL_SPAN_COUNTS && finishedRegistry) {
      runtimeMetrics.increment('runtime.node.spans.unfinished')
      runtimeMetrics.increment('runtime.node.spans.unfinished.by.name', `span_name:${operationName}`)

      runtimeMetrics.increment('runtime.node.spans.open') // unfinished for real
      runtimeMetrics.increment('runtime.node.spans.open.by.name', `span_name:${operationName}`)

      unfinishedRegistry.register(this, operationName, this)
    }

    if (tracer._config.DD_TRACE_SPAN_LEAK_DEBUG > 0) {
      require('../spanleak').addSpan(this)
    }

    if (startCh.hasSubscribers) {
      startCh.publish({ span: this, fields })
    }
  }

  [util.inspect.custom] () {
    return {
      ...this,
      parentTracer: `[${this.#parentTracer.constructor.name}]`,
      _prioritySampler: `[${this._prioritySampler.constructor.name}]`,
      _processor: `[${this._processor.constructor.name}]`,
    }
  }

  toString () {
    const spanContext = this.context()
    const resourceName = spanContext.getTag('resource.name') || ''
    const resource = resourceName.length > 100
      ? `${resourceName.slice(0, 97)}...`
      : resourceName
    const json = JSON.stringify({
      traceId: spanContext._traceId,
      spanId: spanContext._spanId,
      parentId: spanContext._parentId,
      service: spanContext.getTag('service.name'),
      name: spanContext._name,
      resource,
    })

    return `Span${json}`
  }

  /**
   * @returns {import('./span_context')}
   */
  context () {
    return this._spanContext
  }

  tracer () {
    return this.#parentTracer
  }

  setOperationName (name) {
    this._spanContext._name = name
    return this
  }

  setBaggageItem (key, value) {
    this._spanContext._baggageItems[key] = value
    return this
  }

  getBaggageItem (key) {
    return this._spanContext._baggageItems[key]
  }

  getAllBaggageItems () {
    return JSON.stringify(this._spanContext._baggageItems)
  }

  removeBaggageItem (key) {
    delete this._spanContext._baggageItems[key]
  }

  removeAllBaggageItems () {
    this._spanContext._baggageItems = {}
  }

  setTag (key, value) {
    this._spanContext.setTag(key, value)

    if (isSamplingPriorityTag(key)) {
      this._prioritySampler.setPriorityFromTags(this, this._spanContext.getTags())
    }

    if (tagsUpdateCh.hasSubscribers) {
      tagsUpdateCh.publish(this)
    }

    return this
  }

  addTags (keyValueMap) {
    // v6 hot path: `Object.assign` straight onto the live tag map. The
    // string and array shapes never appeared in the public TypeScript
    // surface, and no internal v6 caller passes one (see MIGRATING.md).
    // v5 still accepts both via `tagger.add` for `config.tags` /
    // `options.tags` callers that pass `'key:val,key:val'` strings.
    const tags = this._spanContext.getTags()
    let mayChangeSamplingPriority

    if (keyValueMap !== null && typeof keyValueMap === 'object' && !Array.isArray(keyValueMap)) {
      Object.assign(tags, keyValueMap)
      mayChangeSamplingPriority =
        keyValueMap[MANUAL_KEEP] !== undefined ||
        keyValueMap[MANUAL_DROP] !== undefined ||
        keyValueMap[SAMPLING_PRIORITY] !== undefined
    } else {
      /* istanbul ignore if: v5 fallback, master ships 6.0.0-pre */
      if (DD_MAJOR < 6 && (typeof keyValueMap === 'string' || Array.isArray(keyValueMap))) {
        const samplingTags = {}
        tagger.add(samplingTags, keyValueMap)
        Object.assign(tags, samplingTags)
        mayChangeSamplingPriority =
          samplingTags[MANUAL_KEEP] !== undefined ||
          samplingTags[MANUAL_DROP] !== undefined ||
          samplingTags[SAMPLING_PRIORITY] !== undefined
      } else {
        return this
      }
    }

    if (mayChangeSamplingPriority) {
      this._prioritySampler.setPriorityFromTags(this, tags)
    }

    if (tagsUpdateCh.hasSubscribers) {
      tagsUpdateCh.publish(this)
    }

    return this
  }

  log () {
    return this
  }

  logEvent () {}

  addLink (link, attrs) {
    // v5 still accepts the legacy `addLink(spanContext, attrs)` shape; v6 only takes
    // `addLink({ context, attributes })`.
    if (DD_MAJOR < 6 && link instanceof SpanContext) {
      link = { context: link, attributes: attrs ?? {} }
    }

    const { context, attributes } = link

    this._links.push({
      context: context._ddContext ?? context,
      attributes: this._sanitizeAttributes(attributes),
    })
  }

  addLinks (links) {
    for (const link of links) {
      this.addLink(link)
    }
    return this
  }

  addSpanPointer (ptrKind, ptrDir, ptrHash) {
    const zeroContext = new SpanContext({
      traceId: id('0'),
      spanId: id('0'),
    })
    const attributes = {
      'ptr.kind': ptrKind,
      'ptr.dir': ptrDir,
      'ptr.hash': ptrHash,
      'link.kind': 'span-pointer',
    }
    this.addLink({ context: zeroContext, attributes })
  }

  addEvent (name, attributesOrStartTime, startTime) {
    const event = { name }
    if (attributesOrStartTime) {
      if (typeof attributesOrStartTime === 'object') {
        event.attributes = this._sanitizeEventAttributes(attributesOrStartTime)
      } else {
        startTime = attributesOrStartTime
      }
    }
    event.startTime = startTime || this._getTime()
    this._events.push(event)
  }

  /**
   * @param {RecordedException} exception
   * @param {Record<string, SpanEventAttributeValue>} [attributes]
   */
  recordException (exception, attributes) {
    const { message, stack } = exception
    const eventAttributes = { ...attributes }
    eventAttributes['exception.message'] ??= message

    if (eventAttributes['exception.type'] == null) {
      const type = getErrorType(exception)
      if (typeof type === 'string') {
        eventAttributes['exception.type'] = type
      }
    }
    if (typeof stack === 'string') {
      eventAttributes['exception.stacktrace'] ??= stack
    }

    this.addEvent('exception', eventAttributes)
  }

  finish (finishTime) {
    if (this._duration !== undefined) {
      return
    }

    if (this.#parentTracer._config.DD_TRACE_EXPERIMENTAL_STATE_TRACKING && !this._spanContext.getTag('service.name')) {
      log.error('Finishing invalid span: %s', this)
    }

    getIntegrationCounter('spans_finished', this._integrationName).inc()
    this._spanContext.setTag('_dd.integration', this._integrationName)

    resolveServiceSource(this, this.#parentTracer._service)

    if (this.#parentTracer._config.DD_TRACE_EXPERIMENTAL_SPAN_COUNTS && finishedRegistry) {
      runtimeMetrics.decrement('runtime.node.spans.unfinished')
      runtimeMetrics.decrement('runtime.node.spans.unfinished.by.name', `span_name:${this._name}`)
      runtimeMetrics.increment('runtime.node.spans.finished')
      runtimeMetrics.increment('runtime.node.spans.finished.by.name', `span_name:${this._name}`)

      runtimeMetrics.decrement('runtime.node.spans.open') // unfinished for real
      runtimeMetrics.decrement('runtime.node.spans.open.by.name', `span_name:${this._name}`)

      unfinishedRegistry.unregister(this)
      finishedRegistry.register(this, this._name)
    }

    // Dominant call site is `span.finish()` with no argument; skip the
    // `Number.parseFloat` round-trip for the undefined case.
    finishTime = finishTime === undefined
      ? this._getTime()
      : (Number.parseFloat(finishTime) || this._getTime())

    this._duration = finishTime - this._startTime
    this._spanContext._trace.finished.push(this)
    this._spanContext._isFinished = true
    // A finish subscriber can flush this trace by finishing a child.
    this._processor.spanMetricsLifecycle?.finish(this._spanContext)
    finishCh.publish(this)
    this._processor.process(this)
  }

  /**
   * @param {Record<string, unknown>} [attributes]
   * @returns {Record<string, string> | undefined} `undefined` when nothing
   * survives, so `extractSpanLinks` omits the slot without an emptiness probe.
   */
  _sanitizeAttributes (attributes = {}) {
    let out
    for (const key of Object.keys(attributes)) {
      out = addArrayOrScalarAttribute(out, key, attributes[key])
    }
    return out
  }

  /**
   * @param {Record<string, unknown>} [attributes]
   * @returns {Record<string, unknown> | undefined} `undefined` when nothing
   * survives, so the encoders skip the slot without an emptiness probe.
   */
  _sanitizeEventAttributes (attributes = {}) {
    let sanitizedAttributes

    for (const key of Object.keys(attributes)) {
      const value = attributes[key]
      if (Array.isArray(value)) {
        const newArray = []
        for (const subvalue of value) {
          if (ALLOWED.has(typeof subvalue)) {
            newArray.push(subvalue)
          } else {
            log.warn('Dropping span event attribute. It is not of an allowed type')
          }
        }
        sanitizedAttributes ??= {}
        sanitizedAttributes[key] = newArray
      } else if (ALLOWED.has(typeof value)) {
        sanitizedAttributes ??= {}
        sanitizedAttributes[key] = value
      } else {
        log.warn('Dropping span event attribute. It is not of an allowed type')
      }
    }
    return sanitizedAttributes
  }

  _createContext (parent, fields) {
    let spanContext
    let startTime

    let baggage
    const propagationBehavior = this.#parentTracer._config.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT
    if (parent && parent._isRemote && propagationBehavior !== 'continue') {
      baggage = parent._baggageItems
      parent = null
    }

    if (fields.context) {
      spanContext = fields.context
      if (!spanContext._trace.startTime) {
        startTime = dateNow()
      }
    } else if (parent) {
      if (parent._isRemote) {
        segmentsContinuedCounter ??= tracerMetrics.count('trace_segments_created', ['new_continued:continued'])
        segmentsContinuedCounter.inc()
      }
      spanContext = new SpanContext({
        traceId: parent._traceId,
        spanId: id(),
        parentId: parent._spanId,
        sampling: parent._sampling,
        baggageItems: { ...parent._baggageItems },
        trace: parent._trace,
        tracestate: parent._tracestate,
      })

      if (!spanContext._trace.startTime) {
        startTime = dateNow()
      }
    } else {
      segmentsNewCounter ??= tracerMetrics.count('trace_segments_created', ['new_continued:new'])
      segmentsNewCounter.inc()
      const spanId = id()
      startTime = dateNow()
      spanContext = new SpanContext({
        traceId: spanId,
        spanId,
      })
      spanContext._trace.startTime = startTime

      if (fields.traceId128BitGenerationEnabled) {
        spanContext._trace.tags['_dd.p.tid'] = Math.floor(startTime / 1000).toString(16)
          .padStart(8, '0')
          .padEnd(16, '0')
      }

      if (propagationBehavior === 'restart') {
        spanContext._baggageItems = baggage ?? {}
      }
    }

    spanContext._trace.ticks ||= now()
    if (startTime) {
      spanContext._trace.startTime = startTime
    }
    // SpanContext was NOT propagated from a remote parent
    spanContext._isRemote = false

    return spanContext
  }

  _getTime () {
    const { startTime, ticks } = this._spanContext._trace

    return startTime + now() - ticks
  }
}

function createRegistry (type) {
  return new global.FinalizationRegistry(name => {
    runtimeMetrics.decrement(`runtime.node.spans.${type}`)
    runtimeMetrics.decrement(`runtime.node.spans.${type}.by.name`, [`span_name:${name}`])
  })
}

function isSamplingPriorityTag (key) {
  return key === MANUAL_KEEP || key === MANUAL_DROP || key === SAMPLING_PRIORITY
}

module.exports = DatadogSpan
