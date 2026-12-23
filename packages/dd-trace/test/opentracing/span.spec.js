'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const { channel } = require('dc-polyfill')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
require('../setup/core')
const { USER_KEEP, USER_REJECT } = require('../../../../ext/priority')
const { MANUAL_DROP, MANUAL_KEEP, SAMPLING_PRIORITY } = require('../../../../ext/tags')
const { DD_MAJOR } = require('../../../../version')
const getConfig = require('../../src/config')
const TextMapPropagator = require('../../src/opentracing/propagation/text_map')
const DatadogSpan = require('../../src/opentracing/span')
const PrioritySampler = require('../../src/priority_sampler')

const startCh = channel('dd-trace:span:start')
const tagsUpdateCh = channel('dd-trace:span:tags:update')

describe('Span', () => {
  let Span
  let span
  let tracer
  let processor
  let prioritySampler
  let now
  let id
  let tagger
  let log
  let telemetryMetrics
  let tracerMetrics

  beforeEach(() => {
    tracerMetrics = { count: sinon.stub().returns({ inc: sinon.spy() }) }
    telemetryMetrics = { manager: { namespace: sinon.stub().returns(tracerMetrics) } }

    sinon.stub(Date, 'now').returns(1500000000000)

    now = sinon.stub().returns(0)

    id = sinon.stub()
    id.onFirstCall().returns('123')
    id.onSecondCall().returns('456')

    tracer = { _config: getConfig() }

    processor = {
      process: sinon.stub(),
    }

    prioritySampler = {
      sample: sinon.stub(),
      setPriorityFromTags: sinon.stub(),
    }

    tagger = {
      add: sinon.spy(),
    }

    log = {
      warn: sinon.spy(),
    }

    Span = proxyquire('../../src/opentracing/span', {
      perf_hooks: {
        performance: {
          now,
        },
      },
      '../id': id,
      '../log': log,
      '../tagger': tagger,
      '../telemetry/metrics': telemetryMetrics,
    })
  })

  afterEach(() => {
    Date.now.restore()
  })

  it('should have a default context', () => {
    span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

    assert.deepStrictEqual(span.context()._traceId, '123')
    assert.deepStrictEqual(span.context()._spanId, '123')
    assert.deepStrictEqual(span.context()._isRemote, false)
  })

  describe('trace segments created telemetry', () => {
    it('should count a new segment for a local root without a parent', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      sinon.assert.calledWithExactly(tracerMetrics.count, 'trace_segments_created', ['new_continued:new'])
    })

    it('should count a continued segment for a local root with an extracted remote parent', () => {
      const parent = new TextMapPropagator(getConfig()).extract({
        'x-datadog-trace-id': '1234',
        'x-datadog-parent-id': '5678',
      })
      tracerMetrics.count.resetHistory()

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation', parent })

      sinon.assert.calledWithExactly(tracerMetrics.count, 'trace_segments_created', ['new_continued:continued'])
    })

    it('should not count child spans of a local parent', () => {
      const parent = new Span(tracer, processor, prioritySampler, { operationName: 'parent' })
      tracerMetrics.count.resetHistory()

      span = new Span(tracer, processor, prioritySampler, { operationName: 'child', parent: parent.context() })

      sinon.assert.neverCalledWith(tracerMetrics.count, 'trace_segments_created')
    })
  })

  it('should add itself to the context trace started spans', () => {
    span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

    assert.deepStrictEqual(span.context()._trace.started, [span])
  })

  it('should calculate its start time and duration relative to the trace start', () => {
    now.onFirstCall().returns(100)
    now.onSecondCall().returns(300)
    now.onThirdCall().returns(700)

    span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
    span.finish()

    assert.strictEqual(Math.round(span._startTime), 1500000000200)
    assert.strictEqual(Math.round(span._duration), 400)
  })

  it('should use the parent span to find the trace start', () => {
    now.onFirstCall().returns(100)
    now.onSecondCall().returns(100)

    const parent = new Span(tracer, processor, prioritySampler, {
      operationName: 'parent',
    })

    now.resetHistory()
    now.onFirstCall().returns(300)
    now.onSecondCall().returns(700)

    span = new Span(tracer, processor, prioritySampler, {
      operationName: 'operation',
      parent: parent.context(),
    })
    span.finish()

    assert.strictEqual(Math.round(span._startTime), 1500000000200)
    assert.strictEqual(Math.round(span._duration), 400)
  })

  it('should generate new timing when the parent was extracted', () => {
    const propagator = new TextMapPropagator(getConfig())
    const parent = propagator.extract({
      'x-datadog-trace-id': '1234',
      'x-datadog-parent-id': '5678',
    })

    now.onFirstCall().returns(100)
    now.onSecondCall().returns(300)
    now.onThirdCall().returns(700)

    span = new Span(tracer, processor, prioritySampler, {
      operationName: 'operation',
      parent,
    })
    span.finish()

    assert.strictEqual(Math.round(span._startTime), 1500000000200)
    assert.strictEqual(Math.round(span._duration), 400)
  })

  it('should use a parent context', () => {
    const parent = {
      _traceId: '123',
      _spanId: '456',
      _baggageItems: { foo: 'bar' },
      _trace: {
        started: ['span'],
        finished: [],
        tags: {},
        origin: 'synthetics',
      },
    }

    span = new Span(tracer, processor, prioritySampler, { operationName: 'operation', parent })

    assert.deepStrictEqual(span.context()._traceId, '123')
    assert.deepStrictEqual(span.context()._parentId, '456')
    assert.deepStrictEqual(span.context()._baggageItems, { foo: 'bar' })
    assert.strictEqual(span.context()._trace, parent._trace)
    assert.strictEqual(span.context()._isRemote, false)
  })

  it('should generate a 128-bit trace ID when configured', () => {
    span = new Span(tracer, processor, prioritySampler, {
      operationName: 'operation',
      traceId128BitGenerationEnabled: true,
    })

    assert.deepStrictEqual(span.context()._traceId, '123')
    const traceTags = span.context()._trace.tags
    assert.ok(Object.hasOwn(traceTags, '_dd.p.tid'), `Available keys: ${inspect(Object.keys(traceTags))}`)
    assert.match(traceTags['_dd.p.tid'], /^[a-f0-9]{8}0{8}$/)
  })

  it('should be published via dd-trace:span:start channel', () => {
    const onSpan = sinon.stub()
    startCh.subscribe(onSpan)

    const fields = {
      operationName: 'operation',
    }

    try {
      span = new Span(tracer, processor, prioritySampler, fields)

      sinon.assert.calledOnce(onSpan)
      assert.deepStrictEqual(onSpan.firstCall.args[0], { span, fields })
    } finally {
      startCh.unsubscribe(onSpan)
    }
  })

  describe('tracer', () => {
    it('should return its parent tracer', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      assert.strictEqual(span.tracer(), tracer)
    })
  })

  describe('setOperationName', () => {
    it('should set the operation name', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'foo' })
      span.setOperationName('bar')

      assert.strictEqual(span.context()._name, 'bar')
    })
  })

  describe('setBaggageItem', () => {
    it('should set a baggage item on the trace', () => {
      const parent = {
        traceId: '123',
        spanId: '456',
        _baggageItems: {},
        _trace: {
          started: ['span'],
          finished: ['span'],
        },
      }

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation', parent })
      span.setBaggageItem('foo', 'bar')

      assert.ok('foo' in span.context()._baggageItems)
      assert.strictEqual(span.context()._baggageItems.foo, 'bar')
      assert.ok(
        !('foo' in parent._baggageItems) || parent._baggageItems.foo !== 'bar',
        `Got parent._baggageItems: ${inspect(parent._baggageItems)}`
      )
    })

    it('should pass baggage items to future causal spans', () => {
      const parent = {
        traceId: '123',
        spanId: '456',
        _baggageItems: {
          foo: 'bar',
        },
        _trace: {
          started: ['span'],
          finished: ['span'],
        },
      }

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation', parent })

      assert.ok('foo' in span.context()._baggageItems)
      assert.strictEqual(span.context()._baggageItems.foo, 'bar')
    })
  })

  // TODO are these tests trivial?
  describe('links', () => {
    it('should allow links to be added', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const span2 = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      span.addLink({ context: span2.context() })
      assert.ok(Object.hasOwn(span, '_links'), `Available keys: ${inspect(Object.keys(span))}`)
      assert.strictEqual(span._links.length, 1)
    })

    it('sanitizes attributes', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const span2 = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      const attributes = {
        foo: 'bar',
        baz: 'qux',
      }
      span.addLink({ context: span2.context(), attributes })
      assert.deepStrictEqual(span._links[0].attributes, attributes)
    })

    it('sanitizes nested attributes', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const span2 = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      const attributes = {
        foo: true,
        bar: 'hi',
        baz: 1,
        qux: [1, 2, 3],
      }

      span.addLink({ context: span2.context(), attributes })
      assert.deepStrictEqual(span._links[0].attributes, {
        foo: 'true',
        bar: 'hi',
        baz: '1',
        'qux.0': '1',
        'qux.1': '2',
        'qux.2': '3',
      })
    })

    it('sanitizes invalid attributes', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const span2 = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const attributes = {
        foo: () => {},
        bar: Symbol('bar'),
        baz: 'valid',
      }

      span.addLink({ context: span2.context(), attributes })
      assert.deepStrictEqual(span._links[0].attributes, {
        baz: 'valid',
      })
    })

    const legacyAddLinkTest = DD_MAJOR < 6 ? it : it.skip
    legacyAddLinkTest('still accepts the deprecated (spanContext, attributes) form on v5', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const span2 = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      span.addLink(span2.context(), { foo: 'bar' })
      assert.strictEqual(span._links.length, 1)
      assert.deepStrictEqual(span._links[0].attributes, { foo: 'bar' })
    })

    it('seeds links from constructor fields.links and sanitizes their attributes', () => {
      const seed = new Span(tracer, processor, prioritySampler, { operationName: 'seed' })
      span = new Span(tracer, processor, prioritySampler, {
        operationName: 'with-links',
        links: [
          { context: seed.context(), attributes: { color: 'blue', extras: [1, 2] } },
          { context: seed.context(), attributes: undefined },
        ],
      })

      assert.strictEqual(span._links.length, 2)
      assert.deepStrictEqual(span._links[0].attributes, {
        color: 'blue',
        'extras.0': '1',
        'extras.1': '2',
      })
      assert.strictEqual(span._links[1].attributes, undefined)
    })
  })

  describe('span pointers', () => {
    it('should add a span pointer with a zero context', () => {
      // Override id stub for this test to return '0' when called with '0'
      id.withArgs('0').returns('0')

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      span.addSpanPointer('pointer_kind', 'd', 'abc123')
      assert.strictEqual(span._links.length, 1)
      assert.strictEqual(span._links[0].context.toTraceId(), '0')
      assert.strictEqual(span._links[0].context.toSpanId(), '0')
      assert.deepStrictEqual(span._links[0].attributes, {
        'ptr.kind': 'pointer_kind',
        'ptr.dir': 'd',
        'ptr.hash': 'abc123',
        'link.kind': 'span-pointer',
      })

      span.addSpanPointer('another_kind', 'd', '1234567')
      assert.strictEqual(span._links.length, 2)
      assert.deepStrictEqual(span._links[1].attributes, {
        'ptr.kind': 'another_kind',
        'ptr.dir': 'd',
        'ptr.hash': '1234567',
        'link.kind': 'span-pointer',
      })
      assert.strictEqual(span._links[1].context.toTraceId(), '0')
      assert.strictEqual(span._links[1].context.toSpanId(), '0')
    })
  })

  describe('events', () => {
    it('should add span events', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      span.addEvent('Web page unresponsive',
        { 'error.code': '403', 'unknown values': [1, ['h', 'a', [false]]] }, 1714536311886)
      span.addEvent('Web page loaded')
      span.addEvent('Button changed color', { colors: [112, 215, 70], 'response.time': 134.3, success: true })

      const events = span._events
      const expectedEvents = [
        {
          name: 'Web page unresponsive',
          startTime: 1714536311886,
          attributes: {
            'error.code': '403',
            'unknown values': [1],
          },
        },
        {
          name: 'Web page loaded',
          startTime: 1500000000000,
        },
        {
          name: 'Button changed color',
          attributes: {
            colors: [112, 215, 70],
            'response.time': 134.3,
            success: true,
          },
          startTime: 1500000000000,
        },
      ]
      assert.deepStrictEqual(events, expectedEvents)
    })

    it('should record exceptions as events', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      const error = new TypeError('payment declined')

      span.recordException(error, {
        handled: true,
        'exception.type': 'PaymentError',
        'exception.message': 'redacted',
        'exception.stacktrace': 'redacted',
      })

      assert.deepStrictEqual(span._events, [{
        name: 'exception',
        attributes: {
          'exception.type': 'PaymentError',
          'exception.message': 'redacted',
          'exception.stacktrace': 'redacted',
          handled: true,
        },
        startTime: 1500000000000,
      }])
      assert.strictEqual(span.context().getTag('error'), undefined)
      assert.strictEqual(span.context().getTag('error.type'), undefined)
    })

    it('should record the class name of an error subclass without its own name', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      class FooError extends Error {}

      span.recordException(new FooError('boom'))

      assert.strictEqual(span._events[0].attributes['exception.type'], 'FooError')
    })

    it('should record exception objects without optional fields', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })

      span.recordException({ message: 'payment declined' })

      assert.deepStrictEqual(span._events, [{
        name: 'exception',
        attributes: {
          'exception.message': 'payment declined',
        },
        startTime: 1500000000000,
      }])
      sinon.assert.notCalled(log.warn)
    })
  })

  describe('empty event and link attributes (end to end)', () => {
    // addEvent / addLink sanitize empty (and all-dropped) attribute sets to
    // `undefined` at the source, so format() and every 0.4 encoder path omit
    // the slot instead of emitting `"attributes":{}`. The encoders trust that
    // contract and skip the per-entry emptiness probe, so this guards the wire.
    const msgpack = require('@msgpack/msgpack')
    const format = require('../../src/span_format')
    // Real id (not the suite's string stub) so span-link contexts serialize.
    const RealSpan = require('../../src/opentracing/span')

    function buildSpan () {
      const span = new RealSpan(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.addEvent('empty', {})
      span.addEvent('all dropped', { nested: { not: 'allowed' } })
      span.addEvent('kept', { rating: 9 })
      span.addLink({ context: span.context(), attributes: {} })
      span.addLink({ context: span.context(), attributes: { nested: { not: 'allowed' } } })
      span.addLink({ context: span.context(), attributes: { color: 'blue' } })
      span.finish()
      return span
    }

    it('sanitizes empty and all-dropped attributes to undefined on the span', () => {
      const span = buildSpan()

      assert.strictEqual(span._events[0].attributes, undefined)
      assert.strictEqual(span._events[1].attributes, undefined)
      assert.deepStrictEqual(span._events[2].attributes, { rating: 9 })

      assert.strictEqual(span._links[0].attributes, undefined)
      assert.strictEqual(span._links[1].attributes, undefined)
      assert.deepStrictEqual(span._links[2].attributes, { color: 'blue' })
    })

    for (const nativeSpanEvents of [false, true]) {
      it(`omits empty attributes through format() + 0.4 encode (native span events: ${nativeSpanEvents})`, () => {
        const { AgentEncoder } = proxyquire('../../src/encode/0.4', {
          '../config': () => ({ DD_TRACE_NATIVE_SPAN_EVENTS: nativeSpanEvents }),
        })
        const encoder = new AgentEncoder({ flush () {} })

        encoder.encode([format(buildSpan())])
        const encoded = msgpack.decode(encoder.makePayload(), { useBigInt64: true })[0][0]

        const links = JSON.parse(encoded.meta['_dd.span_links'])
        assert.ok(!('attributes' in links[0]), 'empty link attributes must be omitted')
        assert.ok(!('attributes' in links[1]), 'all-dropped link attributes must be omitted')
        assert.deepStrictEqual(links[2].attributes, { color: 'blue' })

        const events = nativeSpanEvents ? encoded.span_events : JSON.parse(encoded.meta.events)
        assert.ok(!('attributes' in events[0]), 'empty event attributes must be omitted')
        assert.ok(!('attributes' in events[1]), 'all-dropped event attributes must be omitted')
        assert.ok('attributes' in events[2], 'kept event attributes must be present')
      })
    }

    it('encodes recorded exceptions without marking the span as errored', () => {
      const error = new TypeError('payment declined')
      const exceptionSpan = new RealSpan(tracer, processor, prioritySampler, { operationName: 'operation' })
      exceptionSpan.recordException(error, { handled: true })
      exceptionSpan.finish()

      const formatted = format(exceptionSpan)
      assert.strictEqual(formatted.error, 0)

      const { AgentEncoder } = proxyquire('../../src/encode/0.4', {
        '../config': () => ({ DD_TRACE_NATIVE_SPAN_EVENTS: false }),
      })
      const encoder = new AgentEncoder({ flush () {} })
      encoder.encode([formatted])

      const encoded = msgpack.decode(encoder.makePayload(), { useBigInt64: true })[0][0]
      const events = JSON.parse(encoded.meta.events)
      assert.strictEqual(events.length, 1)
      assert.strictEqual(events[0].name, 'exception')
      assert.strictEqual(typeof events[0].time_unix_nano, 'number')
      assert.deepStrictEqual(events[0].attributes, {
        'exception.type': 'TypeError',
        'exception.message': 'payment declined',
        'exception.stacktrace': error.stack,
        handled: true,
      })
    })
  })

  describe('getBaggageItem', () => {
    it('should get a baggage item', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span._spanContext._baggageItems.foo = 'bar'

      assert.strictEqual(span.getBaggageItem('foo'), 'bar')
    })
  })

  describe('getAllBaggageItems', () => {
    it('should get all baggage items', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      assert.strictEqual(span.getAllBaggageItems(), JSON.stringify({}))

      span._spanContext._baggageItems.foo = 'bar'
      span._spanContext._baggageItems.raccoon = 'cute'
      assert.strictEqual(span.getAllBaggageItems(), JSON.stringify({
        foo: 'bar',
        raccoon: 'cute',
      }))
    })
  })

  describe('removeBaggageItem', () => {
    it('should remove a baggage item', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span._spanContext._baggageItems.foo = 'bar'
      assert.strictEqual(span.getBaggageItem('foo'), 'bar')
      span.removeBaggageItem('foo')
      assert.strictEqual(span.getBaggageItem('foo'), undefined)
    })
  })

  describe('removeAllBaggageItems', () => {
    it('should remove all baggage items', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span._spanContext._baggageItems.foo = 'bar'
      span._spanContext._baggageItems.raccoon = 'cute'
      span.removeAllBaggageItems()
      assert.deepStrictEqual(span._spanContext._baggageItems, {})
    })
  })

  describe('setTag', () => {
    it('should set a tag', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.setTag('foo', 'bar')

      assert.strictEqual(span.context().getTag('foo'), 'bar')
      sinon.assert.notCalled(tagger.add)
      sinon.assert.notCalled(prioritySampler.sample)
    })

    it('should sample based on manual sampling tags', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.setTag(MANUAL_KEEP, true)

      assert.strictEqual(span.context().getTag(MANUAL_KEEP), true)
      sinon.assert.calledOnceWithExactly(prioritySampler.setPriorityFromTags, span, span.context().getTags())
    })

    it('should reapply all manual sampling tags so precedence is preserved', () => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.setTag(MANUAL_KEEP, true)
      span.setTag(MANUAL_DROP, true)

      sinon.assert.calledTwice(prioritySampler.setPriorityFromTags)
      assert.deepStrictEqual(prioritySampler.setPriorityFromTags.secondCall.args, [span, span.context().getTags()])
      assert.deepStrictEqual(prioritySampler.setPriorityFromTags.secondCall.args[1], {
        [MANUAL_KEEP]: true,
        [MANUAL_DROP]: true,
      })
    })

    it('should be published via dd-trace:span:tags:update channel', () => {
      const onTagsUpdate = sinon.stub()
      tagsUpdateCh.subscribe(onTagsUpdate)

      try {
        span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
        span.setTag('foo', 'bar')

        sinon.assert.calledOnceWithExactly(onTagsUpdate, span, 'dd-trace:span:tags:update')
      } finally {
        tagsUpdateCh.unsubscribe(onTagsUpdate)
      }
    })
  })

  describe('addTags', () => {
    beforeEach(() => {
      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
    })

    it('should add tags from an object without going through tagger.add', () => {
      span.addTags({ foo: 'bar', baz: 'qux' })

      assert.strictEqual(span.context().getTag('foo'), 'bar')
      assert.strictEqual(span.context().getTag('baz'), 'qux')
      sinon.assert.notCalled(tagger.add)
      sinon.assert.notCalled(prioritySampler.sample)
    })

    it('should ignore unsupported argument types', () => {
      const tagsBefore = { ...span.context().getTags() }
      span.addTags(42)
      span.addTags(null)
      span.addTags(undefined)

      assert.deepStrictEqual(span.context().getTags(), tagsBefore)
      sinon.assert.notCalled(tagger.add)
      sinon.assert.notCalled(prioritySampler.sample)
    })

    it('reapplies live tags only when the legacy v5 input contains sampling tags', () => {
      const legacyTagger = { add: sinon.spy(require('../../src/tagger').add) }
      const LegacySpan = proxyquire('../../src/opentracing/span', {
        perf_hooks: { performance: { now } },
        '../id': sinon.stub().returns('789'),
        '../log': log,
        '../tagger': legacyTagger,
        '../../../../version': { DD_MAJOR: 5 },
      })
      const legacySpan = new LegacySpan(tracer, processor, prioritySampler, { operationName: 'operation' })

      legacySpan.addTags(`${MANUAL_KEEP}:true`)

      assert.strictEqual(legacySpan.context().getTag(MANUAL_KEEP), 'true')
      sinon.assert.calledOnceWithExactly(
        prioritySampler.setPriorityFromTags,
        legacySpan,
        { [MANUAL_KEEP]: 'true' }
      )

      prioritySampler.setPriorityFromTags.resetHistory()
      legacySpan.addTags([{ [MANUAL_DROP]: true }])
      sinon.assert.calledOnceWithExactly(
        prioritySampler.setPriorityFromTags,
        legacySpan,
        legacySpan.context().getTags()
      )
      assert.deepStrictEqual(prioritySampler.setPriorityFromTags.firstCall.args[1], {
        [MANUAL_KEEP]: 'true',
        [MANUAL_DROP]: true,
      })
      prioritySampler.setPriorityFromTags.resetHistory()
      legacySpan.addTags('foo:bar')
      legacySpan.addTags([{ baz: 'qux' }])

      assert.strictEqual(legacySpan.context().getTag('foo'), 'bar')
      assert.strictEqual(legacySpan.context().getTag('baz'), 'qux')
      sinon.assert.notCalled(prioritySampler.setPriorityFromTags)
    })

    const v6AddTagsShape = DD_MAJOR >= 6 ? it : it.skip
    v6AddTagsShape('drops string and array inputs on v6', () => {
      const tagsBefore = { ...span.context().getTags() }
      span.addTags('foo:bar')
      span.addTags([{ baz: 'qux' }])

      assert.deepStrictEqual(span.context().getTags(), tagsBefore)
      sinon.assert.notCalled(tagger.add)
      sinon.assert.notCalled(prioritySampler.sample)
    })

    it('should sample based on manual sampling tags', () => {
      const tags = { [MANUAL_KEEP]: true }
      span.addTags(tags)

      assert.strictEqual(span.context().getTag(MANUAL_KEEP), true)
      sinon.assert.calledOnceWithExactly(prioritySampler.setPriorityFromTags, span, tags)
    })

    for (const [first, second, expected] of [
      [{ [MANUAL_KEEP]: true }, { [MANUAL_DROP]: true }, USER_KEEP],
      [{ [MANUAL_DROP]: true }, { [MANUAL_KEEP]: true }, USER_KEEP],
      [{ [MANUAL_DROP]: true }, { [SAMPLING_PRIORITY]: USER_KEEP }, USER_REJECT],
      [{ [MANUAL_KEEP]: true, [MANUAL_DROP]: true }, { [MANUAL_KEEP]: false }, USER_REJECT],
    ]) {
      it(`preserves priority ${expected} when adding ${JSON.stringify(second)} after ${JSON.stringify(first)}`, () => {
        const sampler = new PrioritySampler('test', { DD_TRACE_SAMPLE_RATE: 1 })
        const batched = new DatadogSpan(tracer, processor, sampler, { operationName: 'batched' })
        const combined = new DatadogSpan(tracer, processor, sampler, { operationName: 'combined' })

        batched.addTags(first)
        batched.addTags(second)
        combined.addTags({ ...first, ...second })

        assert.strictEqual(batched.context()._sampling.priority, expected)
        assert.strictEqual(combined.context()._sampling.priority, expected)
        assert.strictEqual(batched.context()._sampling.isProbabilityDecision, false)
      })
    }

    for (const key of [MANUAL_KEEP, MANUAL_DROP, SAMPLING_PRIORITY]) {
      it(`checks inherited ${key} while sampling only the live tag map`, () => {
        const tags = Object.create({ [key]: true })
        tags.foo = 'bar'

        span.addTags(tags)

        assert.deepStrictEqual(span.context().getTags(), { foo: 'bar' })
        sinon.assert.calledOnceWithExactly(prioritySampler.setPriorityFromTags, span, span.context().getTags())
      })

      it(`does not reapply sampling for an undefined ${key}`, () => {
        span.addTags({ [key]: undefined })

        sinon.assert.notCalled(prioritySampler.setPriorityFromTags)
      })
    }

    it('checks falsy sampling values on prototype-free tag maps', () => {
      const tags = Object.assign(Object.create(null), { [MANUAL_KEEP]: false })

      span.addTags(tags)

      sinon.assert.calledOnceWithExactly(prioritySampler.setPriorityFromTags, span, span.context().getTags())
    })

    it('should be published via dd-trace:span:tags:update channel', () => {
      const onTagsUpdate = sinon.stub()
      tagsUpdateCh.subscribe(onTagsUpdate)

      try {
        span.addTags({ foo: 'bar' })

        sinon.assert.calledOnceWithExactly(onTagsUpdate, span, 'dd-trace:span:tags:update')
      } finally {
        tagsUpdateCh.unsubscribe(onTagsUpdate)
      }
    })
  })

  describe('finish', () => {
    it('should add itself to the context trace finished spans', () => {
      processor.process.returns(Promise.resolve())

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.finish()

      assert.deepStrictEqual(span.context()._trace.finished, [span])
    })

    it('should record the span', () => {
      processor.process.returns(Promise.resolve())

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.finish()

      sinon.assert.calledWith(processor.process, span)
    })

    it('should not record the span if already finished', () => {
      processor.process.returns(Promise.resolve())

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.finish()
      span.finish()

      sinon.assert.calledOnce(processor.process)
    })

    it('should add _dd.integration', () => {
      processor.process.returns(Promise.resolve())

      span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
      span.finish()

      assertObjectContains(span._spanContext.getTags(), { '_dd.integration': 'opentracing' })
    })

    describe('tracePropagationBehaviorExtract and Baggage', () => {
      let parent

      beforeEach(() => {
        parent = {
          traceId: '123',
          spanId: '456',
          _baggageItems: {
            foo: 'bar',
          },
          _trace: {
            started: ['span'],
            finished: ['span'],
          },
          _isRemote: true,
        }
      })

      it('should not propagate baggage items when Trace_Propagation_Behavior_Extract is set to ignore', () => {
        tracer = { _config: { ...getConfig(), DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT: 'ignore' } }
        span = new Span(tracer, processor, prioritySampler, { operationName: 'operation', parent })
        assert.deepStrictEqual(span._spanContext._baggageItems, {})
      })

      it('should propagate baggage items when Trace_Propagation_Behavior_Extract is set to restart', () => {
        tracer = { _config: { ...getConfig(), DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT: 'restart' } }
        span = new Span(tracer, processor, prioritySampler, { operationName: 'operation', parent })
        assert.deepStrictEqual(span._spanContext._baggageItems, { foo: 'bar' })
      })

      it('should start with empty baggage on restart when there is no parent to inherit from', () => {
        tracer = { _config: { ...getConfig(), DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT: 'restart' } }
        span = new Span(tracer, processor, prioritySampler, { operationName: 'operation' })
        assert.deepStrictEqual(span._spanContext._baggageItems, {})
      })
    })
  })
})
