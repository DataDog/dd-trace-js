'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { inspect } = require('node:util')

const { before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('./setup/core')

const { AUTO_REJECT, USER_KEEP, USER_REJECT } = require('../../../ext/priority')
const { MANUAL_KEEP, MEASURED } = require('../../../ext/tags')
const { APM_TRACING_ENABLED_KEY, SDK_OTLP_EXPORT_KEY, TOP_LEVEL_KEY } = require('../src/constants')
const { MAX_META_VALUE_LENGTH } = require('../src/encode/tags-processors')
const Tracer = require('../src/opentracing/tracer')
const TraceState = require('../src/opentracing/propagation/tracestate')
const { getConfigFresh } = require('./helpers/config')

describe('SpanProcessor', () => {
  let prioritySampler
  let processor
  let SpanProcessor
  let activeSpan
  let finishedSpan
  let trace
  let exporter
  let tracer
  let spanFormat
  let config
  let SpanSampler
  let SpanStatsProcessor
  let updateOtelTraceState
  let sample

  before(() => {
    require('../src/process-tags').initialize()
  })

  beforeEach(() => {
    tracer = {}
    trace = {
      started: [],
      finished: [],
    }

    let tags = {}
    const span = {
      tracer: sinon.stub().returns(tracer),
      context: sinon.stub().returns({
        _trace: trace,
        _sampling: {},
        getTags: () => tags,
        getTag: (key) => tags[key],
        setTag: (key, value) => { tags[key] = value },
        hasTag: (key) => key in tags,
        clearTags: () => { tags = Object.create(null) },
      }),
    }

    activeSpan = { ...span }
    finishedSpan = { ...span, _duration: 100 }

    exporter = {
      export: sinon.stub(),
    }
    prioritySampler = {
      sample: sinon.stub(),
    }
    config = {
      flush: { DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 3 },
      stats: {
        DD_TRACE_STATS_COMPUTATION_ENABLED: false,
      },
      appsec: {},
      tracing: {},
    }
    spanFormat = sinon.stub().callsFake(() => ({ formatted: true, meta: {} }))
    updateOtelTraceState = sinon.stub().callsFake((context, traceState) => {
      traceState.set('ot', 'rv:ef284ace7a91e1;th:e6666666666668')
    })

    sample = sinon.stub()
    SpanSampler = sinon.stub().returns({
      sample,
    })
    SpanStatsProcessor = sinon.stub()

    SpanProcessor = proxyquire('../src/span_processor', {
      './span_format': spanFormat,
      './span_sampler': SpanSampler,
      './span_stats': { SpanStatsProcessor },
      './otel-sampling': { updateOtelTraceState },
    })
    processor = new SpanProcessor(exporter, prioritySampler, config)
  })

  it('should configure span stats when enabled outside standalone AppSec', () => {
    const resourceAttributes = { 'service.name': 'stats-service' }
    const otlpStatsExporter = { protocol: 'http/protobuf', getStartupResourceAttributes: () => resourceAttributes }
    const stats = {}
    config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
    config.appsec.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = false
    SpanStatsProcessor.returns(stats)

    const processor = new SpanProcessor(exporter, prioritySampler, config, otlpStatsExporter)

    sinon.assert.calledOnceWithExactly(SpanStatsProcessor, config, otlpStatsExporter)
    assert.strictEqual(processor._stats, stats)
    assert.deepEqual(processor.getSpanMetricsStartupConfig(), { protocol: 'http/protobuf', resourceAttributes })
  })

  it('should not configure span stats in standalone AppSec', () => {
    config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
    config.appsec.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = true

    const processor = new SpanProcessor(exporter, prioritySampler, config)

    sinon.assert.notCalled(SpanStatsProcessor)
    assert.strictEqual(processor._stats, undefined)
  })

  for (const [statsEnabled, standalone] of [[false, false], [true, true]]) {
    it(`omits span-metrics startup configuration when stats=${statsEnabled} and standalone=${standalone}`, () => {
      config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = statsEnabled
      config.appsec.DD_EXPERIMENTAL_APPSEC_STANDALONE_ENABLED = standalone

      const processor = new SpanProcessor(exporter, prioritySampler, config, { protocol: 'http/json' })

      assert.strictEqual(processor._stats, undefined)
      sinon.assert.notCalled(SpanStatsProcessor)
      assert.strictEqual(processor.getSpanMetricsStartupConfig(), undefined)
    })
  }

  it('should generate sampling priority', () => {
    processor.process(finishedSpan)

    sinon.assert.calledWith(prioritySampler.sample, finishedSpan.context())
  })

  it('should generate sampling priority when sampling manually', () => {
    processor.sample(finishedSpan)

    sinon.assert.calledWith(prioritySampler.sample, finishedSpan.context())
  })

  it('should span sample when the trace is not marked for discard', () => {
    processor.sample(finishedSpan)

    sinon.assert.calledWith(sample, finishedSpan.context())
  })

  it('should skip span sampling when the priority sampler marks the trace for discard', () => {
    prioritySampler.sample = sinon.stub().callsFake((context) => {
      context._sampling.discard = true
      context._sampling.priority = AUTO_REJECT
    })

    processor.sample(finishedSpan)

    sinon.assert.calledWith(prioritySampler.sample, finishedSpan.context())
    sinon.assert.notCalled(sample)
  })

  it('should still span sample when discard was set but the priority was later force-kept', () => {
    // e.g. a product forcing the trace to be kept via PrioritySampler.keepTrace() after a
    // sampling rule already rejected it and flagged it for discard.
    finishedSpan.context()._sampling.discard = true
    finishedSpan.context()._sampling.priority = AUTO_REJECT
    finishedSpan.context()._sampling.priority = USER_KEEP

    processor.sample(finishedSpan)

    sinon.assert.calledWith(sample, finishedSpan.context())
  })

  it('should erase the trace once finished', () => {
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]

    processor.process(finishedSpan)

    assert.ok('started' in trace)
    assert.deepStrictEqual(trace.started, [])
    assert.ok('finished' in trace)
    assert.deepStrictEqual(trace.finished, [])
    // _erase leaves per-span tag storage intact so callers that retain a
    // span ref after finish can still read tags.
    assert.deepStrictEqual(finishedSpan.context().getTags(), {})
  })

  it('should not flush a partial trace below the flushMinSpans threshold', () => {
    trace.started = [activeSpan, finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(finishedSpan)

    sinon.assert.notCalled(exporter.export)
    assert.deepStrictEqual(trace.started, [activeSpan, finishedSpan])
    assert.deepStrictEqual(trace.finished, [finishedSpan])
  })

  it('should skip unrecorded traces', () => {
    trace.record = false
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(activeSpan)

    sinon.assert.notCalled(exporter.export)
  })

  it('should export a partial trace with span count above configured threshold', () => {
    trace.started = [activeSpan, finishedSpan, finishedSpan, finishedSpan]
    trace.finished = [finishedSpan, finishedSpan, finishedSpan]
    processor.process(finishedSpan)

    sinon.assert.calledWith(exporter.export, [
      { formatted: true, meta: { [SDK_OTLP_EXPORT_KEY]: 'false' } },
      { formatted: true, meta: {} },
      { formatted: true, meta: {} },
    ])

    assert.ok('started' in trace)
    assert.deepStrictEqual(trace.started, [activeSpan])
    assert.ok('finished' in trace)
    assert.deepStrictEqual(trace.finished, [])
  })

  it('should drop the chunk without exporting or formatting when marked for discard', () => {
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    finishedSpan.context()._sampling.discard = true
    finishedSpan.context()._sampling.priority = AUTO_REJECT

    processor.process(finishedSpan)

    sinon.assert.notCalled(exporter.export)
    sinon.assert.notCalled(spanFormat)
    assert.deepStrictEqual(trace.started, [])
    assert.deepStrictEqual(trace.finished, [])
  })

  it('should not record span stats for a chunk marked for discard', () => {
    processor._stats = { onSpanFinished: sinon.stub() }
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    finishedSpan.context()._sampling.discard = true
    finishedSpan.context()._sampling.priority = AUTO_REJECT

    processor.process(finishedSpan)

    sinon.assert.notCalled(processor._stats.onSpanFinished)
  })

  it('should keep not-yet-finished spans active when a chunk is discarded', () => {
    trace.started = [activeSpan, finishedSpan, finishedSpan, finishedSpan]
    trace.finished = [finishedSpan, finishedSpan, finishedSpan]
    finishedSpan.context()._sampling.discard = true
    finishedSpan.context()._sampling.priority = AUTO_REJECT

    processor.process(finishedSpan)

    sinon.assert.notCalled(exporter.export)
    assert.deepStrictEqual(trace.started, [activeSpan])
    assert.deepStrictEqual(trace.finished, [])
  })

  it('should still export the chunk when discard was set but the priority was later force-kept', () => {
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    finishedSpan.context()._sampling.discard = true
    finishedSpan.context()._sampling.priority = USER_KEEP

    processor.process(finishedSpan)

    sinon.assert.calledWith(exporter.export, [{ formatted: true, meta: { [SDK_OTLP_EXPORT_KEY]: 'false' } }])
  })

  it('should configure span sampler correctly', () => {
    const config = {
      flush: { DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 3 },
      stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: false },
      tracing: { DD_APM_TRACING_ENABLED: true },
      appsec: {},
      sampling: {
        DD_TRACE_SAMPLE_RATE: 0,
        DD_SPAN_SAMPLING_RULES: [
          {
            service: 'foo',
            name: 'bar',
            sampleRate: 123,
            maxPerSecond: 456,
          },
        ],
      },
    }

    const processor = new SpanProcessor(exporter, prioritySampler, config)
    processor.process(finishedSpan)

    sinon.assert.calledWith(SpanSampler, config.sampling)
  })

  it('should erase the trace and stop execution when tracing=false', () => {
    const config = {
      DD_TRACE_ENABLED: false,
      flush: { DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 3 },
      stats: {
        DD_TRACE_STATS_COMPUTATION_ENABLED: false,
      },
      appsec: {},
      tracing: {},
    }

    const processor = new SpanProcessor(exporter, prioritySampler, config)
    trace.started = [activeSpan]
    trace.finished = [finishedSpan]

    processor.process(finishedSpan)

    assert.ok('started' in trace)
    assert.deepStrictEqual(trace.started, [])
    assert.ok('finished' in trace)
    assert.deepStrictEqual(trace.finished, [])
    assert.deepStrictEqual(finishedSpan.context().getTags(), {})
    sinon.assert.notCalled(exporter.export)
  })

  it('should call spanFormat every time a partial flush is triggered', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 1
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    trace.started = [activeSpan, finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(activeSpan)

    assert.ok('started' in trace)
    assert.deepStrictEqual(trace.started, [activeSpan])
    assert.ok('finished' in trace)
    assert.deepStrictEqual(trace.finished, [])
    assert.strictEqual(spanFormat.callCount, 1)
    sinon.assert.calledWith(spanFormat, finishedSpan, true)
  })

  it('should add span tags to first span in a chunk', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 2
    config.DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED = true
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    trace.started = [activeSpan, finishedSpan, finishedSpan, finishedSpan, finishedSpan]
    trace.finished = [finishedSpan, finishedSpan, finishedSpan, finishedSpan]
    processor.process(activeSpan)
    const tags = processor._processTags

    {
      let foundATag = false
      tags.split(',').forEach(tag => {
        const [key, value] = tag.split(':')
        if (key !== 'entrypoint.basedir') return
        // The exact basedir varies depending on the test runner location
        // (e.g. "test" in source tree vs "bin" when run via node_modules/.bin/mocha).
        assert.ok(
          typeof value === 'string' && value.length > 0,
          `entrypoint.basedir value: ${inspect(value)}`
        )
        foundATag = true
      })
      assert.ok(foundATag)
    }

    sinon.assert.calledWith(spanFormat.getCall(0), finishedSpan, true, processor._processTags)
    sinon.assert.calledWith(spanFormat.getCall(1), finishedSpan, false, processor._processTags)
    sinon.assert.calledWith(spanFormat.getCall(2), finishedSpan, false, processor._processTags)
    sinon.assert.calledWith(spanFormat.getCall(3), finishedSpan, false, processor._processTags)
  })

  it('should add the native export marker to the first span of each chunk', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 2
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    trace.started = [activeSpan, finishedSpan, finishedSpan]
    trace.finished = [finishedSpan, finishedSpan]
    processor.process(finishedSpan)

    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(finishedSpan)

    const [firstChunk] = exporter.export.firstCall.args
    const [secondChunk] = exporter.export.secondCall.args
    assert.strictEqual(firstChunk[0].meta[SDK_OTLP_EXPORT_KEY], 'false')
    assert.ok(!Object.hasOwn(firstChunk[1].meta, SDK_OTLP_EXPORT_KEY))
    assert.strictEqual(secondChunk[0].meta[SDK_OTLP_EXPORT_KEY], 'false')
  })

  it('should not let a span tag override the native export marker', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 1
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    const formattedSpan = { meta: { [SDK_OTLP_EXPORT_KEY]: 'true' } }
    spanFormat.returns(formattedSpan)
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(finishedSpan)

    assert.strictEqual(formattedSpan.meta[SDK_OTLP_EXPORT_KEY], 'false')
  })

  it('should not add the native export marker when traces are exported over OTLP', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 1
    config.OTEL_TRACES_EXPORTER = 'otlp'
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(finishedSpan)

    const [chunk] = exporter.export.firstCall.args
    assert.ok(!Object.hasOwn(chunk[0].meta, SDK_OTLP_EXPORT_KEY))
  })

  it('should add the native export marker when a native transport overrides OTLP', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 1
    config.OTEL_TRACES_EXPORTER = 'otlp'
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'electron'
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    processor.process(finishedSpan)

    const [chunk] = exporter.export.firstCall.args
    assert.strictEqual(chunk[0].meta[SDK_OTLP_EXPORT_KEY], 'false')
  })

  it('should add live tracestate to spans exported through OTLP', () => {
    config.OTEL_TRACES_EXPORTER = 'otlp'
    const formattedSpan = { meta: {}, metrics: {} }
    spanFormat.returns(formattedSpan)
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]
    const context = finishedSpan.context()
    context._tracestate = TraceState.fromString('dd=s:1,congo=value')
    const processor = new SpanProcessor(exporter, prioritySampler, config)

    processor.process(finishedSpan)

    assert.strictEqual(formattedSpan.trace_state, 'ot=rv:ef284ace7a91e1;th:e6666666666668,dd=s:1,congo=value')
    assert.strictEqual(context._tracestate.toString(), 'dd=s:1,congo=value')
    sinon.assert.calledOnceWithExactly(updateOtelTraceState, context, sinon.match.instanceOf(TraceState))
    sinon.assert.calledWith(exporter.export, [formattedSpan])
  })

  it('should not build tracestate for the Datadog exporter', () => {
    const formattedSpan = { meta: {}, metrics: {} }
    spanFormat.returns(formattedSpan)
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]

    processor.process(finishedSpan)

    assert.ok(!Object.hasOwn(formattedSpan, 'trace_state'))
    sinon.assert.notCalled(updateOtelTraceState)
  })

  for (const priority of [AUTO_REJECT, USER_REJECT]) {
    it(`should retain stats without building OTLP tracestate for priority ${priority}`, () => {
      config.OTEL_TRACES_EXPORTER = 'otlp'
      config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
      const stats = { onSpanFinished: sinon.stub() }
      SpanStatsProcessor.returns(stats)
      const formattedSpan = { meta: {}, metrics: {} }
      spanFormat.returns(formattedSpan)
      trace.started = [finishedSpan]
      trace.finished = [finishedSpan]
      finishedSpan.context()._sampling.priority = priority
      const processor = new SpanProcessor(exporter, prioritySampler, config)

      processor.process(finishedSpan)

      assert.ok(!Object.hasOwn(formattedSpan, 'trace_state'))
      sinon.assert.notCalled(updateOtelTraceState)
      sinon.assert.calledOnceWithExactly(stats.onSpanFinished, formattedSpan)
      sinon.assert.calledOnceWithExactly(exporter.export, [formattedSpan])
    })
  }

  it('should add APM disabled marker to every span in a chunk when APM tracing is disabled', () => {
    config.tracing.DD_APM_TRACING_ENABLED = false
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 2
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    const firstFormatted = { meta: {}, metrics: {} }
    const secondFormatted = { meta: {}, metrics: {} }
    spanFormat.onFirstCall().returns(firstFormatted)
    spanFormat.onSecondCall().returns(secondFormatted)
    trace.started = [activeSpan, finishedSpan, finishedSpan]
    trace.finished = [finishedSpan, finishedSpan]

    processor.process(finishedSpan)

    assert.strictEqual(firstFormatted.metrics[APM_TRACING_ENABLED_KEY], 0)
    assert.strictEqual(secondFormatted.metrics[APM_TRACING_ENABLED_KEY], 0)
    sinon.assert.calledWith(exporter.export, [firstFormatted, secondFormatted])
  })

  it('should add APM disabled marker to every chunk when a delayed child flushes alone', () => {
    // Reproduces the standalone-ASM billing regression: the entry span flushes
    // in one chunk, then a long-lived child (e.g. delayed http.request) flushes
    // later in its own chunk. Both chunks must carry _dd.apm.enabled:0.
    config.tracing.DD_APM_TRACING_ENABLED = false
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    const parentFormatted = { meta: {}, metrics: {} }
    const childFormatted = { meta: {}, metrics: {} }
    spanFormat.onFirstCall().returns(parentFormatted)
    spanFormat.onSecondCall().returns(childFormatted)

    const parentSpan = { ...finishedSpan }
    const childSpan = { ...finishedSpan }
    trace.started = [parentSpan]
    trace.finished = [parentSpan]

    processor.process(parentSpan)

    assert.strictEqual(parentFormatted.metrics[APM_TRACING_ENABLED_KEY], 0)
    sinon.assert.calledWith(exporter.export, [parentFormatted])

    trace.started = [childSpan]
    trace.finished = [childSpan]

    processor.process(childSpan)

    assert.strictEqual(childFormatted.metrics[APM_TRACING_ENABLED_KEY], 0)
    sinon.assert.calledWith(exporter.export.secondCall, [childFormatted])
  })

  it('should not add APM disabled marker when APM tracing is enabled', () => {
    config.tracing.DD_APM_TRACING_ENABLED = true
    const processor = new SpanProcessor(exporter, prioritySampler, config)
    const formattedSpan = { meta: {}, metrics: {} }
    spanFormat.returns(formattedSpan)
    trace.started = [finishedSpan]
    trace.finished = [finishedSpan]

    processor.process(finishedSpan)

    assert.ok(!Object.hasOwn(formattedSpan.metrics, APM_TRACING_ENABLED_KEY))
  })

  describe('with DD_TRACE_OTEL_SEMANTICS_ENABLED', () => {
    function formattedHttpSpan () {
      return {
        meta: {
          'span.kind': 'server',
          'http.method': 'GET',
          'http.url': 'http://localhost:8080/u',
          'http.status_code': '200',
          'http.endpoint': '/u',
        },
        metrics: {},
      }
    }

    it('applies the OTel HTTP rename to the exported span', () => {
      spanFormat.returns(formattedHttpSpan())
      const otelConfig = {
        flush: { DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 3 },
        stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: false },
        appsec: {},
        tracing: {},
        DD_TRACE_OTEL_SEMANTICS_ENABLED: true,
      }
      const processor = new SpanProcessor(exporter, prioritySampler, otelConfig)
      trace.started = [finishedSpan]
      trace.finished = [finishedSpan]

      processor.process(finishedSpan)

      const exported = exporter.export.firstCall.args[0][0]
      assert.strictEqual(exported.meta['http.request.method'], 'GET')
      assert.strictEqual(exported.metrics['http.response.status_code'], 200)
      assert.ok(!('http.method' in exported.meta))
    })

    it('records span stats from the OTel span shape used for export', () => {
      const formattedSpan = formattedHttpSpan()
      formattedSpan.resource = 'PROPFIND /u'
      formattedSpan.meta['http.method'] = 'PROPFIND'
      formattedSpan.meta['_dd.otel.instrumentation_http_resource'] = 'PROPFIND /u'
      spanFormat.returns(formattedSpan)
      const otelConfig = {
        flush: { DD_TRACE_PARTIAL_FLUSH_MIN_SPANS: 3 },
        stats: { DD_TRACE_STATS_COMPUTATION_ENABLED: false },
        appsec: {},
        tracing: {},
        DD_TRACE_OTEL_SEMANTICS_ENABLED: true,
      }
      const processor = new SpanProcessor(exporter, prioritySampler, otelConfig)
      const statsView = {}
      processor._stats = {
        onSpanFinished: sinon.spy(span => {
          statsView.resource = span.resource
          statsView.method = span.meta['http.request.method']
          statsView.statusCode = span.metrics['http.response.status_code']
          statsView.endpoint = span.meta['http.endpoint']
        }),
      }
      trace.started = [finishedSpan]
      trace.finished = [finishedSpan]

      processor.process(finishedSpan)

      assert.deepStrictEqual(statsView, { resource: 'HTTP', method: '_OTHER', statusCode: 200, endpoint: '/u' })
    })
  })
})

describe('v0.6 stats service entries', () => {
  before(() => require('../src/process-tags').initialize())

  for (const flushMinSpans of [1, 1000]) {
    it(`counts service entries with a partial-flush threshold of ${flushMinSpans}`, () => {
      const config = getConfigFresh({ service: 'web', stats: true })
      config.flushMinSpans = flushMinSpans
      const tracer = new Tracer(config)
      const exportTrace = sinon.stub(tracer._exporter, 'export')
      const stats = tracer._processor._stats
      clearInterval(stats.timer)
      const exportStats = sinon.stub(stats.exporter, 'export')

      const remoteParent = tracer.extract('http_headers', {
        'x-datadog-trace-id': '1234',
        'x-datadog-parent-id': '5678',
        'x-datadog-sampling-priority': '1',
      })
      tracer.startSpan('remote', { childOf: remoteParent }).finish()
      tracer.startSpan('remote-measured', { childOf: remoteParent, tags: { [MEASURED]: 1 } }).finish()

      const root = tracer.startSpan('root')
      tracer.startSpan('cross-service', { childOf: root, tags: { service: 'db' } }).finish()
      tracer.startSpan('cross-service-measured', { childOf: root, tags: { service: 'db', [MEASURED]: 1 } }).finish()
      tracer.startSpan('same-service', { childOf: root }).finish()
      tracer.startSpan('same-service-measured', { childOf: root, tags: { [MEASURED]: 1 } }).finish()
      root.finish()
      tracer.startSpan('late-same-service', { childOf: root }).finish()
      tracer.startSpan('late-cross-service', { childOf: root, tags: { service: 'db' } }).finish()

      stats.forceFlush()
      const rows = exportStats.firstCall.args[0].Stats.flatMap(bucket => bucket.Stats)
      assert.deepStrictEqual(rows.map(row => [row.Name, row.Hits, row.TopLevelHits]).sort(), [
        ['cross-service', 1, 1],
        ['cross-service-measured', 1, 1],
        ['late-cross-service', 1, 1],
        ['remote', 1, 1],
        ['remote-measured', 1, 1],
        ['root', 1, 1],
        ['same-service-measured', 1, 0],
      ])

      const marked = exportTrace.args.flatMap(([batch]) => batch)
        .filter(span => span.metrics[TOP_LEVEL_KEY])
        .map(span => span.name)
      assert.deepStrictEqual(marked, ['root'])
    })
  }
})

describe('OTLP span metrics service entries', () => {
  let config
  let tracer
  let stats
  let sendPayload
  let exportTrace

  before(() => require('../src/process-tags').initialize())

  beforeEach(() => {
    config = getConfigFresh({ service: 'web' })
    config.OTEL_TRACES_SPAN_METRICS_ENABLED = true
    config.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = 'http/json'
    config.stats.DD_TRACE_STATS_COMPUTATION_ENABLED = true
    tracer = new Tracer(config)
    exportTrace = sinon.stub(tracer._exporter, 'export')
    stats = tracer._processor._stats
    clearInterval(stats.timer)
    sendPayload = sinon.stub(stats.otlpExporter, 'sendPayload').callsFake((payload, done) => done({ code: 0 }))
  })

  function points () {
    stats.forceFlush()
    return sendPayload.args.flatMap(([payload]) => JSON.parse(payload).resourceMetrics
      .flatMap(resource => resource.scopeMetrics)
      .flatMap(scope => scope.metrics)
      .flatMap(metric => metric.histogram.dataPoints)
      .map(point => {
        const attributes = Object.fromEntries(point.attributes.map(({ key, value }) => [key, Object.values(value)[0]]))
        return [attributes['datadog.operation.name'], attributes['datadog.span.top_level'], Number(point.count)]
      }))
      .sort()
  }

  for (const flushMinSpans of [1, 1000]) {
    it(`takes service names at child finish with a partial-flush threshold of ${flushMinSpans}`, () => {
      config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = flushMinSpans
      const root = tracer.startSpan('root', { tags: { service: 'initial' } })
      tracer.startSpan('early-entry', { childOf: root }).finish()
      tracer.startSpan('early-internal', { childOf: root, tags: { service: 'initial' } }).finish()
      root.setTag('service.name', 'web')
      tracer.startSpan('measured', { childOf: root, tags: { [MEASURED]: 1 } }).finish()
      tracer.startSpan('explicit', { childOf: root, tags: { [TOP_LEVEL_KEY]: 1 } }).finish()
      root.finish()
      tracer.startSpan('late-internal', { childOf: root }).finish()
      tracer.startSpan('late-entry', { childOf: root, tags: { service: 'db' } }).finish()

      const exported = Object.fromEntries(exportTrace.args.flatMap(([batch]) => batch)
        .map(span => [span.name, span.metrics[TOP_LEVEL_KEY]]))
      assert.strictEqual(exported['early-entry'], undefined)
      assert.strictEqual(exported['late-entry'], undefined)
      assert.deepStrictEqual(points(), [
        ['early-entry', true, 1],
        ['explicit', true, 1],
        ['late-entry', true, 1],
        ['measured', false, 1],
        ['root', true, 1],
      ])
    })
  }

  it('counts a remote-parent span as top-level and preserves its trace payload', () => {
    const parent = tracer.extract('http_headers', {
      'x-datadog-trace-id': '1234',
      'x-datadog-parent-id': '5678',
      'x-datadog-sampling-priority': '1',
    })
    tracer.startSpan('entry', { childOf: parent }).finish()

    assert.strictEqual(exportTrace.firstCall.args[0][0].metrics[TOP_LEVEL_KEY], undefined)
    assert.deepStrictEqual(points(), [['entry', true, 1]])
  })

  it('compares the service names used for aggregation', () => {
    const root = tracer.startSpan('fallback', { tags: { service: 'unnamed-service' } })
    const child = tracer.startSpan('empty', { childOf: root })
    child.setTag('service.name', '')
    child.finish()
    root.finish()

    const prefix = 'x'.repeat(MAX_META_VALUE_LENGTH)
    const longRoot = tracer.startSpan('long', { tags: { service: `${prefix}a` } })
    tracer.startSpan('truncated', { childOf: longRoot, tags: { service: `${prefix}b` } }).finish()
    longRoot.finish()

    assert.deepStrictEqual(points(), [['fallback', true, 1], ['long', true, 1]])
  })

  it('preserves the snapshot when a partial flush is requested on finish', async () => {
    const SpanProcessor = require('../src/span_processor')
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 1000
    const root = tracer.startSpan('root', { tags: { service: 'initial' } })
    const entry = tracer.startSpan('entry', { childOf: root })
    SpanProcessor.requestPartialFlushOnFinish(entry)
    entry.finish()
    root.setTag('service.name', 'web')
    await Promise.resolve()

    assert.deepStrictEqual(points(), [['entry', true, 1]])
    root.finish()
  })

  it('retains the service of a discarded parent when the trace is later kept', () => {
    config.flush.DD_TRACE_PARTIAL_FLUSH_MIN_SPANS = 1
    tracer._prioritySampler.configure(config.serviceIdentity.DD_ENV, {
      DD_TRACE_SAMPLING_RULES: [{ sampleRate: 0, discard: true }],
    })
    const root = tracer.startSpan('root')
    const internal = tracer.startSpan('internal', { childOf: root })
    const entry = tracer.startSpan('entry', { childOf: root, tags: { service: 'db' } })
    root.finish()

    sinon.assert.notCalled(exportTrace)
    assert.deepStrictEqual(points(), [])
    internal.setTag(MANUAL_KEEP, true)
    internal.finish()
    entry.finish()

    assert.deepStrictEqual(points(), [['entry', true, 1]])
  })

  for (const flushMinSpans of [1, 1000]) {
    it(`classifies a span before an LLM Observability processor can flush at threshold ${flushMinSpans}`, () => {
      const output = execFileSync(process.execPath, ['-e', `
      const tracer = require(${JSON.stringify(require.resolve('..'))}).init({ flushMinSpans: ${flushMinSpans} })
      tracer._tracer._exporter.export = () => {}
      const stats = tracer._tracer._processor._stats
      stats.otlpExporter.sendPayload = (payload, done) => {
        const points = JSON.parse(payload).resourceMetrics
          .flatMap(resource => resource.scopeMetrics)
          .flatMap(scope => scope.metrics)
          .flatMap(metric => metric.histogram.dataPoints)
          .map(point => {
            const attrs = Object.fromEntries(point.attributes.map(({ key, value }) => [key, Object.values(value)[0]]))
            return [attrs['datadog.operation.name'], attrs['datadog.span.top_level']]
          })
        process.stdout.write(JSON.stringify(points.sort()))
        done({ code: 0 })
      }
      const root = tracer.startSpan('root')
      let entry
      tracer.llmobs.registerProcessor(() => {
        tracer.startSpan('child', { childOf: entry, tags: { service: 'db' } }).finish()
        return null
      })
      tracer.llmobs.trace({ kind: 'task', name: 'entry', childOf: root, tags: { service: 'db' } }, span => {
        entry = span
        if (${flushMinSpans} > 1) root.finish()
      })
      tracer.llmobs.deregisterProcessor()
      root.finish()
      stats.forceFlush()
    `], {
        encoding: 'utf8',
        env: {
          ...process.env,
          DD_SERVICE: 'web',
          DD_TRACE_STARTUP_LOGS: 'false',
          DD_REMOTE_CONFIGURATION_ENABLED: 'false',
          DD_LLMOBS_ENABLED: 'true',
          DD_LLMOBS_ML_APP: 'test',
          DD_LLMOBS_AGENTLESS_ENABLED: 'false',
          OTEL_TRACES_SPAN_METRICS_ENABLED: 'true',
          OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
        },
      })

      assert.deepStrictEqual(JSON.parse(output), [['entry', true], ['root', true]])
    })
  }
})
