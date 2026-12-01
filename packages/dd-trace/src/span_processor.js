'use strict'

const { channel } = require('dc-polyfill')

const { AUTO_KEEP, AUTO_REJECT } = require('../../../ext/priority')
const log = require('./log')
const { usesOtlpTraceExporter } = require('./exporter')
const spanFormat = require('./span_format')
const SpanSampler = require('./span_sampler')
const GitMetadataTagger = require('./git_metadata_tagger')
const processTags = require('./process-tags')
const { applyHttpOtelSemantics } = require('./plugins/util/http-otel-semantics')
const TraceState = require('./opentracing/propagation/tracestate')
const { APM_TRACING_ENABLED_KEY, SDK_OTLP_EXPORT_KEY, TOP_LEVEL_KEY } = require('./constants')

const traceSampledCh = channel('dd-trace:trace:sampled')

const startedSpans = new WeakSet()
const finishedSpans = new WeakSet()
const servicesByTrace = new WeakMap()

let partialFlushOnFinishKey
let otelSampling

/** @param {import('./opentracing/span_context')} context */
function serializeOtlpTraceState (context) {
  const traceState = context._tracestate?.clone() ?? new TraceState()
  otelSampling ??= require('./otel-sampling')
  otelSampling.updateOtelTraceState(context, traceState)
  return traceState.toString()
}

class SpanProcessor {
  #exportOtlpTraces
  #trackServiceBoundaries = false

  /**
   * @readonly
   * @type {import('./opentelemetry/startup-config').InitializedExporter | undefined}
   */
  #spanMetricsStartupConfig

  constructor (exporter, prioritySampler, config, otlpStatsExporter) {
    this._exporter = exporter
    this._prioritySampler = prioritySampler
    this._config = config
    this._killAll = false
    this.#exportOtlpTraces = usesOtlpTraceExporter(config)

    if (config.stats?.DD_TRACE_STATS_COMPUTATION_ENABLED &&
        !config.appsec?.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED) {
      const { SpanStatsProcessor } = require('./span_stats')
      this._stats = new SpanStatsProcessor(config, otlpStatsExporter)
      if (otlpStatsExporter) {
        this.#trackServiceBoundaries = true
        this.#spanMetricsStartupConfig = {
          protocol: otlpStatsExporter.protocol,
          resourceAttributes: otlpStatsExporter.getStartupResourceAttributes(),
        }
      }
    }

    this._spanSampler = new SpanSampler(config.sampler)
    this._gitMetadataTagger = new GitMetadataTagger(config)

    this._processTags = config.DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED
      ? processTags.serialized
      : false
  }

  /**
   * Returns the OTLP span-metrics configuration accepted during initialization, if active.
   * @returns {import('./opentelemetry/startup-config').InitializedExporter | undefined}
   */
  getSpanMetricsStartupConfig () {
    return this.#spanMetricsStartupConfig
  }

  sample (span) {
    const spanContext = span.context()
    this._prioritySampler.sample(spanContext)
    if (!this.#isDiscarded(spanContext)) {
      this._spanSampler.sample(spanContext)
    }
  }

  /**
   * A rule's reject decision can later be overridden (e.g. a product force-keeping the trace via
   * `PrioritySampler.keepTrace()`), so `discard` only applies while the priority is still a reject.
   *
   * @param {import('./opentracing/span_context')} spanContext
   */
  #isDiscarded (spanContext) {
    return spanContext._sampling.discard && spanContext._sampling.priority <= AUTO_REJECT
  }

  /** @param {import('./opentracing/span')} span */
  static requestPartialFlushOnFinish (span) {
    partialFlushOnFinishKey ??= Symbol('partialFlushOnFinish')
    span.context()[partialFlushOnFinishKey] = true
  }

  process (span, flushPartial = false) {
    const spanContext = span.context()
    const active = []
    const formatted = []
    const trace = spanContext._trace
    const { flushMinSpans, DD_TRACE_ENABLED } = this._config
    const { started, finished } = trace

    if (trace.record === false) return
    if (DD_TRACE_ENABLED === false) {
      this._erase(trace, active)
      return
    }
    if (started.length === finished.length || finished.length >= flushMinSpans || flushPartial) {
      this.sample(span)
      this._gitMetadataTagger.tagGitMetadata(spanContext)

      const discard = this.#isDiscarded(spanContext)
      const willExport = !discard && trace.isRecording !== false

      if (traceSampledCh.hasSubscribers) {
        traceSampledCh.publish({
          spans: finished,
          willExport,
        })
      }

      let isFirstSpanInChunk = true
      const stampApmDisabled = this._config.apmTracingEnabled === false
      const exportOtlpTraces = this.#exportOtlpTraces && !(spanContext._sampling.priority < AUTO_KEEP)
      let traceState
      let serviceBySpanId
      if (this.#trackServiceBoundaries) {
        serviceBySpanId = servicesByTrace.get(trace)
        if (!serviceBySpanId) {
          serviceBySpanId = new WeakMap()
          servicesByTrace.set(trace, serviceBySpanId)
        }
        for (const span of started) {
          const context = span.context()
          if (context._spanId !== undefined) {
            serviceBySpanId.set(context._spanId, context.getTag('service.name'))
          }
        }
      }

      for (const span of started) {
        if (span._duration === undefined) {
          active.push(span)
        } else if (!discard) {
          const formattedSpan = spanFormat(span, isFirstSpanInChunk, this._processTags)
          if (serviceBySpanId) {
            const context = span.context()
            const parentId = context._parentId
            const service = context.getTag('service.name')
            const parentService = serviceBySpanId.get(parentId)
            if (parentId && (!serviceBySpanId.has(parentId) ||
              (service !== undefined && parentService !== undefined && service !== parentService))) {
              formattedSpan.metrics[TOP_LEVEL_KEY] = 1
            }
          }
          if (exportOtlpTraces) {
            traceState ??= serializeOtlpTraceState(spanContext)
            formattedSpan.trace_state = traceState
          }
          if (stampApmDisabled) {
            formattedSpan.metrics[APM_TRACING_ENABLED_KEY] = 0
          }
          // Stamped after formatting so a span tag with the same key can't override it.
          if (isFirstSpanInChunk && !this.#exportOtlpTraces) {
            formattedSpan.meta[SDK_OTLP_EXPORT_KEY] = 'false'
          }
          isFirstSpanInChunk = false
          if (this._config.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
            applyHttpOtelSemantics(formattedSpan)
          }
          // Trace metrics must aggregate the same names and attributes the OTLP exporter emits.
          this._stats?.onSpanFinished(formattedSpan)
          formatted.push(formattedSpan)
        }
      }

      if (willExport && formatted.length !== 0) {
        this._exporter.export(formatted)
      }

      this._erase(trace, active)
    } else if (partialFlushOnFinishKey !== undefined && spanContext[partialFlushOnFinishKey] === true) {
      queueMicrotask(() => {
        if (trace.finished === finished) {
          this.process(span, true)
        }
      })
    }

    if (this._killAll) {
      for (const startedSpan of started) {
        if (!startedSpan._finished) {
          startedSpan.finish()
        }
      }
    }
  }

  killAll () {
    this._killAll = true
  }

  _erase (trace, active) {
    if (this._config.DD_TRACE_EXPERIMENTAL_STATE_TRACKING) {
      const started = new Set()
      const startedIds = new Set()
      const finished = new Set()
      const finishedIds = new Set()

      for (const span of trace.finished) {
        const context = span.context()
        const id = context.toSpanId()

        if (finished.has(span)) {
          log.error('Span was already finished in the same trace: %s', span)
        } else {
          finished.add(span)

          if (finishedIds.has(id)) {
            log.error('Another span with the same ID was already finished in the same trace: %s', span)
          } else {
            finishedIds.add(id)
          }

          if (context._trace !== trace) {
            log.error('A span was finished in the wrong trace: %s', span)
          }

          if (finishedSpans.has(span)) {
            log.error('Span was already finished in a different trace: %s', span)
          } else {
            finishedSpans.add(span)
          }
        }
      }

      for (const span of trace.started) {
        const context = span.context()
        const id = context.toSpanId()

        if (started.has(span)) {
          log.error('Span was already started in the same trace: %s', span)
        } else {
          started.add(span)

          if (startedIds.has(id)) {
            log.error('Another span with the same ID was already started in the same trace: %s', span)
          } else {
            startedIds.add(id)
          }

          if (context._trace !== trace) {
            log.error('A span was started in the wrong trace: %s', span)
          }

          if (startedSpans.has(span)) {
            log.error('Span was already started in a different trace: %s', span)
          } else {
            startedSpans.add(span)
          }
        }

        if (!finished.has(span)) {
          log.error('Span started in one trace but was finished in another trace: %s', span)
        }
      }

      for (const span of trace.finished) {
        if (!started.has(span)) {
          log.error('Span finished in one trace but was started in another trace: %s', span)
        }
      }
    }

    trace.started = active
    trace.finished = []
  }
}

module.exports = SpanProcessor
