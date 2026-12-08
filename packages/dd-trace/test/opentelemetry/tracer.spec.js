'use strict'

const assert = require('node:assert/strict')
const { performance } = require('perf_hooks')

const { describe, it } = require('mocha')
const sinon = require('sinon')
const api = require('@opentelemetry/api')

const { hrTime, timeInputToHrTime } = require('../../../../vendor/dist/@opentelemetry/core')
const { AUTO_KEEP, AUTO_REJECT, USER_KEEP, USER_REJECT } = require('../../../../ext/priority')
const { MANUAL_DROP } = require('../../../../ext/tags')
const { storage } = require('../../../datadog-core')
require('../setup/core')
require('../../').init()
const {
  SAMPLING_MECHANISM_APPSEC,
  SAMPLING_MECHANISM_AI_GUARD,
  TOP_LEVEL_KEY,
} = require('../../src/constants')
const TracerProvider = require('../../src/opentelemetry/tracer_provider')
const Tracer = require('../../src/opentelemetry/tracer')
const Span = require('../../src/opentelemetry/span')
const NoopTracer = require('../../src/noop/tracer')
const DatadogSpan = require('../../src/opentracing/span')
const DatadogTracer = require('../../src/opentracing/tracer')
const tracer = require('../../')
const { getConfigFresh } = require('../helpers/config')

function isChildOf (child, parent) {
  const parentContext = parent.context()
  const childContext = child.context()

  assert.strictEqual(childContext.toTraceId(), parentContext.toTraceId())
  assert.notStrictEqual(childContext.toSpanId(), parentContext.toSpanId())
  assert.deepStrictEqual(childContext._parentId, parentContext._spanId)
}

describe('OTel Tracer', () => {
  it('exports service-entry metrics for bridge spans with local parents', () => {
    const config = getConfigFresh({ service: 'web', flushMinSpans: 1 })
    config.OTEL_TRACES_SPAN_METRICS_ENABLED = true
    config.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = 'http/json'
    config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
    const datadogTracer = new DatadogTracer(config)
    const exportTrace = sinon.stub(datadogTracer._exporter, 'export')
    const stats = datadogTracer._processor._stats
    clearInterval(stats.timer)
    const sendPayload = sinon.stub(stats.otlpExporter, 'sendPayload').callsFake((payload, done) => done({ code: 0 }))
    const otelTracer = new TracerProvider().getTracer('service-entry-test')
    const originalTracer = tracer._tracer
    tracer._tracer = datadogTracer
    try {
      const parent = otelTracer.startSpan('parent')
      const context = api.trace.setSpan(api.ROOT_CONTEXT, parent)
      otelTracer.startSpan('internal', {}, context).end()
      parent.end()
      otelTracer.startSpan('entry', { attributes: { 'service.name': 'db' } }, context).end()
    } finally {
      tracer._tracer = originalTracer
    }

    const entry = exportTrace.lastCall.args[0][0]
    assert.strictEqual(entry.metrics[TOP_LEVEL_KEY], undefined)
    stats.forceFlush()
    const metrics = JSON.parse(sendPayload.firstCall.args[0]).resourceMetrics
      .flatMap(resource => resource.scopeMetrics)
      .flatMap(scope => scope.metrics)
    const points = metrics.flatMap(metric => metric.histogram.dataPoints).map(point => {
      const attrs = Object.fromEntries(point.attributes.map(({ key, value }) => [key, Object.values(value)[0]]))
      return [attrs['datadog.operation.name'], attrs['datadog.span.top_level']]
    })
    assert.deepStrictEqual(points.sort(), [['entry', true], ['parent', true]])
  })

  it('should get resource', () => {
    const tracerProvider = new TracerProvider({
      resource: 'some resource',
    })

    const tracer = new Tracer({}, {}, tracerProvider)
    assert.strictEqual(tracer.resource, tracerProvider.resource)
  })

  it('should get active span processor', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.getActiveSpanProcessor = sinon.stub()

    const tracer = new Tracer({}, {}, tracerProvider)
    const processor = tracer.getActiveSpanProcessor()
    sinon.assert.calledOnce(tracerProvider.getActiveSpanProcessor)
    assert.strictEqual(processor, tracerProvider.getActiveSpanProcessor())
  })

  it('should create a span', () => {
    const tracerProvider = new TracerProvider()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    const span = otelTracer.startSpan('name')
    assert.ok(span instanceof Span)

    const ddSpan = span._ddSpan
    assert.ok(ddSpan instanceof DatadogSpan)
    assert.strictEqual(ddSpan._name, 'name')
  })

  it('should create a span with attributes (tags)', () => {
    const tracerProvider = new TracerProvider()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    const span = otelTracer.startSpan('name', {
      attributes: {
        foo: 'bar',
      },
    })

    const ddSpanContext = span._ddSpan.context()
    assert.strictEqual(ddSpanContext.getTag('foo'), 'bar')
  })

  it('returns a non-recording span when the inner tracer is the noop', () => {
    const originalTracer = tracer._tracer
    const originalInitialized = tracer._tracingInitialized
    tracer._tracer = new NoopTracer()
    tracer._tracingInitialized = false
    try {
      const otelTracer = new Tracer({}, {}, new TracerProvider())
      const span = otelTracer.startSpan('name', { attributes: { foo: 'bar' } })

      assert.strictEqual(span instanceof Span, false)
      assert.strictEqual(span.isRecording(), false)
      assert.ok(api.trace.isSpanContextValid(span.spanContext()))

      span.setAttribute('after', 'create')
      span.setAttributes({ baz: 'qux' })
      span.addEvent('event')
      span.recordException(new Error('oops'))
      span.end()
    } finally {
      tracer._tracer = originalTracer
      tracer._tracingInitialized = originalInitialized
    }
  })

  it('should pass through span kind', () => {
    const tracerProvider = new TracerProvider()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    const checks = [
      [undefined, api.SpanKind.INTERNAL], // Defaults to INTERNAL
      [api.SpanKind.INTERNAL, api.SpanKind.INTERNAL],
      [api.SpanKind.SERVER, api.SpanKind.SERVER],
      [api.SpanKind.CLIENT, api.SpanKind.CLIENT],
      [api.SpanKind.PRODUCER, api.SpanKind.PRODUCER],
      [api.SpanKind.CONSUMER, api.SpanKind.CONSUMER],
    ]

    for (const [input, output] of checks) {
      const span = otelTracer.startSpan('name', {
        kind: input,
      })

      assert.strictEqual(span.kind, output)
    }
  })

  it('should use given start time', () => {
    const tracerProvider = new TracerProvider()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    const hrnow = process.hrtime()
    const perfnow = performance.now()
    const datenow = Date.now()

    const checks = [
      // hrtime
      [hrnow, hrnow],
      // performance.now()
      [perfnow, hrTime(perfnow)],
      // Date.now()
      [datenow, timeInputToHrTime(datenow)],
    ]

    for (const [input, output] of checks) {
      const span = otelTracer.startSpan('name', {
        startTime: input,
      })
      assert.deepStrictEqual(span.startTime, output)
    }
  })

  it('should create an active span', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    otelTracer.startActiveSpan('name', (span) => {
      assert.ok(span instanceof Span)
      assert.strictEqual(span._ddSpan, storage('legacy').getStore()?.span)
    })
  })

  it('should auto-nest otel spans in dd spans', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    tracer.trace('dd-trace-sub', (ddSpan) => {
      const otelSpan = otelTracer.startSpan('name')
      isChildOf(otelSpan._ddSpan, ddSpan)
    })
  })

  it('should auto-nest dd spans in otel spans', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    otelTracer.startActiveSpan('name', (otelSpan) => {
      // NOTE: tracer.startSpan(...) does not use active context. Is this a bug?
      tracer.trace('dd-trace-sub', (ddSpan) => {
        isChildOf(ddSpan, otelSpan._ddSpan)
      })
    })
  })

  it('should auto-nest otel spans within other otel spans', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    otelTracer.startActiveSpan('name', (outer) => {
      const inner = otelTracer.startSpan('name')
      isChildOf(inner._ddSpan, outer._ddSpan)
    })
  })

  it('should make manual root span', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)

    otelTracer.startActiveSpan('name', (outer) => {
      const inner = otelTracer.startSpan('name', {
        root: true,
      })

      const parentContext = outer._ddSpan.context()
      const childContext = inner._ddSpan.context()

      assert.notStrictEqual(childContext.toTraceId(), parentContext.toTraceId())
      assert.notDeepStrictEqual(childContext._parentId, parentContext._spanId)
    })
  })

  it('test otel context span parenting', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)
    otelTracer.startActiveSpan('otel-root', async (root) => {
      await new Promise(resolve => setTimeout(resolve, 200))
      otelTracer.startActiveSpan('otel-parent1', async (parent1) => {
        isChildOf(parent1._ddSpan, root._ddSpan)
        await new Promise(resolve => setTimeout(resolve, 400))
        otelTracer.startActiveSpan('otel-child1', async (child) => {
          isChildOf(child._ddSpan, parent1._ddSpan)
          await new Promise(resolve => setTimeout(resolve, 600))
        })
      })
      const orphan1 = otelTracer.startSpan('orphan1')
      isChildOf(orphan1._ddSpan, root._ddSpan)
      const ctx = api.trace.setSpan(api.context.active(), root)

      otelTracer.startActiveSpan('otel-parent2', ctx, async (parent2) => {
        isChildOf(parent2._ddSpan, root._ddSpan)
        await new Promise(resolve => setTimeout(resolve, 400))
        const ctx = api.trace.setSpan(api.context.active(), root)
        otelTracer.startActiveSpan('otel-child2', ctx, async (child) => {
          isChildOf(child._ddSpan, parent2._ddSpan)
          await new Promise(resolve => setTimeout(resolve, 600))
        })
      })
      orphan1.end()
    })
  })

  it('reflects the sampling decision in traceFlags before the span ends', () => {
    const otelTracer = new Tracer({}, {}, new TracerProvider())

    const span = otelTracer.startSpan('name')
    try {
      assert.strictEqual(span.spanContext().traceFlags, 1)
    } finally {
      span.end()
    }
  })

  describe('_convertOtelContextToDatadog (traceparent/tracestate extraction)', () => {
    const TRACE_ID = '0123456789abcdef0123456789abcdef'
    const SPAN_ID = '0123456789abcdef'

    /**
     * @param {number} traceFlag
     * @param {string|null} tracestate
     */
    function convert (traceFlag, tracestate) {
      const otelTracer = new Tracer({}, {}, new TracerProvider())
      return otelTracer._convertOtelContextToDatadog(
        TRACE_ID,
        SPAN_ID,
        traceFlag,
        tracestate ? { traceparent: tracestate } : null
      )
    }

    for (const [name, ot, expected] of [
      ['valid fields', 'rv:1234567890abcd;th:8;extra:value', 'rv:1234567890abcd;th:8;extra:value'],
      ['invalid fields', 'rv:not-hex;th:not-hex', undefined],
      ['invalid random value', 'rv:not-hex;th:8;extra:value', 'th:8;extra:value'],
      ['invalid threshold', 'rv:1234567890abcd;th:not-hex', 'rv:1234567890abcd'],
      ['threshold only', 'th:8', 'th:8'],
      ['random value only', 'rv:1234567890abcd', 'rv:1234567890abcd'],
      ['unknown fields', 'extra:value', 'extra:value'],
      ['maximum-length member', `th:8;extra:${'x'.repeat(245)}`, `th:8;extra:${'x'.repeat(245)}`],
    ]) {
      for (const traceFlags of [api.TraceFlags.NONE, api.TraceFlags.SAMPLED]) {
        it(`normalizes ${name} from a standard OTel parent with flags ${traceFlags}`, () => {
          const otelTracer = new Tracer({}, {}, new TracerProvider())
          const input = `vendor=value,ot=${ot}`
          const traceState = api.createTraceState(input)
          const parentContext = api.trace.setSpanContext(api.ROOT_CONTEXT, {
            traceId: TRACE_ID,
            spanId: SPAN_ID,
            traceFlags,
            traceState,
            isRemote: true,
          })
          const span = otelTracer.startSpan('name', {}, parentContext)

          try {
            const childContext = span.spanContext()
            assert.strictEqual(childContext.traceState.get('ot'), expected)
            assert.strictEqual(childContext.traceState.get('vendor'), 'value')
            assert.strictEqual(childContext.traceFlags, traceFlags)
            assert.strictEqual(traceState.serialize(), input)

            const carrier = {}
            tracer.inject(span._ddSpan, 'text_map', carrier)
            assert.strictEqual(api.createTraceState(carrier.tracestate).get('ot'), expected)
          } finally {
            span.end()
          }
        })
      }
    }

    it('writes sampling priority onto the wrapped Datadog context', () => {
      const spanContext = convert(1, 'other=bleh,dd=s:2;o:synthetics;t.dm:-4')
      assert.strictEqual(spanContext._ddContext._sampling.priority, USER_KEEP)
      assert.strictEqual(spanContext._ddContext._trace.origin, 'synthetics')
      assert.strictEqual(spanContext.traceFlags, 1)
    })

    it('keeps unrelated Datadog tracestate fields out of span and trace tags', () => {
      const spanContext = convert(
        1,
        'dd=s:2;p:76543210fedcba98;o:synthetics;t.dm:-4;t.foo:bar~baz;t.tid:0123456789abcdef'
      )

      assert.deepStrictEqual(spanContext._ddContext.getTags(), {})
      assert.deepStrictEqual(spanContext._ddContext._trace.tags, {})
      assert.strictEqual(
        spanContext._ddContext._tracestate.get('dd'),
        's:2;p:76543210fedcba98;o:synthetics;t.dm:-4;t.foo:bar~baz;t.tid:0123456789abcdef'
      )
    })

    for (const [name, mechanism, setManualDrop] of [
      ['single attributes', SAMPLING_MECHANISM_APPSEC, span => span.setAttribute(MANUAL_DROP, true)],
      ['batch attributes', SAMPLING_MECHANISM_AI_GUARD, span => span.setAttributes({ [MANUAL_DROP]: true })],
    ]) {
      it(`preserves an inherited product force-keep before ${name}`, () => {
        const otelTracer = new Tracer({}, {}, new TracerProvider())
        const parent = api.trace.wrapSpanContext({
          traceId: TRACE_ID,
          spanId: SPAN_ID,
          traceFlags: api.TraceFlags.SAMPLED,
          traceState: api.createTraceState(`dd=s:2;t.dm:-${mechanism}`),
          isRemote: true,
        })
        const parentContext = api.trace.setSpan(api.context.active(), parent)
        const span = otelTracer.startSpan('name', {}, parentContext)

        setManualDrop(span)

        assert.strictEqual(span._ddSpan.context()._sampling.priority, USER_KEEP)
        assert.strictEqual(span._ddSpan.context()._sampling.mechanism, mechanism)
        span.end()
      })
    }

    it('preserves the existing _trace.started/finished/tags when writing origin', () => {
      const spanContext = convert(1, 'other=bleh,dd=s:1;o:foo')
      assert.deepStrictEqual(spanContext._ddContext._trace.started, [])
      assert.deepStrictEqual(spanContext._ddContext._trace.finished, [])
      assert.deepStrictEqual(spanContext._ddContext._trace.tags, {})
      assert.strictEqual(spanContext._ddContext._trace.origin, 'foo')
    })

    it('reconciles trace flags, Datadog priority, and RUM origin', () => {
      const cases = [
        [0, null, AUTO_REJECT],
        [1, null, AUTO_KEEP],
        [0, 'other=bleh,dd=o:foo;t.dm:-4', AUTO_REJECT],
        [1, 'other=bleh,dd=o:foo;t.dm:-4', AUTO_KEEP],
        [0, 'dd=s:-1', USER_REJECT],
        [1, 'dd=s:2', USER_KEEP],
        [0, 'dd=s:2', AUTO_REJECT],
        [1, 'dd=s:-1', AUTO_KEEP],
        [0, 'dd=o:rum', AUTO_KEEP],
        [1, 'dd=o:rum', AUTO_KEEP],
        [0, 'dd=s:0;o:rum', AUTO_REJECT],
        [1, 'dd=s:0;o:rum', AUTO_KEEP],
      ]

      for (const [traceFlag, tracestate, expected] of cases) {
        const spanContext = convert(traceFlag, tracestate)
        assert.strictEqual(spanContext._ddContext._sampling.priority, expected)
      }
    })
  })

  it('test otel context mixed span parenting', () => {
    const tracerProvider = new TracerProvider()
    tracerProvider.register()
    const otelTracer = new Tracer({}, {}, tracerProvider)
    otelTracer.startActiveSpan('otel-top-level', async (root) => {
      tracer.trace('ddtrace-top-level', async (ddSpan) => {
        isChildOf(ddSpan, root._ddSpan)
        await new Promise(resolve => setTimeout(resolve, 200))
        tracer.trace('ddtrace-child', async (ddSpanChild) => {
          isChildOf(ddSpanChild, ddSpan)
          await new Promise(resolve => setTimeout(resolve, 400))
        })

        otelTracer.startActiveSpan('otel-child', async (otelSpan) => {
          isChildOf(otelSpan._ddSpan, ddSpan)
          await new Promise(resolve => setTimeout(resolve, 200))
          tracer.trace('ddtrace-grandchild', async (ddSpanGrandchild) => {
            isChildOf(ddSpanGrandchild, otelSpan._ddSpan)
            otelTracer.startActiveSpan('otel-grandchild', async (otelGrandchild) => {
              isChildOf(otelGrandchild._ddSpan, ddSpanGrandchild)
              await new Promise(resolve => setTimeout(resolve, 200))
            })
          })
        })
      })
    })
  })
})
