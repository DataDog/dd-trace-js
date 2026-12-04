'use strict'

const assert = require('node:assert/strict')
const os = require('node:os')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const opentracing = require('opentracing')
require('../setup/core')
const { setBaggageItem, removeAllBaggageItems } = require('../../src/baggage')
const getConfig = require('../../src/config')
const NoopSpan = require('../../src/noop/span')
const RealHttpPropagator = require('../../src/opentracing/propagation/http')
const RealTextMapPropagator = require('../../src/opentracing/propagation/text_map')
const SpanContext = require('../../src/opentracing/span_context')
const formats = require('../../../../ext/formats')

const Reference = opentracing.Reference

describe('Tracer', () => {
  let Tracer
  let tracer
  let Span
  let span
  let spanCtx
  let PrioritySampler
  let prioritySampler
  let AgentExporter
  let LLMObsExporter
  let SpanProcessor
  let processor
  let exporter
  let agentExporter
  let llmobsExporter
  let otlpExporter
  let createOtlpTraceExporter
  let createOtlpSpanStatsExporter
  let spanContext
  let fields
  let carrier
  let TextMapPropagator
  let HttpPropagator
  let BinaryPropagator
  let LogPropagator
  let propagator
  let config
  let log

  beforeEach(() => {
    fields = {}

    spanCtx = {
      getTag: sinon.stub().returns(undefined),
      setTag: sinon.stub(),
    }
    span = {
      addTags: sinon.stub().returns(span),
      context: sinon.stub().returns(spanCtx),
    }
    Span = sinon.stub().returns(span)

    prioritySampler = {
      sample: sinon.stub(),
    }
    PrioritySampler = sinon.stub().returns(prioritySampler)

    agentExporter = {
      export: sinon.spy(),
    }
    AgentExporter = sinon.stub().returns(agentExporter)
    llmobsExporter = { export: sinon.spy() }
    LLMObsExporter = sinon.stub().returns(llmobsExporter)
    otlpExporter = {
      export: sinon.spy(),
      getStartupResourceAttributes: sinon.stub().returns({}),
    }
    createOtlpTraceExporter = sinon.stub().returns(otlpExporter)
    createOtlpSpanStatsExporter = sinon.stub()

    processor = {
      getSpanMetricsStartupConfig: sinon.stub(),
      process: sinon.spy(),
    }
    SpanProcessor = sinon.stub().returns(processor)

    spanContext = {}
    carrier = {}

    TextMapPropagator = sinon.stub()
    HttpPropagator = sinon.stub()
    BinaryPropagator = sinon.stub()
    LogPropagator = sinon.stub()
    propagator = {
      inject: sinon.stub(),
      extract: sinon.stub(),
    }

    config = {
      service: 'service',
      url: 'http://test:7777',
      flushInterval: 2000,
      sampleRate: 0.5,
      logger: 'logger',
      tags: {},
      debug: true,
      experimental: {},
      rum: { DD_TRACE_EXPERIMENTAL_GET_RUM_DATA_ENABLED: false },
      tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: '' },
    }

    log = {
      use: sinon.spy(),
      toggle: sinon.spy(),
      error: sinon.spy(),
    }

    exporter = sinon.stub().returns(AgentExporter)

    Tracer = proxyquire('../../src/opentracing/tracer', {
      './span': Span,
      './span_context': SpanContext,
      '../priority_sampler': PrioritySampler,
      '../span_processor': SpanProcessor,
      './propagation/text_map': TextMapPropagator,
      './propagation/http': HttpPropagator,
      './propagation/binary': BinaryPropagator,
      './propagation/log': LogPropagator,
      '../log': log,
      '../exporter': exporter,
      '../opentelemetry/trace': { createOtlpTraceExporter },
      '../opentelemetry/metrics': { createOtlpSpanStatsExporter },
    })
  })

  it('should support recording', () => {
    tracer = new Tracer(config)

    sinon.assert.called(AgentExporter)
    sinon.assert.calledWith(AgentExporter, config, prioritySampler)
    sinon.assert.calledWith(SpanProcessor, agentExporter, prioritySampler, config)
  })

  it('should preserve the Electron exporter when the OTLP exporter is enabled', () => {
    config.OTEL_TRACES_EXPORTER = 'otlp'
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'electron'

    tracer = new Tracer(config)

    sinon.assert.calledWith(exporter, 'electron')
    sinon.assert.calledWithExactly(SpanProcessor, agentExporter, prioritySampler, config, undefined)
  })

  it('should use the OTLP exporter with a non-Electron trace exporter', () => {
    config.OTEL_TRACES_EXPORTER = 'otlp'
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'agent'

    tracer = new Tracer(config)

    sinon.assert.calledWith(createOtlpTraceExporter, config)
    sinon.assert.calledWithExactly(SpanProcessor, otlpExporter, prioritySampler, config, undefined)
  })

  it('should preserve the agentless exporter when the OTLP exporter is enabled', () => {
    config.OTEL_TRACES_EXPORTER = 'otlp'
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'agentless'

    tracer = new Tracer(config)

    sinon.assert.calledWith(exporter, 'agentless')
    sinon.assert.calledWithExactly(SpanProcessor, agentExporter, prioritySampler, config, undefined)
  })

  it('returns the initialized tracing and span-metrics configuration after later changes', () => {
    const spanMetrics = { protocol: 'http/protobuf', resourceAttributes: { 'service.name': 'stats-service' } }
    config.OTEL_TRACES_EXPORTER = 'otlp'
    config.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL = 'grpc'
    config.OTEL_TRACES_SPAN_METRICS_ENABLED = true
    config.stats = { DD_TRACE_STATS_COMPUTATION_ENABLED: true }
    createOtlpSpanStatsExporter.returns({ protocol: spanMetrics.protocol })
    otlpExporter.protocol = 'http/json'
    processor.getSpanMetricsStartupConfig.returns(spanMetrics)

    tracer = new Tracer(config)
    const startupConfig = tracer.getStartupConfig()

    assert.deepEqual(startupConfig, {
      tracing: true,
      traces: { protocol: 'http/json', resourceAttributes: {} },
      spanMetrics,
    })
    config.OTEL_TRACES_EXPORTER = 'none'
    otlpExporter.protocol = 'http/protobuf'
    assert.strictEqual(tracer.getStartupConfig(), startupConfig)
    assert.equal(startupConfig.traces.protocol, 'http/json')
  })

  it('should allow to configure an alternative prioritySampler', () => {
    const sampler = {}
    tracer = new Tracer(config, sampler)

    sinon.assert.calledWith(AgentExporter, config, sampler)
    sinon.assert.calledWith(SpanProcessor, agentExporter, sampler, config)
  })

  it('uses the configured LLMObs exporter', () => {
    config.llmobs = {
      DD_LLMOBS_ENABLED: true,
      DD_LLMOBS_AGENTLESS_ENABLED: undefined,
    }
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'agentless'
    exporter.returns(LLMObsExporter)

    tracer = new Tracer(config)

    sinon.assert.calledWithExactly(exporter, 'llmobs')
    sinon.assert.calledOnceWithExactly(LLMObsExporter, config, prioritySampler)
    sinon.assert.calledWith(SpanProcessor, llmobsExporter, prioritySampler, config)
    sinon.assert.notCalled(AgentExporter)
  })

  for (const name of [undefined, '', 'agent', 'agentless']) {
    it(`selects LLMObs without changing the configured exporter ${name}`, () => {
      config.llmobs = { DD_LLMOBS_ENABLED: true }
      config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = name
      exporter.returns(LLMObsExporter)

      tracer = new Tracer(config)

      sinon.assert.calledOnceWithExactly(exporter, 'llmobs')
      assert.strictEqual(config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER, name)
      sinon.assert.calledOnceWithExactly(LLMObsExporter, config, prioritySampler)
    })
  }

  for (const name of ['electron', 'log']) {
    it(`preserves the ${name} exporter when LLMObs is enabled`, () => {
      config.llmobs = { DD_LLMOBS_ENABLED: true }
      config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = name

      tracer = new Tracer(config)

      sinon.assert.calledOnceWithExactly(exporter, name)
    })
  }

  it('preserves the configured exporter when LLMObs is disabled', () => {
    config.llmobs = { DD_LLMOBS_ENABLED: false }
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'agentless'

    tracer = new Tracer(config)

    sinon.assert.calledOnceWithExactly(exporter, 'agentless')
  })

  it('preserves the configured exporter in Test Optimization mode with LLMObs enabled', () => {
    config.llmobs = { DD_LLMOBS_ENABLED: true }
    config.isCiVisibility = true
    config.OTEL_TRACES_EXPORTER = 'otlp'
    config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER = 'agent'

    tracer = new Tracer(config)

    sinon.assert.calledOnceWithExactly(exporter, 'agent')
    sinon.assert.notCalled(createOtlpTraceExporter)
  })

  it('preserves OTLP when LLMObs is enabled', () => {
    config.llmobs = { DD_LLMOBS_ENABLED: true }
    config.OTEL_TRACES_EXPORTER = 'otlp'

    tracer = new Tracer(config)

    sinon.assert.calledOnceWithExactly(createOtlpTraceExporter, config)
    sinon.assert.notCalled(exporter)
  })

  describe('startSpan', () => {
    it('should start a span', () => {
      fields.tags = { foo: 'bar' }
      fields.startTime = 1234567890000000000

      tracer = new Tracer(config)
      const testSpan = tracer.startSpan('name', fields)

      sinon.assert.calledWith(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent: null,
        startTime: fields.startTime,
        hostname: undefined,
        traceId128BitGenerationEnabled: undefined,
        integrationName: undefined,
        links: undefined,
      }, true)

      sinon.assert.calledWith(span.addTags, {
        foo: 'bar',
      })

      sinon.assert.calledWith(spanCtx.setTag, 'service.name', 'service')
      assert.strictEqual(testSpan, span)
    })

    it('should start a span that is the child of a span', () => {
      const parent = new SpanContext()

      fields.references = [
        new Reference(opentracing.REFERENCE_CHILD_OF, parent),
      ]

      tracer = new Tracer(config)
      tracer.startSpan('name', fields)

      sinon.assert.calledWithMatch(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent,
      })
    })

    it('should start a span that follows from a span', () => {
      const parent = new SpanContext()

      fields.references = [
        new Reference(opentracing.REFERENCE_FOLLOWS_FROM, parent),
      ]

      tracer = new Tracer(config)
      tracer.startSpan('name', fields)

      sinon.assert.calledWithMatch(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent,
      })
    })

    it('should start a span with the system hostname if reportHostname is enabled', () => {
      fields.tags = { foo: 'bar' }
      fields.startTime = 1234567890000000000
      config.reportHostname = true
      tracer = new Tracer(config)
      const testSpan = tracer.startSpan('name', fields)

      sinon.assert.calledWith(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent: null,
        startTime: fields.startTime,
        hostname: os.hostname(),
        traceId128BitGenerationEnabled: undefined,
        integrationName: undefined,
        links: undefined,
      })

      assert.strictEqual(testSpan, span)
    })

    it('should ignore additional follow references', () => {
      const parent = new SpanContext()

      fields.references = [
        new Reference(opentracing.REFERENCE_FOLLOWS_FROM, parent),
        new Reference(opentracing.REFERENCE_FOLLOWS_FROM, new SpanContext()),
      ]

      tracer = new Tracer(config)
      tracer.startSpan('name', fields)

      sinon.assert.calledWithMatch(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent,
      })
    })

    it('should ignore unknown references', () => {
      const parent = new SpanContext()

      fields.references = [
        new Reference('test', parent),
      ]

      tracer = new Tracer(config)
      tracer.startSpan('name', fields)

      sinon.assert.calledWithMatch(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent: null,
      })
    })

    it('should merge default tracer tags with span tags', () => {
      config.tags = {
        foo: 'tracer',
        bar: 'tracer',
      }

      fields.tags = {
        bar: 'span',
        baz: 'span',
      }

      tracer = new Tracer(config)
      tracer.startSpan('name', fields)

      sinon.assert.calledWith(span.addTags, config.tags)
      sinon.assert.calledWith(span.addTags, fields.tags)
    })

    it('should preserve the span version when the span service matches the global service', () => {
      fields.tags = {
        service: 'service',
        version: '1.2.3',
      }

      tracer = new Tracer(config)
      const testSpan = tracer.startSpan('name', fields)

      sinon.assert.calledWith(span.addTags, fields.tags)
      sinon.assert.calledWith(spanCtx.setTag, 'service.name', 'service')
      assert.strictEqual(fields.tags.version, '1.2.3')
      assert.strictEqual(testSpan, span)
    })

    it('If span is granted a service name that differs from the global service name' +
      'ensure spans `version` tag is undefined.', () => {
      config.tags = {
        foo: 'tracer',
        bar: 'tracer',
      }

      fields.tags = {
        bar: 'span',
        baz: 'span',
        service: 'new-service',

      }

      tracer = new Tracer(config)
      const testSpan = tracer.startSpan('name', fields)

      sinon.assert.calledWith(span.addTags, config.tags)
      sinon.assert.calledWith(span.addTags, { ...fields.tags, version: undefined })
      sinon.assert.calledWith(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent: null,
        startTime: fields.startTime,
        hostname: undefined,
        traceId128BitGenerationEnabled: undefined,
        integrationName: undefined,
        links: undefined,
      })
      sinon.assert.calledWith(spanCtx.setTag, 'service.name', 'new-service')
      assert.strictEqual(testSpan, span)
    })

    it('should start a span with the trace ID generation configuration', () => {
      config.traceId128BitGenerationEnabled = true
      tracer = new Tracer(config)
      const testSpan = tracer.startSpan('name', fields)

      sinon.assert.calledWith(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent: null,
        startTime: fields.startTime,
        hostname: undefined,
        traceId128BitGenerationEnabled: true,
        integrationName: undefined,
        links: undefined,
      })

      assert.strictEqual(testSpan, span)
    })

    it('should start a span with span links attached', () => {
      const context = new SpanContext()
      fields.links = [{ context }]
      tracer = new Tracer(config)
      const testSpan = tracer.startSpan('name', fields)

      sinon.assert.calledWith(Span, tracer, processor, prioritySampler, {
        operationName: 'name',
        parent: null,
        startTime: fields.startTime,
        hostname: undefined,
        traceId128BitGenerationEnabled: undefined,
        integrationName: undefined,
        links: [{ context }],
      })

      assert.strictEqual(testSpan, span)
    })
  })

  describe('inject', () => {
    it('should support text map format', () => {
      TextMapPropagator.returns(propagator)
      propagator.inject.returns(carrier)

      tracer = new Tracer(config)
      const injectedCarrier = tracer.inject(spanContext, opentracing.FORMAT_TEXT_MAP, carrier)

      assert.strictEqual(injectedCarrier, carrier)
      sinon.assert.calledWith(TextMapPropagator, config)
      sinon.assert.calledWith(propagator.inject, spanContext, carrier)
    })

    it('should support http headers format', () => {
      HttpPropagator.returns(propagator)

      tracer = new Tracer(config)
      tracer.inject(spanContext, opentracing.FORMAT_HTTP_HEADERS, carrier)

      sinon.assert.calledWith(HttpPropagator, config)
      sinon.assert.calledWith(propagator.inject, spanContext, carrier)
    })

    it('should support binary format', () => {
      BinaryPropagator.returns(propagator)

      tracer = new Tracer(config)
      tracer.inject(spanContext, opentracing.FORMAT_BINARY, carrier)

      sinon.assert.calledWith(propagator.inject, spanContext, carrier)
    })

    it('should handle errors', () => {
      tracer = new Tracer(config)

      const injectedCarrier = tracer.inject({})

      assert.strictEqual(injectedCarrier, undefined)
      sinon.assert.calledOnce(log.error)
    })

    it('should generate the sampling priority', () => {
      TextMapPropagator.returns(propagator)

      tracer = new Tracer(config)
      tracer.inject(spanContext, opentracing.FORMAT_TEXT_MAP, carrier)

      sinon.assert.calledWith(prioritySampler.sample, spanContext)
    })

    it('should not generate sampling priority for log injection', () => {
      LogPropagator.returns(propagator)

      tracer = new Tracer(config)
      tracer.inject(spanContext, formats.LOG, carrier)

      sinon.assert.notCalled(prioritySampler.sample)
      sinon.assert.calledWith(propagator.inject, spanContext, carrier)
    })

    it('should unwrap a NoopSpan before delegating to the log propagator', () => {
      LogPropagator.returns(propagator)
      const noopSpan = new NoopSpan()

      tracer = new Tracer(config)
      tracer.inject(noopSpan, formats.LOG, carrier)

      sinon.assert.notCalled(prioritySampler.sample)
      sinon.assert.calledOnceWithExactly(propagator.inject, noopSpan.context(), carrier)
      sinon.assert.notCalled(log.error)
    })

    for (const [label, format, getPropagatorStub, RealPropagator] of [
      ['text map', opentracing.FORMAT_TEXT_MAP, () => TextMapPropagator, RealTextMapPropagator],
      ['http headers', opentracing.FORMAT_HTTP_HEADERS, () => HttpPropagator, RealHttpPropagator],
    ]) {
      it(`should delegate baggage-only injection for a NoopSpan in ${label} format`, () => {
        getPropagatorStub().returns(propagator)
        propagator.inject.returns(carrier)
        const noopSpan = new NoopSpan()

        tracer = new Tracer(config)
        const result = tracer.inject(noopSpan, format, carrier)

        assert.strictEqual(result, carrier)
        sinon.assert.notCalled(prioritySampler.sample)
        sinon.assert.calledOnceWithExactly(propagator.inject, null, carrier)
        sinon.assert.notCalled(log.error)
      })

      it(`should delegate baggage-only injection for a NoopSpanContext in ${label} format`, () => {
        getPropagatorStub().returns(propagator)
        propagator.inject.returns(carrier)
        const noopSpan = new NoopSpan()

        tracer = new Tracer(config)
        const result = tracer.inject(noopSpan.context(), format, carrier)

        assert.strictEqual(result, carrier)
        sinon.assert.notCalled(prioritySampler.sample)
        sinon.assert.calledOnceWithExactly(propagator.inject, null, carrier)
        sinon.assert.notCalled(log.error)
      })

      it(`should preserve W3C baggage while suppressing trace headers for a NoopSpan in ${label} format`, () => {
        const realConfig = getConfig({
          tracePropagationStyle: { inject: ['datadog', 'tracecontext', 'b3', 'b3multi', 'baggage'] },
        })
        getPropagatorStub().returns(new RealPropagator(realConfig))
        const noopSpan = new NoopSpan()

        tracer = new Tracer(config)
        removeAllBaggageItems()
        try {
          const emptyCarrier = {}
          assert.strictEqual(tracer.inject(noopSpan, format, emptyCarrier), undefined)
          assert.deepStrictEqual(emptyCarrier, {})

          setBaggageItem('user.id', '123')

          const spanCarrier = {}
          assert.strictEqual(tracer.inject(noopSpan, format, spanCarrier), spanCarrier)
          assert.deepStrictEqual(spanCarrier, { baggage: 'user.id=123' })

          const contextCarrier = {}
          assert.strictEqual(tracer.inject(noopSpan.context(), format, contextCarrier), contextCarrier)
          assert.deepStrictEqual(contextCarrier, { baggage: 'user.id=123' })

          sinon.assert.notCalled(prioritySampler.sample)
          sinon.assert.notCalled(log.error)
        } finally {
          removeAllBaggageItems()
        }
      })
    }

    it('should ignore NoopSpan for binary and DSM formats without errors', () => {
      BinaryPropagator.returns(propagator)
      const noopSpan = new NoopSpan()

      tracer = new Tracer(config)
      assert.strictEqual(tracer.inject(noopSpan, opentracing.FORMAT_BINARY, carrier), undefined)
      assert.strictEqual(tracer.inject(noopSpan, formats.TEXT_MAP_DSM, carrier), undefined)

      sinon.assert.notCalled(prioritySampler.sample)
      sinon.assert.notCalled(propagator.inject)
      sinon.assert.notCalled(log.error)
    })

    it('should unwrap a custom span-like object for text map propagation', () => {
      TextMapPropagator.returns(propagator)
      const customSpan = { context: () => spanContext }

      tracer = new Tracer(config)
      tracer.inject(customSpan, opentracing.FORMAT_TEXT_MAP, carrier)

      sinon.assert.calledOnceWithExactly(prioritySampler.sample, spanContext)
      sinon.assert.calledOnceWithExactly(propagator.inject, spanContext, carrier)
      sinon.assert.notCalled(log.error)
    })

    it('should catch errors thrown by a custom span context getter', () => {
      LogPropagator.returns(propagator)
      const badSpan = {
        context () {
          throw new Error('boom')
        },
      }

      tracer = new Tracer(config)
      const injectedCarrier = tracer.inject(badSpan, formats.LOG, carrier)

      assert.strictEqual(injectedCarrier, undefined)
      sinon.assert.calledOnce(log.error)
      sinon.assert.notCalled(propagator.inject)
    })
  })

  describe('extract', () => {
    it('should support text map format', () => {
      TextMapPropagator.returns(propagator)
      propagator.extract.withArgs(carrier).returns('spanContext')

      tracer = new Tracer(config)
      const spanContext = tracer.extract(opentracing.FORMAT_TEXT_MAP, carrier)

      assert.strictEqual(spanContext, 'spanContext')
    })

    it('should support http headers format', () => {
      HttpPropagator.returns(propagator)
      propagator.extract.withArgs(carrier).returns('spanContext')

      tracer = new Tracer(config)
      const spanContext = tracer.extract(opentracing.FORMAT_HTTP_HEADERS, carrier)

      assert.strictEqual(spanContext, 'spanContext')
    })

    it('should support binary format', () => {
      BinaryPropagator.returns(propagator)
      propagator.extract.withArgs(carrier).returns('spanContext')

      tracer = new Tracer(config)
      const spanContext = tracer.extract(opentracing.FORMAT_BINARY, carrier)

      assert.strictEqual(spanContext, 'spanContext')
    })

    it('should handle errors', () => {
      tracer = new Tracer(config)

      tracer.extract()
    })
  })
})
