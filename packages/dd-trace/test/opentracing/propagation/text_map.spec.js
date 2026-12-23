'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { channel } = require('dc-polyfill')

const { assertObjectContains } = require('../../../../../integration-tests/helpers')
require('../../setup/core')
const { getConfigFresh } = require('../../helpers/config')
const { DD_MAJOR } = require('../../../../../version')
const id = require('../../../src/id')
const SpanContext = require('../../../src/opentracing/span_context')
const TraceState = require('../../../src/opentracing/propagation/tracestate')
const { setBaggageItem, getBaggageItem, getAllBaggageItems, removeAllBaggageItems } = require('../../../src/baggage')
const { AUTO_KEEP, AUTO_REJECT, USER_KEEP, USER_REJECT } = require('../../../../../ext/priority')
const {
  SAMPLING_MECHANISM_MANUAL,
  SAMPLING_MECHANISM_APPSEC,
  SAMPLING_MECHANISM_AI_GUARD,
} = require('../../../src/constants')

// v5 spells single-header B3 propagation as `'b3 single header'`; v6+ reuses `'b3'` for it.
const B3_SINGLE_STYLE = DD_MAJOR >= 6 ? 'b3' : 'b3 single header'
const B3_MULTI_STYLE = DD_MAJOR >= 6 ? 'b3multi' : 'b3'

const injectCh = channel('dd-trace:span:inject')
const extractCh = channel('dd-trace:span:extract')

/**
 * @typedef {object} TraceTagInjection
 * @property {SpanContext} spanContext
 * @property {Array<string | undefined>} [traceTagReplacements]
 * @property {number} [optionalTraceTagCount]
 */

describe('TextMapPropagator', () => {
  let TextMapPropagator
  let propagator
  let textMap
  let baggageItems
  let config
  let log
  let telemetryMetrics

  const createContext = (params = {}) => {
    const trace = { started: [], finished: [], tags: {} }
    return new SpanContext({
      traceId: id('123', 10),
      spanId: id('456', 10),
      isRemote: params.isRemote === undefined ? true : params.isRemote,
      baggageItems,
      ...params,
      trace: {
        ...trace,
        ...params.trace,
      },
    })
  }

  beforeEach(() => {
    log = {
      debug: sinon.spy(),
      warn: sinon.spy(),
    }
    telemetryMetrics = {
      manager: {
        namespace: sinon.stub().returns({
          count: sinon.stub().returns({
            inc: sinon.spy(),
          }),
        }),
      },
    }
    TextMapPropagator = proxyquire('../../../src/opentracing/propagation/text_map', {
      '../../log': log,
      '../../telemetry/metrics': telemetryMetrics,
    })
    config = getConfigFresh({ DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH: 512 })
    propagator = new TextMapPropagator(config)
    textMap = {
      'x-datadog-trace-id': '123',
      'x-datadog-parent-id': '456',
      'ot-baggage-foo': 'bar',
      baggage: 'foo=bar',
    }
    baggageItems = {}
  })

  it('should expose only the propagation boundary', () => {
    assert.deepStrictEqual(
      Object.getOwnPropertyNames(TextMapPropagator.prototype),
      ['constructor', 'inject', 'extract']
    )
  })

  describe('inject', () => {
    beforeEach(() => {
      removeAllBaggageItems()

      baggageItems = {
        foo: 'bar',
      }
    })

    /**
     * @param {SpanContext} spanContext
     * @param {Record<string, string>} carrier
     * @param {Array<string | undefined>} traceTagReplacements
     * @param {number} [optionalTraceTagCount]
     */
    function injectTraceTagReplacements (spanContext, carrier, traceTagReplacements, optionalTraceTagCount) {
      /** @param {TraceTagInjection} injection */
      function onSpanInject (injection) {
        injection.traceTagReplacements = traceTagReplacements
        if (optionalTraceTagCount !== undefined) {
          injection.optionalTraceTagCount = optionalTraceTagCount
        }
      }
      injectCh.subscribe(onSpanInject)
      try {
        propagator.inject(spanContext, carrier)
      } finally {
        injectCh.unsubscribe(onSpanInject)
      }
    }

    it('should not crash without spanContext', () => {
      const carrier = {}
      propagator.inject(null, carrier)
    })

    it('should not crash without carrier', () => {
      const spanContext = createContext()
      propagator.inject(spanContext, null)
    })

    it('should inject the span context into the carrier', () => {
      /** @type {Record<string, unknown>} */
      const carrier = {}
      const spanContext = createContext()

      propagator.inject(spanContext, carrier)

      assert.ok('x-datadog-trace-id' in carrier)
      assert.strictEqual(carrier['x-datadog-trace-id'], '123')
      assert.ok('x-datadog-parent-id' in carrier)
      assert.strictEqual(carrier['x-datadog-parent-id'], '456')
      assert.ok('ot-baggage-foo' in carrier)
      assert.strictEqual(carrier['ot-baggage-foo'], 'bar')
      assert.strictEqual(carrier.baggage, undefined)
    })

    it('should log injection through the managed field projection', () => {
      const carrier = {}
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['datadog']

      propagator.inject(createContext(), carrier)

      sinon.assert.called(log.debug)
      assert.strictEqual(log.debug.lastCall.args[0](), [
        'Inject into carrier:',
        '{"x-datadog-trace-id":"123","x-datadog-parent-id":"456"}.',
      ].join(' '))
    })

    it('should handle non-string values', () => {
      const carrier = {}
      const baggageItems = {
        number: 1.23,
        bool: true,
        array: ['foo', 'bar'],
        object: {},
      }
      const spanContext = createContext({ baggageItems })

      propagator.inject(spanContext, carrier)

      assertObjectContains(carrier, {
        'ot-baggage-number': '1.23',
        'ot-baggage-bool': 'true',
        'ot-baggage-array': 'foo,bar',
        'ot-baggage-object': '[object Object]',
      })
      assert.strictEqual(carrier.baggage, undefined)
    })

    it('should skip legacy baggage items that cannot be encoded as a valid HTTP header name', () => {
      const carrier = {}
      const tracerMetrics = telemetryMetrics.manager.namespace('tracers')
      const spanContext = createContext({
        baggageItems: {
          ok: 'yes',
          'not ok': 'no',
        },
      })

      propagator.inject(spanContext, carrier)

      assert.strictEqual(carrier['ot-baggage-ok'], 'yes')
      assert.strictEqual(carrier['ot-baggage-not ok'], undefined)

      sinon.assert.calledWith(tracerMetrics.count, 'context_header_style.malformed', ['header_style:baggage'])
      sinon.assert.called(tracerMetrics.count().inc)
    })

    it('should encode legacy baggage values that are not valid HTTP header content', () => {
      const carrier = {}
      const value = 'foo@2025.0122.110223\n'
      const spanContext = createContext({
        baggageItems: {
          'sentry-release': value,
        },
      })

      propagator.inject(spanContext, carrier)

      assert.strictEqual(carrier['ot-baggage-sentry-release'], encodeURIComponent(value))
      assert.ok(
        !carrier['ot-baggage-sentry-release'].includes('\n'),
        `Got: ${inspect(carrier['ot-baggage-sentry-release'])}`
      )
    })

    it('should handle special characters in baggage', () => {
      const carrier = {}
      // W3C baggage keys must be RFC7230 tokens; keep special chars in the value.
      setBaggageItem('special', '",;\\🐶é我')
      propagator.inject(undefined, carrier)
      assert.strictEqual(carrier.baggage, 'special=%22%2C%3B%5C%F0%9F%90%B6%C3%A9%E6%88%91')
    })

    it('should not accept special characters in baggage key', () => {
      const tracerMetrics = telemetryMetrics.manager.namespace('tracers')

      const carrier = {}
      // W3C baggage keys must be RFC7230 tokens; keep special chars in the value.
      setBaggageItem('",;\\()/:<=>?@[]{}🐶é我', 'test value')
      propagator.inject(undefined, carrier)
      assert.strictEqual(carrier.baggage, undefined)

      sinon.assert.notCalled(tracerMetrics.count)
    })

    it('should drop excess baggage items when there are too many pairs', () => {
      /** @type {Record<string, unknown>} */
      const carrier = {}
      for (let i = 0; i < config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS + 1; i++) {
        setBaggageItem(`key-${i}`, String(i))
      }
      propagator.inject(undefined, carrier)
      const baggage = carrier.baggage
      if (typeof baggage !== 'string') {
        throw new Error('Expected baggage header to be a string')
      }
      assert.strictEqual(baggage.split(',').length, config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS)
    })

    it('should drop excess baggage items when the resulting baggage header contains many bytes', () => {
      const carrier = {}
      setBaggageItem('raccoon', 'chunky')
      setBaggageItem('foo', Buffer.alloc(config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES).toString())

      propagator.inject(undefined, carrier)
      assert.strictEqual(carrier.baggage, 'raccoon=chunky')
    })

    it('should inject an existing sampling priority', () => {
      const carrier = {}
      const spanContext = createContext({
        sampling: {
          priority: 0,
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok('x-datadog-sampling-priority' in carrier)
      assert.strictEqual(carrier['x-datadog-sampling-priority'], '0')
    })

    it('should inject the origin', () => {
      const carrier = {}
      const spanContext = createContext({
        trace: {
          origin: 'synthetics',
          tags: {},
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok('x-datadog-origin' in carrier)
      assert.strictEqual(carrier['x-datadog-origin'], 'synthetics')
    })

    it('should inject trace tags prefixed for propagation', () => {
      const carrier = {}
      const spanContext = createContext({
        trace: {
          tags: {
            '_dd.p.foo': 'foo',
            bar: 'bar',
            '_dd.p.baz': 'baz',
          },
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok('x-datadog-tags' in carrier)
      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.foo=foo,_dd.p.baz=baz')
    })

    it('should drop trace tags if too large', () => {
      const carrier = {}
      const spanContext = createContext({
        trace: {
          tags: {
            '_dd.p.foo': 'a'.repeat(512),
          },
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok(!('x-datadog-tags' in carrier))
    })

    it('should drop trace tags if value is invalid', () => {
      const carrier = {}
      const spanContext = createContext({
        trace: {
          tags: {
            '_dd.p.foo': 'hélicoptère',
          },
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok(!('x-datadog-tags' in carrier))
    })

    it('should drop trace tags if key is invalid', () => {
      const carrier = {}
      const spanContext = createContext({
        trace: {
          tags: {
            _ddupefoo: 'value',
          },
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok(!('x-datadog-tags' in carrier))
    })

    it('should drop trace tags if disabled', () => {
      config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = 0

      const carrier = {}
      const spanContext = createContext({
        trace: {
          tags: {
            '_dd.p.foo': 'hélicoptère',
          },
        },
      })

      propagator.inject(spanContext, carrier)

      assert.ok(!('x-datadog-tags' in carrier))
    })

    it('should inject the trace B3 headers', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
        parentId: id('0000000000000789'),
        sampling: {
          priority: USER_KEEP,
        },
      })

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3multi']

      propagator.inject(spanContext, carrier)

      assert.ok('x-b3-traceid' in carrier)
      assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
      assert.ok('x-b3-spanid' in carrier)
      assert.strictEqual(carrier['x-b3-spanid'], '0000000000000456')
      assert.ok('x-b3-parentspanid' in carrier)
      assert.strictEqual(carrier['x-b3-parentspanid'], '0000000000000789')
      assert.ok('x-b3-sampled' in carrier)
      assert.strictEqual(carrier['x-b3-sampled'], '1')
      assert.ok('x-b3-flags' in carrier)
      assert.strictEqual(carrier['x-b3-flags'], '1')
    })

    it('should inject the 128-bit trace ID in B3 headers when available as tag', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        trace: {
          tags: {
            '_dd.p.tid': '0000000000000234',
          },
        },
      })

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3multi']

      propagator.inject(spanContext, carrier)

      assert.ok('x-b3-traceid' in carrier)
      assert.strictEqual(carrier['x-b3-traceid'], '00000000000002340000000000000123')
    })

    it('should inject the 128-bit trace ID in B3 headers when available as ID', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('00000000000002340000000000000123'),
        trace: {
          tags: {
            '_dd.p.tid': '0000000000000234',
          },
        },
      })

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3multi']

      propagator.inject(spanContext, carrier)

      assert.ok('x-b3-traceid' in carrier)
      assert.strictEqual(carrier['x-b3-traceid'], '00000000000002340000000000000123')
    })

    it('should inject the traceparent header', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('1111aaaa2222bbbb3333cccc4444dddd', 16),
        spanId: id('5555eeee6666ffff', 16),
        sampling: {
          priority: USER_KEEP,
          mechanism: SAMPLING_MECHANISM_MANUAL,
        },
        tracestate: TraceState.fromString('other=bleh,dd=s:2;o:foo_bar_;t.dm:-4'),
        isRemote: false,
      })
      // Include invalid characters to verify underscore conversion
      spanContext._trace.origin = 'foo,bar='
      spanContext._trace.tags['_dd.p.foo bar,baz='] = 'abc~!@#$%^&*()_+`-='

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      propagator.inject(spanContext, carrier)
      assert.strictEqual(spanContext._isRemote, false)

      assert.ok('traceparent' in carrier)
      assert.strictEqual(carrier.traceparent, '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01')
      assert.ok('tracestate' in carrier)
      assert.strictEqual(
        carrier.tracestate,
        'dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;p:5555eeee6666ffff;s:2;o:foo_bar~;t.dm:-4,other=bleh'
      )
    })

    it('should remove optional Datadog fields that exceed the tracestate member limit', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('1111aaaa2222bbbb3333cccc4444dddd', 16),
        spanId: id('5555eeee6666ffff', 16),
        sampling: {
          priority: USER_KEEP,
          mechanism: SAMPLING_MECHANISM_MANUAL,
        },
        trace: {
          tags: {
            '_dd.p.keep': 'ok',
            '_dd.p.large': 'x'.repeat(220),
          },
        },
        isRemote: false,
      })
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      propagator.inject(spanContext, carrier)

      const tracestate = TraceState.fromString(carrier.tracestate)
      tracestate.forVendor('dd', state => {
        assert.strictEqual(state.get('p'), '5555eeee6666ffff')
        assert.strictEqual(state.get('s'), '2')
        assert.strictEqual(state.get('t.dm'), '-4')
        assert.strictEqual(state.get('t.keep'), 'ok')
        assert.strictEqual(state.get('t.large'), undefined)
      })
    })

    it('should skip injection of B3 headers without the feature flag', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
      })

      propagator.inject(spanContext, carrier)

      assert.ok(!('x-b3-traceid' in carrier))
    })

    it(`should inject the b3 single header when style is "${B3_SINGLE_STYLE}"`, () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
        sampling: { priority: USER_KEEP },
      })

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = [B3_SINGLE_STYLE]

      propagator.inject(spanContext, carrier)

      assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1')
      assert.ok(!('x-b3-traceid' in carrier))
    })

    it('should inject the optional parent ID into the b3 single header', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
        parentId: id('0000000000000789'),
        sampling: { priority: USER_KEEP },
      })
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = [B3_SINGLE_STYLE]

      propagator.inject(spanContext, carrier)

      assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1-0000000000000789')
    })

    if (DD_MAJOR >= 6) {
      it('should treat inject:["b3"] as the single-header form on v6+', () => {
        const carrier = {}
        const spanContext = createContext({
          traceId: id('0000000000000123'),
          spanId: id('0000000000000456'),
          sampling: { priority: USER_KEEP },
        })

        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']

        propagator.inject(spanContext, carrier)

        assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1')
        assert.ok(!('x-b3-traceid' in carrier))
      })

      it('should treat inject:["b3multi"] as the multi-header form on v6+', () => {
        const carrier = {}
        const spanContext = createContext({
          traceId: id('0000000000000123'),
          spanId: id('0000000000000456'),
          sampling: { priority: USER_KEEP },
        })

        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3multi']

        propagator.inject(spanContext, carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier['x-b3-spanid'], '0000000000000456')
        assert.ok(!('b3' in carrier))
      })

      it('should treat inject:["b3 single header"] as the single-header form on v6+', () => {
        const carrier = {}
        const spanContext = createContext({
          traceId: id('0000000000000123'),
          spanId: id('0000000000000456'),
          sampling: { priority: USER_KEEP },
        })

        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3 single header']

        propagator.inject(spanContext, carrier)

        assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1')
        assert.ok(!('x-b3-traceid' in carrier))
      })
    }

    it('should skip injection of traceparent header without the feature flag', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
      })

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = []

      propagator.inject(spanContext, carrier)

      assert.ok(!('traceparent' in carrier))
    })

    it('should preserve other tracestate vendors when APM tracing is disabled', () => {
      const carrier = {}
      const spanContext = createContext({
        tracestate: TraceState.fromString('other=value,dd=s:1'),
      })
      config.tracing.DD_APM_TRACING_ENABLED = false
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      propagator.inject(spanContext, carrier)

      assert.strictEqual(carrier.traceparent, undefined)
      assert.strictEqual(carrier.tracestate, 'other=value')
    })

    it('should skip injection of datadog headers without the feature flag', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
      })

      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = []

      const injectedCarrier = propagator.inject(spanContext, carrier)

      assert.strictEqual(injectedCarrier, carrier)
      assert.ok(!('x-datadog-trace-id' in carrier))
      assert.ok(!('x-datadog-parent-id' in carrier))
      assert.ok(!('x-datadog-sampling-priority' in carrier))
      assert.ok(!('x-datadog-origin' in carrier))
      assert.ok(!('x-datadog-tags' in carrier))
    })

    describe('return value', () => {
      it('returns a lazily created carrier when datadog headers are written', () => {
        const carrier = propagator.inject(createContext())

        assert.ok(carrier)
        assert.ok('x-datadog-trace-id' in carrier)
      })

      it('returns the provided carrier when datadog headers are written', () => {
        const carrier = {}

        assert.strictEqual(propagator.inject(createContext(), carrier), carrier)
      })

      it('returns undefined when no style writes and there is no baggage', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = []
        config.baggage.DD_TRACE_LEGACY_BAGGAGE_ENABLED = false
        baggageItems = {}

        assert.strictEqual(propagator.inject(createContext()), undefined)
      })

      it('returns a lazily created carrier when only baggage is written', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['baggage']
        setBaggageItem('foo', 'bar')

        // No spanContext: the datadog/b3/traceparent styles are skipped, baggage still runs.
        const carrier = propagator.inject(null)

        assert.ok(carrier)
        assert.strictEqual(carrier.baggage, 'foo=bar')
      })

      it('returns undefined when the carrier is null', () => {
        assert.strictEqual(propagator.inject(createContext(), null), undefined)
      })
    })

    it('should serialize injection-local trace tags without mutating the span context', () => {
      const carrier = {}
      const spanContext = createContext({
        traceId: id('0000000000000123'),
        spanId: id('0000000000000456'),
      })

      /** @param {TraceTagInjection} injection */
      function onSpanInject (injection) {
        assert.strictEqual(injection.spanContext, spanContext)
        injection.traceTagReplacements = ['_dd.p.test', 'value']
      }
      injectCh.subscribe(onSpanInject)

      propagator.inject(spanContext, carrier)

      try {
        assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.test=value')
        assert.strictEqual(spanContext._trace.tags['_dd.p.test'], undefined)
      } finally {
        injectCh.unsubscribe(onSpanInject)
      }
    })

    it('should match replacement keys only at key positions', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['datadog', 'tracecontext']
      const carrier = {}
      const spanContext = createContext({
        isRemote: false,
        trace: { tags: { '_dd.p.test': 'original' } },
      })

      injectTraceTagReplacements(spanContext, carrier, ['_dd.p.other', '_dd.p.test'])

      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.test=original,_dd.p.other=_dd.p.test')
      assert.ok(carrier.tracestate.includes('t.test:original'))
      assert.ok(carrier.tracestate.includes('t.other:_dd.p.test'))
    })

    it('should serialize injection-local trace tags to tracestate', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']
      const carrier = {}
      const spanContext = createContext({ isRemote: false })

      injectTraceTagReplacements(spanContext, carrier, ['_dd.p.test', 'value'])

      assert.strictEqual(carrier['x-datadog-tags'], undefined)
      assert.ok(carrier.tracestate.includes('t.test:value'))
      assert.strictEqual(spanContext._trace.tags['_dd.p.test'], undefined)
    })

    it('should remove injection-local trace tags from each configured format', () => {
      const carrier = {}
      const spanContext = createContext({
        isRemote: false,
        trace: { tags: { '_dd.p.remove': 'value' } },
        tracestate: TraceState.fromString('dd=t.remove:value'),
      })

      injectTraceTagReplacements(spanContext, carrier, [
        '_dd.p.remove', undefined,
        'not.propagated', 'value',
      ])

      assert.strictEqual(carrier['x-datadog-tags'], undefined)
      assert.ok(!carrier.tracestate.includes('t.remove:'))
      assert.ok(!carrier.tracestate.includes('not.propagated'))
      assert.strictEqual(spanContext._tracestate.toString(), 'dd=t.remove:value')
    })

    it('should reject an invalid injection-local trace tag', () => {
      const carrier = {}

      injectTraceTagReplacements(createContext(), carrier, ['_dd.p.test', 'hélicoptère'])

      assert.strictEqual(carrier['x-datadog-tags'], undefined)
    })

    it('should include only optional trace tags that fit the length limit', () => {
      config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = 40
      const carrier = {}

      const spanContext = createContext({ trace: { tags: { '_dd.p.required': 'original' } } })
      injectTraceTagReplacements(spanContext, carrier, [
        '_dd.p.required', 'replacement',
        '_dd.p.first', '1',
        '_dd.p.second', '2',
      ], 2)

      assert.strictEqual(carrier['x-datadog-tags'], '_dd.p.required=replacement,_dd.p.first=1')
    })

    it('should keep required injection-local trace tags when pruning tracestate', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']
      const carrier = {}
      const spanContext = createContext({
        isRemote: false,
        trace: { tags: { '_dd.p.ordinary': 'o'.repeat(150) } },
      })

      injectTraceTagReplacements(spanContext, carrier, [
        '_dd.p.required', 'r'.repeat(80),
        '_dd.p.optional', 'x'.repeat(20),
      ], 1)

      assert.ok(!carrier.tracestate.includes('t.ordinary:'))
      assert.ok(!carrier.tracestate.includes('t.optional:'))
      assert.ok(carrier.tracestate.includes(`t.required:${'r'.repeat(80)}`))
    })

    it('should remove stale Datadog state when required injection-local trace tags exceed the member limit', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']
      const carrier = {}
      const spanContext = createContext({
        isRemote: false,
        tracestate: TraceState.fromString('dd=p:0123456789abcdef;s:1;t.dm:-3;t.old:value,other=ok'),
      })

      injectTraceTagReplacements(spanContext, carrier, ['_dd.p.required', 'r'.repeat(240)])

      assert.ok(!carrier.tracestate.includes('t.required:'))
      assert.strictEqual(carrier.tracestate, 'other=ok')
    })

    it('should not publish when nothing was injected', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = []
      config.baggage.DD_TRACE_LEGACY_BAGGAGE_ENABLED = false
      baggageItems = {}
      const onSpanInject = sinon.stub()
      injectCh.subscribe(onSpanInject)

      try {
        assert.strictEqual(propagator.inject(createContext()), undefined)
        sinon.assert.notCalled(onSpanInject)
      } finally {
        injectCh.unsubscribe(onSpanInject)
      }
    })

    describe('baggage telemetry metrics', () => {
      let tracerMetrics

      beforeEach(() => {
        // Get the mocked tracer metrics instance
        tracerMetrics = telemetryMetrics.manager.namespace('tracers')
      })

      it('should track baggage injection metric when baggage is successfully injected', () => {
        const carrier = {}
        setBaggageItem('test-key', 'test-value')

        propagator.inject(undefined, carrier)

        sinon.assert.calledWith(tracerMetrics.count, 'context_header_style.injected', ['header_style:baggage'])
        sinon.assert.called(tracerMetrics.count().inc)
        assert.strictEqual(carrier.baggage, 'test-key=test-value')
      })

      it('should track truncation metric when baggage item count exceeds limit', () => {
        const carrier = {}
        const originalMaxItems = config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS
        config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS = 2

        // Add 3 items to exceed the limit
        setBaggageItem('key1', 'value1')
        setBaggageItem('key2', 'value2')
        setBaggageItem('key3', 'value3')

        propagator.inject(undefined, carrier)

        sinon.assert.calledWith(tracerMetrics.count,
          'context_header.truncated',
          ['truncation_reason:baggage_item_count_exceeded']
        )
        sinon.assert.called(tracerMetrics.count().inc)

        // Restore original config
        config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS = originalMaxItems
      })

      it('should track truncation metric when baggage byte count exceeds limit', () => {
        const carrier = {}
        const originalMaxBytes = config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES
        config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES = 50

        // Add a large value to exceed byte limit
        setBaggageItem('small-key', 'a'.repeat(100))

        propagator.inject(undefined, carrier)

        sinon.assert.calledWith(tracerMetrics.count,
          'context_header.truncated',
          ['truncation_reason:baggage_byte_count_exceeded']
        )
        sinon.assert.called(tracerMetrics.count().inc)

        // Restore original config
        config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES = originalMaxBytes
      })
    })
  })

  describe('extract', () => {
    it('should return null instead of throwing when the carrier is undefined', () => {
      setBaggageItem('stale', 'leftover')

      assert.strictEqual(propagator.extract(undefined), null)
      assert.deepStrictEqual(getAllBaggageItems(), {})
    })

    it('should return null instead of throwing when the carrier is null', () => {
      setBaggageItem('stale', 'leftover')

      assert.strictEqual(propagator.extract(null), null)
      assert.deepStrictEqual(getAllBaggageItems(), {})
    })

    it('should clear pre-existing baggage when the carrier is a primitive', () => {
      setBaggageItem('stale', 'leftover')
      const outboundCarrier = {}

      assert.strictEqual(propagator.extract('payload'), null)
      propagator.inject(undefined, outboundCarrier)

      assert.deepStrictEqual(getAllBaggageItems(), {})
      assert.strictEqual(outboundCarrier.baggage, undefined)
    })

    it('should return null when the carrier is not an object', () => {
      const carrier = Object.assign(() => {}, textMap)

      assert.strictEqual(propagator.extract(carrier), null)
    })

    it('should extract a span context from the carrier', () => {
      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext.toTraceId(), carrier['x-datadog-trace-id'])
      assert.strictEqual(spanContext.toSpanId(), carrier['x-datadog-parent-id'])
      assert.strictEqual(spanContext._baggageItems.foo, carrier['ot-baggage-foo'])
      assert.deepStrictEqual(spanContext._baggageItems, { foo: 'bar' })
      assert.deepStrictEqual(getAllBaggageItems(), { foo: 'bar' })
      assert.strictEqual(spanContext._isRemote, true)
    })

    it('should extract opentracing baggage when baggage is not a propagation style ', () => {
      config = getConfigFresh({
        tracePropagationStyle: {
          extract: ['datadog', 'tracecontext'],
          inject: ['datadog', 'tracecontext'],
        },
      })
      propagator = new TextMapPropagator(config)
      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext.toTraceId(), carrier['x-datadog-trace-id'])
      assert.strictEqual(spanContext.toSpanId(), carrier['x-datadog-parent-id'])
      assert.strictEqual(spanContext._baggageItems.foo, carrier['ot-baggage-foo'])
      assert.deepStrictEqual(spanContext._baggageItems, { foo: 'bar' })
      assert.deepStrictEqual(getAllBaggageItems(), {})
      assert.strictEqual(spanContext._isRemote, true)
    })

    it('should extract legacy baggage for a tracecontext winner', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']
      const carrier = {
        traceparent: '00-0000000000000000000000000000007b-0000000000000456-01',
        'ot-baggage-foo': 'bar',
      }

      const spanContext = propagator.extract(carrier)

      assert.deepStrictEqual(spanContext._baggageItems, { foo: 'bar' })
    })

    it('should not extract legacy baggage for a B3 winner', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['b3multi']
      const carrier = {
        'x-b3-traceid': '0000000000000123',
        'x-b3-spanid': '0000000000000456',
        'ot-baggage-foo': 'bar',
      }

      const spanContext = propagator.extract(carrier)

      assert.deepStrictEqual(spanContext._baggageItems, {})
    })

    it('should extract otel baggage items with special characters', () => {
      config = getConfigFresh()
      propagator = new TextMapPropagator(config)
      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'special=%22%2C%3B%5C',
      }
      const spanContext = propagator.extract(carrier)
      assert.deepStrictEqual(spanContext._baggageItems, {})
      assert.deepStrictEqual(getAllBaggageItems(), { special: '",;\\' })
    })

    it('should substitute U+FFFD for percent-encoded sequences that are not valid UTF-8', () => {
      // %C3 starts a 2-byte UTF-8 sequence; %28 is '(' and not a continuation byte.
      // Per W3C Baggage 3.3.1.3 the bad sequence MUST be replaced with U+FFFD.
      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'k=%C3%28,valid=ok',
      }
      propagator.extract(carrier)
      assert.deepStrictEqual(getAllBaggageItems(), { k: '\uFFFD(', valid: 'ok' })
    })

    it('should not extract baggage when the header is malformed', () => {
      const carrierA = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'no-equal-sign,foo=gets-dropped-because-previous-pair-is-malformed',
      }
      const spanContextA = propagator.extract(carrierA)
      assert.deepStrictEqual(spanContextA._baggageItems, {})
      assert.deepStrictEqual(getAllBaggageItems(), {})

      const carrierB = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'foo=gets-dropped-because-subsequent-pair-is-malformed,=',
      }
      const spanContextB = propagator.extract(carrierB)
      assert.deepStrictEqual(spanContextB._baggageItems, {})
      assert.deepStrictEqual(getAllBaggageItems(), {})

      const carrierC = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: '=no-key',
      }
      const spanContextC = propagator.extract(carrierC)
      assert.deepStrictEqual(spanContextC._baggageItems, {})
      assert.deepStrictEqual(getAllBaggageItems(), {})

      const carrierD = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'no-value=',
      }
      const spanContextD = propagator.extract(carrierD)
      assert.deepStrictEqual(spanContextD._baggageItems, {})
      assert.deepStrictEqual(getAllBaggageItems(), {})
    })

    it('should not extract metadata properties from baggage', () => {
      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'name=  test value;prop=1; prop2=2',
      }
      const spanContext = propagator.extract(carrier)
      assert.deepStrictEqual(spanContext._baggageItems, {})
      assert.deepStrictEqual(getAllBaggageItems(), { name: 'test value' })
    })

    it('should skip empty members and preserve equals signs in baggage values', () => {
      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: ', ,;prop=1,foo=a=b;prop=1,,bar=baz,',
      }

      propagator.extract(carrier)

      assert.deepStrictEqual(getAllBaggageItems(), { foo: 'a=b', bar: 'baz' })
    })

    it('should add baggage items to span tags', () => {
      // should add baggage with default keys
      let carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'user.id=capybara,session.id=987,account.id=789,nonDefaultKey=shouldBeIgnored',
      }
      const spanContextA = propagator.extract(carrier)
      assert.deepStrictEqual(spanContextA._trace.tags, {
        'baggage.user.id': 'capybara',
        'baggage.session.id': '987',
        'baggage.account.id': '789',
      })

      // should add baggage with case sensitive keys
      carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'user.id=capybara,sesSion.id=987,account.id=789',
      }
      const spanContextB = propagator.extract(carrier)
      assert.deepStrictEqual(spanContextB._trace.tags, {
        'baggage.user.id': 'capybara',
        'baggage.account.id': '789',
      })

      // should not add baggage when key list is empty
      config = getConfigFresh({
        baggageTagKeys: [],
      })
      propagator = new TextMapPropagator(config)
      const spanContextC = propagator.extract(carrier)
      assert.deepStrictEqual(spanContextC._trace.tags, {})

      // should not add baggage when key list does not contain the key
      config = getConfigFresh({
        baggageTagKeys: ['customKey'],
      })
      propagator = new TextMapPropagator(config)
      carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'customKey=beluga,randomKey=shouldBeIgnored',
      }
      const spanContextD = propagator.extract(carrier)
      assert.deepStrictEqual(spanContextD._trace.tags, {
        'baggage.customKey': 'beluga',
      })

      // should add all baggage to span tags
      config = getConfigFresh({
        baggageTagKeys: ['*'],
      })
      propagator = new TextMapPropagator(config)
      carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'customKey=beluga,randomKey=nothingIsIgnored',
      }
      const spanContextE = propagator.extract(carrier)
      assert.deepStrictEqual(spanContextE._trace.tags, {
        'baggage.customKey': 'beluga',
        'baggage.randomKey': 'nothingIsIgnored',
      })
    })

    it('should discard malformed tids', () => {
      // tid with malformed characters
      let carrier = {
        'x-datadog-trace-id': '1234567890123456789',
        'x-datadog-parent-id': '987654321',
        'x-datadog-tags': '_dd.p.tid=1234567890abcdeX',
      }
      let spanContext = propagator.extract(carrier)
      assert.strictEqual(spanContext.toTraceId(), carrier['x-datadog-trace-id'])
      assert.strictEqual(spanContext.toSpanId(), carrier['x-datadog-parent-id'])
      assert.ok(!('_dd.p.tid' in spanContext._trace.tags))

      // tid too long
      carrier = {
        'x-datadog-trace-id': '234567890123456789',
        'x-datadog-parent-id': '987654321',
        'x-datadog-tags': '_dd.p.tid=1234567890abcdef1',
      }
      spanContext = propagator.extract(carrier)
      assert.strictEqual(spanContext.toTraceId(), carrier['x-datadog-trace-id'])
      assert.strictEqual(spanContext.toSpanId(), carrier['x-datadog-parent-id'])
      assert.ok(!('_dd.p.tid' in spanContext._trace.tags))

      // tid too short
      carrier = {
        'x-datadog-trace-id': '1234567890123456789',
        'x-datadog-parent-id': '987654321',
        'x-datadog-tags': '_dd.p.tid=1234567890abcde',
      }
      spanContext = propagator.extract(carrier)
      assert.strictEqual(spanContext.toTraceId(), carrier['x-datadog-trace-id'])
      assert.strictEqual(spanContext.toSpanId(), carrier['x-datadog-parent-id'])
      assert.ok(!('_dd.p.tid' in spanContext._trace.tags))
    })

    it('should extract baggage when it is the only propagation style', () => {
      removeAllBaggageItems()
      config = getConfigFresh({
        tracePropagationStyle: {
          extract: ['baggage'],
        },
      })
      propagator = new TextMapPropagator(config)
      const carrier = {
        baggage: 'foo=bar',
      }
      const spanContext = propagator.extract(carrier)
      assert.strictEqual(spanContext, null)
      assert.strictEqual(getBaggageItem('foo'), 'bar')
      assert.deepStrictEqual(getAllBaggageItems(), { foo: 'bar' })
    })

    it('should clear pre-existing baggage items before extracting new ones', () => {
      removeAllBaggageItems()
      setBaggageItem('stale', 'leftover')
      setBaggageItem('foo', 'old-value')
      assert.deepStrictEqual(getAllBaggageItems(), { stale: 'leftover', foo: 'old-value' })

      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'foo=new-value,fresh=added',
      }
      propagator.extract(carrier)

      assert.deepStrictEqual(getAllBaggageItems(), { foo: 'new-value', fresh: 'added' })
      assert.strictEqual(getBaggageItem('stale'), undefined)
    })

    it('should clear pre-existing baggage items when carrier has no baggage header', () => {
      removeAllBaggageItems()
      setBaggageItem('stale', 'leftover')
      assert.deepStrictEqual(getAllBaggageItems(), { stale: 'leftover' })

      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
      }
      propagator.extract(carrier)

      assert.deepStrictEqual(getAllBaggageItems(), {})
    })

    it('should extract baggage on either side of the first matching propagation style', () => {
      const carrier = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        baggage: 'foo=bar',
      }
      config.DD_TRACE_PROPAGATION_EXTRACT_FIRST = true

      for (const extract of [['baggage', 'datadog'], ['datadog', 'baggage']]) {
        removeAllBaggageItems()
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = extract

        const spanContext = propagator.extract(carrier)

        assert.strictEqual(spanContext.toTraceId(), '123')
        assert.deepStrictEqual(getAllBaggageItems(), { foo: 'bar' })
      }
    })

    it('should convert signed IDs to unsigned', () => {
      textMap['x-datadog-trace-id'] = '-123'
      textMap['x-datadog-parent-id'] = '-456'

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext.toTraceId(), '18446744073709551493') // -123 casted to uint64
      assert.strictEqual(spanContext.toSpanId(), '18446744073709551160') // -456 casted to uint64
    })

    it('should return null if the carrier does not contain a trace', () => {
      const carrier = {}
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext, null)
    })

    it('should extract a span context with a valid sampling priority', () => {
      textMap['x-datadog-sampling-priority'] = '0'
      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._sampling.priority, AUTO_REJECT)
    })

    it('should extract the origin', () => {
      textMap['x-datadog-origin'] = 'synthetics'
      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok('origin' in spanContext._trace)
      assert.strictEqual(spanContext._trace.origin, 'synthetics')
    })

    it('should extract trace tags', () => {
      textMap['x-datadog-tags'] = '_dd.p.foo=bar,_dd.p.baz=qux'

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assertObjectContains(spanContext._trace.tags, {
        '_dd.p.foo': 'bar',
        '_dd.p.baz': 'qux',
      })
    })

    for (const mechanism of [SAMPLING_MECHANISM_APPSEC, SAMPLING_MECHANISM_AI_GUARD]) {
      it(`should extract product sampling mechanism ${mechanism} from Datadog trace tags`, () => {
        textMap['x-datadog-sampling-priority'] = `${USER_KEEP}`
        textMap['x-datadog-tags'] = `_dd.p.dm=-${mechanism}`

        const spanContext = propagator.extract(textMap)

        assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
        assert.strictEqual(spanContext._sampling.mechanism, mechanism)
      })
    }

    for (const [value, expected] of [
      ['-0', 0],
      ['-9', 9],
      ['-10', 10],
      ['5', 5],
      ['+5', 5],
      [' -5', 5],
      ['-1suffix', 1],
      ['-1.5', 1],
      ['-1e2', 1],
      ['0x10', 0],
      ['-/', undefined],
      ['-:', undefined],
      ['-x', undefined],
      ['-', undefined],
      ['', undefined],
      [' ', undefined],
    ]) {
      it(`preserves decision-maker parsing for ${JSON.stringify(value)}`, () => {
        textMap['x-datadog-tags'] = `_dd.p.dm=${value}`

        const spanContext = propagator.extract(textMap)

        assert.strictEqual(spanContext._sampling.mechanism, expected)
        assert.strictEqual(spanContext._trace.tags['_dd.p.dm'], value)
      })
    }

    it('should preserve separators and empty trace tag values', () => {
      textMap['x-datadog-tags'] = '_dd.p.empty,_dd.p.also_empty,_dd.p.foo=bar=baz'

      const spanContext = propagator.extract(textMap)

      assertObjectContains(spanContext._trace.tags, {
        '_dd.p.empty': '',
        '_dd.p.also_empty': '',
        '_dd.p.foo': 'bar=baz',
      })
    })

    it('should continue extracting trace tags after a malformed trace id tag', () => {
      textMap['x-datadog-tags'] = '_dd.p.tid=malformed,_dd.p.foo=bar'

      const spanContext = propagator.extract(textMap)

      assert.ok(!('_dd.p.tid' in spanContext._trace.tags))
      assert.strictEqual(spanContext._trace.tags['_dd.p.foo'], 'bar')
    })

    it('should reject a trailing empty trace tag member', () => {
      textMap['x-datadog-tags'] = '_dd.p.foo=bar,'

      const spanContext = propagator.extract(textMap)

      assert.ok(!('_dd.p.foo' in spanContext._trace.tags))
    })

    it('should not extract trace tags if the value is too long', () => {
      textMap['x-datadog-tags'] = `_dd.p.foo=${'a'.repeat(512)}`

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok(!('_dd.p.foo' in spanContext._trace.tags))
    })

    it('should not extract invalid trace tags', () => {
      textMap['x-datadog-tags'] = '_dd.p.foo=bar,_dd.p.baz,=,_dd.p.qux'

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok(!('_dd.p.foo' in spanContext._trace.tags))
    })

    it('should not extract trace tags with invalid values', () => {
      textMap['x-datadog-tags'] = '_dd.p.foo=hélicoptère'

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok(!('_dd.p.foo' in spanContext._trace.tags))
    })

    it('should not extract trace tags with invalid keys', () => {
      textMap['x-datadog-tags'] = '_ddupefoo=value'

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok(!('_ddupefoo' in spanContext._trace.tags))
    })

    it('should not extract trace tags when disabled', () => {
      config.DD_TRACE_X_DATADOG_TAGS_MAX_LENGTH = 0
      textMap['x-datadog-tags'] = '_dd.p.foo=bar,_dd.p.baz=qux'

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok(!('_dd.p.foo' in spanContext._trace.tags))
      assert.ok(!('_dd.p.baz' in spanContext._trace.tags))
    })

    it('should extract from an aws-sqsd header', () => {
      const carrier = {
        'x-aws-sqsd-attr-_datadog': JSON.stringify(textMap),
      }

      const spanContext = propagator.extract(carrier)

      assert.deepStrictEqual(spanContext, createContext({
        baggageItems: {
          foo: 'bar',
        },
      }))
    })

    it('should extract matching tracecontext state from an aws-sqsd header', () => {
      const carrier = {
        'x-aws-sqsd-attr-_datadog': JSON.stringify({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          traceparent: '00-0000000000000000000000000000007b-0000000000000456-01',
          tracestate: 'other=value',
        }),
      }

      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._tracestate.get('other'), 'value')
    })

    it('should not extract tracecontext state from an aws-sqsd header when configured to extract first', () => {
      const carrier = {
        'x-aws-sqsd-attr-_datadog': JSON.stringify({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          traceparent: '00-0000000000000000000000000000007b-0000000000000456-01',
          tracestate: 'other=value',
        }),
      }
      config.DD_TRACE_PROPAGATION_EXTRACT_FIRST = true

      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._tracestate, undefined)
    })

    it('should return null for an aws-sqsd header that parses to null', () => {
      assert.strictEqual(propagator.extract({ 'x-aws-sqsd-attr-_datadog': 'null' }), null)
    })

    it('should return null for an aws-sqsd header that parses to a non-object', () => {
      assert.strictEqual(propagator.extract({ 'x-aws-sqsd-attr-_datadog': '"carrier"' }), null)
    })

    it('should return null when the carrier carries a trace id but no parent id', () => {
      const spanContext = propagator.extract({ 'x-datadog-trace-id': '123' })

      assert.strictEqual(spanContext, null)
    })

    it('should return null for an all-zero trace id', () => {
      textMap['x-datadog-trace-id'] = '0000'

      assert.strictEqual(propagator.extract(textMap), null)
    })

    it('should resolve repeated trace and parent id fields to the last ones', () => {
      textMap['x-datadog-trace-id'] = ['123', '456']
      textMap['x-datadog-parent-id'] = ['1', '2']

      const spanContext = propagator.extract(textMap)

      // Combining them instead would extract the concatenation `123,456` as trace `1686`.
      assert.strictEqual(spanContext.toTraceId(), '456')
      assert.strictEqual(spanContext.toSpanId(), '2')
    })

    it('should resolve a repeated sampling priority to the last one', () => {
      textMap['x-datadog-sampling-priority'] = ['0', '2']

      const spanContext = propagator.extract(textMap)

      assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
    })

    it('should resolve a repeated origin to the last one', () => {
      textMap['x-datadog-origin'] = ['rum', 'synthetics']

      const spanContext = propagator.extract(textMap)

      assert.strictEqual(spanContext._trace.origin, 'synthetics')
    })

    it('should combine repeated trace tag fields', () => {
      textMap['x-datadog-tags'] = ['_dd.p.foo=bar', '_dd.p.baz=qux']

      const spanContext = propagator.extract(textMap)

      assertObjectContains(spanContext._trace.tags, {
        '_dd.p.foo': 'bar',
        '_dd.p.baz': 'qux',
      })
    })

    it('should measure the trace tag length limit against the combined fields', () => {
      // 9 + 1 separator + 502 = 512, the configured maximum.
      textMap['x-datadog-tags'] = ['_dd.p.a=1', `_dd.p.b=${'x'.repeat(494)}`]

      const spanContext = propagator.extract(textMap)

      assert.strictEqual(spanContext._trace.tags['_dd.p.a'], '1')
    })

    it('should not extract trace tags when the combined fields exceed the limit', () => {
      textMap['x-datadog-tags'] = ['_dd.p.a=1', `_dd.p.b=${'x'.repeat(495)}`]

      const spanContext = propagator.extract(textMap)

      assert.ok(!('_dd.p.a' in spanContext._trace.tags))
    })

    it('should combine repeated baggage fields without crashing on a non-string one', () => {
      textMap.baggage = [Symbol('unsendable'), 'foo=bar']

      propagator.extract(textMap)

      assert.deepStrictEqual(getAllBaggageItems(), { foo: 'bar' })
    })

    it('should still extract the context when a list-valued field is not a string', () => {
      textMap['x-datadog-tags'] = 42
      textMap.baggage = 42

      const spanContext = propagator.extract(textMap)

      assert.strictEqual(spanContext.toTraceId(), '123')
      assert.deepStrictEqual(getAllBaggageItems(), {})
    })

    it('should resolve a repeated aws-sqsd header to the last one', () => {
      const carrier = {
        'x-aws-sqsd-attr-_datadog': [
          JSON.stringify({ 'x-datadog-trace-id': '111', 'x-datadog-parent-id': '222' }),
          JSON.stringify({ 'x-datadog-trace-id': '333', 'x-datadog-parent-id': '444' }),
        ],
      }

      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext.toTraceId(), '333')
      assert.strictEqual(spanContext.toSpanId(), '444')
    })

    it('should skip extraction of datadog headers without the feature flag', () => {
      const carrier = textMap
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = []

      const spanContext = propagator.extract(carrier)
      assert.strictEqual(spanContext, null)
    })

    it('should support prioritization', () => {
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext', 'datadog']

      // No traceparent yet, will skip ahead to datadog
      const second = propagator.extract(textMap)

      assert.strictEqual(second.toTraceId(), textMap['x-datadog-trace-id'])
      assert.strictEqual(second.toSpanId(), textMap['x-datadog-parent-id'])

      // Add a traceparent header and it will prioritize it
      const traceId = '1111aaaa2222bbbb3333cccc4444dddd'
      const spanId = '5555eeee6666ffff'

      textMap.traceparent = `00-${traceId}-${spanId}-01`

      const first = propagator.extract(textMap)

      assert.strictEqual(first._traceId.toString(16), traceId)
      assert.strictEqual(first._spanId.toString(16), spanId)
    })

    it('should not crash with invalid traceparent', () => {
      textMap.traceparent = 'invalid'

      propagator.extract(textMap)
    })

    it('should always extract tracestate from tracecontext when trace IDs match', () => {
      textMap.traceparent = '00-0000000000000000000000000000007B-0000000000000456-01'
      textMap.tracestate = 'other=bleh,ot=rv:ffffffffffffff;th:8'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.priority, AUTO_KEEP)
      assert.strictEqual(spanContext._tracestate.get('other'), 'bleh')
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:ffffffffffffff;th:8(?:,|$)/)
    })

    it('should clear conflicting W3C sampling state during implicit tracecontext merging', () => {
      textMap['x-datadog-sampling-priority'] = '0'
      textMap.traceparent = '00-0000000000000000000000000000007B-0000000000000456-01'
      textMap.tracestate = 'other=bleh,dd=t.dm:-3,ot=rv:ffffffffffffff;th:8'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.priority, AUTO_REJECT)
      assert.strictEqual(spanContext._sampling.isProbabilityDecision, false)
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:ffffffffffffff(?:,|$)/)
      assert.doesNotMatch(carrier.tracestate, /t\.dm:/)
    })

    it('should propagate tracecontext tracestate when matching B3 headers take precedence', () => {
      const traceId = '1111aaaa2222bbbb3333cccc4444dddd'
      const spanId = '5555eeee6666ffff'
      textMap = {
        b3: `${traceId}-${spanId}-1`,
        traceparent: `00-${traceId}-${spanId}-01`,
        tracestate: 'ot=rv:123456789abcde;th:8',
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = [B3_SINGLE_STYLE, 'tracecontext']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._tracestate.get('ot'), 'rv:123456789abcde;th:8')
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:123456789abcde;th:8(?:,|$)/)
    })

    it('should merge implicit tracecontext state into a matching B3 context', () => {
      const traceId = '0000000000000000000000000000007b'
      const spanId = '00000000000001c8'
      textMap = {
        b3: `${traceId}-${spanId}`,
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        traceparent: `00-${traceId}-${spanId}-01`,
        tracestate: 'ot=rv:ffffffffffffff;th:8',
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = [B3_SINGLE_STYLE, 'datadog']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.priority, AUTO_KEEP)
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:ffffffffffffff;th:8(?:,|$)/)
    })

    it('should inherit a tracecontext drop when matching B3 headers omit a sampling decision', () => {
      const traceId = '1111aaaa2222bbbb3333cccc4444dddd'
      const spanId = '5555eeee6666ffff'
      textMap = {
        b3: `${traceId}-${spanId}`,
        traceparent: `00-${traceId}-${spanId}-00`,
        tracestate: 'ot=rv:00000000000000;th:8',
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = [B3_SINGLE_STYLE, 'tracecontext']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.priority, AUTO_REJECT)
      assert.match(carrier.traceparent, /-00$/)
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:00000000000000;th:8(?:,|$)/)
    })

    it('should inherit tracecontext sampling metadata when matching Datadog headers omit a decision', () => {
      textMap = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        traceparent: '00-0000000000000000000000000000007b-00000000000001c8-01',
        tracestate: 'dd=s:2;t.dm:-5,ot=rv:ffffffffffffff',
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
      assert.strictEqual(spanContext._sampling.mechanism, SAMPLING_MECHANISM_APPSEC)
      assert.strictEqual(spanContext._trace.tags['_dd.p.dm'], '-5')
      assert.match(carrier.traceparent, /-01$/)
      assert.match(carrier.tracestate, /(?:^|,)dd=s:2;t\.dm:-5(?:,|$)/)
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:ffffffffffffff(?:,|$)/)
    })

    for (const [decision, priority, flag, randomValue] of [
      ['keep', USER_KEEP, '01', 'ffffffffffffff'],
      ['drop', USER_REJECT, '00', '00000000000000'],
    ]) {
      it(`should preserve W3C probability state for an agreeing Datadog rule ${decision}`, () => {
        textMap = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          'x-datadog-sampling-priority': `${priority}`,
          traceparent: `00-0000000000000000000000000000007b-00000000000001c8-${flag}`,
          tracestate: `dd=t.dm:-3,ot=rv:${randomValue};th:8`,
        }
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

        const spanContext = propagator.extract(textMap)
        const carrier = propagator.inject(spanContext, {})

        assert.strictEqual(spanContext._sampling.priority, priority)
        assert.match(carrier.tracestate, new RegExp(`(?:^|,)dd=s:${priority};t\\.dm:-3(?:,|$)`))
        assert.match(carrier.tracestate, new RegExp(`(?:^|,)ot=rv:${randomValue};th:8(?:,|$)`))
      })
    }

    for (const [style, b3Headers] of [
      [B3_SINGLE_STYLE, { b3: '1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-d' }],
      [B3_MULTI_STYLE, {
        'x-b3-traceid': '1111aaaa2222bbbb3333cccc4444dddd',
        'x-b3-spanid': '5555eeee6666ffff',
        'x-b3-flags': '1',
      }],
    ]) {
      it(`should clear the W3C threshold when a selected ${style} debug decision agrees with tracecontext`, () => {
        const traceId = '1111aaaa2222bbbb3333cccc4444dddd'
        const spanId = '5555eeee6666ffff'
        textMap = {
          ...b3Headers,
          traceparent: `00-${traceId}-${spanId}-01`,
          tracestate: 'dd=t.dm:-3,ot=rv:ffffffffffffff;th:8;vendor:value',
        }
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = [style, 'tracecontext']
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

        const spanContext = propagator.extract(textMap)
        const carrier = propagator.inject(spanContext, {})

        assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
        assert.strictEqual(spanContext._sampling.isProbabilityDecision, false)
        assert.match(carrier.traceparent, /-01$/)
        assert.match(carrier.tracestate, /(?:^|,)ot=rv:ffffffffffffff;vendor:value(?:,|$)/)
        assert.doesNotMatch(carrier.tracestate, /t\.dm:/)
      })
    }

    it('should clear the W3C threshold when a selected B3 keep conflicts with tracecontext', () => {
      const traceId = '1111aaaa2222bbbb3333cccc4444dddd'
      const spanId = '5555eeee6666ffff'
      textMap = {
        b3: `${traceId}-${spanId}-1`,
        traceparent: `00-${traceId}-${spanId}-00`,
        tracestate: 'ot=rv:00000000000000;th:8;vendor:value',
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = [B3_SINGLE_STYLE, 'tracecontext']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.isProbabilityDecision, false)
      assert.match(carrier.traceparent, /-01$/)
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:00000000000000;vendor:value(?:,|$)/)
    })

    it('should clear the W3C sampling state when a selected Datadog drop conflicts with tracecontext', () => {
      textMap = {
        'x-datadog-trace-id': '123',
        'x-datadog-parent-id': '456',
        'x-datadog-sampling-priority': '-1',
        traceparent: '00-0000000000000000000000000000007b-00000000000001c8-01',
        tracestate: 'other=bleh,dd=t.dm:-3,ot=rv:ffffffffffffff;th:8;vendor:value',
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']
      config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['tracecontext']

      const spanContext = propagator.extract(textMap)
      const carrier = propagator.inject(spanContext, {})

      assert.strictEqual(spanContext._sampling.isProbabilityDecision, false)
      assert.match(carrier.traceparent, /-00$/)
      assert.match(carrier.tracestate, /(?:^|,)ot=rv:ffffffffffffff;vendor:value(?:,|$)/)
      assert.match(carrier.tracestate, /(?:^|,)dd=s:-1(?:,|$)/)
      assert.doesNotMatch(carrier.tracestate, /t\.dm:/)
    })

    it('should extract dd from an oversized tracestate and propagate it first', () => {
      const other = Array.from({ length: 32 }, (_, index) => `k${index}=v${index}`)
      const carrier = {
        traceparent: '00-0000000000000000000000000000007b-0000000000000456-01',
        tracestate: `${other.join(',')},dd=s:2;o:foo`,
      }
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

      const spanContext = propagator.extract(carrier)
      const outboundCarrier = {}
      propagator.inject(spanContext, outboundCarrier)

      assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
      assert.strictEqual(spanContext._trace.origin, 'foo')
      assert.strictEqual(spanContext._tracestate.size, 32)
      assert.match(outboundCarrier.tracestate, /^dd=/)
      assert.ok(!outboundCarrier.tracestate.includes('k31=v31'))
    })

    it('should read tracecontext once while resolving multiple propagation styles', () => {
      for (const extract of [['datadog', 'tracecontext'], ['tracecontext', 'datadog']]) {
        let reads = 0
        const carrier = { ...textMap }
        Object.defineProperty(carrier, 'traceparent', {
          get () {
            reads++
            return '00-0000000000000000000000000000007B-0000000000000456-01'
          },
        })
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = extract

        propagator.extract(carrier)

        assert.strictEqual(reads, 1)
      }
    })

    it('should reuse the Datadog context while resolving tracecontext conflicts', () => {
      let traceIdReads = 0
      let parentIdReads = 0
      const carrier = {
        ...textMap,
        traceparent: '00-0000000000000000000000000000007b-0000000000000456-01',
      }
      Object.defineProperty(carrier, 'x-datadog-trace-id', {
        get () {
          traceIdReads++
          return '123'
        },
      })
      Object.defineProperty(carrier, 'x-datadog-parent-id', {
        get () {
          parentIdReads++
          return '456'
        },
      })
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']

      const spanContext = propagator.extract(carrier)

      assert.strictEqual(traceIdReads, 1)
      assert.strictEqual(parentIdReads, 1)
      assert.strictEqual(spanContext._trace.tags['_dd.parent_id'], '00000000000001c8')
    })

    it('should extract the last datadog parent id from tracestate when p dd member is availible', () => {
      textMap.traceparent = '00-0000000000000000000000000000007B-0000000000000456-01'
      textMap.tracestate = 'other=bleh,dd=s:2;o:foo;p:2244eeee6666aaaa'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.ok('_dd.parent_id' in spanContext._trace.tags)
      assert.strictEqual(spanContext._trace.tags['_dd.parent_id'], '2244eeee6666aaaa')
    })

    it('should preserve trace header tid when tracestate contains an inconsistent tid', () => {
      textMap.traceparent = '00-640cfd8d00000000abcdefab12345678-000000003ade68b1-01'
      textMap.tracestate = 'dd=t.tid:640cfd8d0000ffff'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._traceId.toString(16), '640cfd8d00000000abcdefab12345678')
      assert.ok('_dd.p.tid' in spanContext._trace.tags)
      assert.strictEqual(spanContext._trace.tags['_dd.p.tid'], '640cfd8d00000000')
    })

    it('should preserve trace header tid when tracestate contains a malformed tid', () => {
      textMap.traceparent = '00-640cfd8d00000000abcdefab12345678-000000003ade68b1-01'
      textMap.tracestate = 'dd=t.tid:XXXX'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._traceId.toString(16), '640cfd8d00000000abcdefab12345678')
      assert.ok('_dd.p.tid' in spanContext._trace.tags)
      assert.strictEqual(spanContext._trace.tags['_dd.p.tid'], '640cfd8d00000000')
    })

    it('should set the last datadog parent id to zero when p: is NOT in the tracestate', () => {
      textMap.traceparent = '00-0000000000000000000000000000007B-0000000000000456-01'
      textMap.tracestate = 'other=gg,dd=s:-1;'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

      const carrier = textMap
      const spanContext = propagator.extract(carrier)
      assert.ok(!('_dd.parent_id' in spanContext._trace.tags))
    })

    it('should not extract tracestate from tracecontext when trace IDs don\'t match', () => {
      textMap.traceparent = '00-00000000000000000000000000000789-0000000000000456-01'
      textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-4'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._tracestate, undefined)
    })

    it('should not extract tracestate from tracecontext when configured to extract first', () => {
      let reads = 0
      const carrier = { ...textMap }
      Object.defineProperty(carrier, 'traceparent', {
        get () {
          reads++
          return '00-0000000000000000000000000000007B-0000000000000456-01'
        },
      })
      carrier.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-4'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']
      config.DD_TRACE_PROPAGATION_EXTRACT_FIRST = true

      const spanContext = propagator.extract(carrier)

      assert.strictEqual(spanContext._tracestate, undefined)
      assert.strictEqual(reads, 0)
    })

    it('extracts span_id from tracecontext headers and stores datadog parent-id in trace_distributed_tags', () => {
      textMap['x-datadog-trace-id'] = '61185'
      textMap['x-datadog-parent-id'] = '15'
      textMap.traceparent = '00-0000000000000000000000000000ef01-0000000000011ef0-01'
      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']

      const carrier = textMap
      const spanContext = propagator.extract(carrier)
      assert.strictEqual(parseInt(spanContext._spanId.toString(), 16), 73456)
      assert.strictEqual(parseInt(spanContext._traceId.toString(), 16), 61185)
      assert.ok('_dd.parent_id' in spanContext._trace.tags)
      assert.strictEqual(spanContext._trace.tags['_dd.parent_id'], '000000000000000f')
    })

    it('extracts span_id from tracecontext headers and stores p value from tracestate in trace_distributed_tags',
      () => {
        textMap['x-datadog-trace-id'] = '61185'
        textMap['x-datadog-parent-id'] = '15'
        textMap.traceparent = '00-0000000000000000000000000000ef01-0000000000011ef0-01'
        textMap.tracestate = 'other=bleh,dd=p:0000000000000001;s:2;o:foo;t.dm:-4'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        assert.strictEqual(parseInt(spanContext._spanId.toString(), 16), 73456)
        assert.strictEqual(parseInt(spanContext._traceId.toString(), 16), 61185)
        assert.ok('_dd.parent_id' in spanContext._trace.tags)
        assert.strictEqual(spanContext._trace.tags['_dd.parent_id'], '0000000000000001')
      })

    it('should publish spanContext and carrier', () => {
      const onSpanExtract = sinon.stub()
      extractCh.subscribe(onSpanExtract)

      const carrier = textMap
      const spanContext = propagator.extract(carrier)

      try {
        sinon.assert.calledOnce(onSpanExtract)
        assert.deepStrictEqual(onSpanExtract.firstCall.args[0], { spanContext, carrier })
      } finally {
        extractCh.unsubscribe(onSpanExtract)
      }
    })

    describe('baggage telemetry metrics', () => {
      let tracerMetrics

      beforeEach(() => {
        // Get the mocked tracer metrics instance
        tracerMetrics = telemetryMetrics.manager.namespace('tracers')
        // Reset baggage between tests
        removeAllBaggageItems()
      })

      it('should track baggage extraction metric when baggage is successfully extracted', () => {
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: 'test-key=test-value',
        }

        propagator.extract(carrier)

        sinon.assert.calledWith(tracerMetrics.count, 'context_header_style.extracted', ['header_style:baggage'])
        sinon.assert.called(tracerMetrics.count().inc)
        assert.strictEqual(getBaggageItem('test-key'), 'test-value')
      })

      it('should track malformed metric when baggage has empty key', () => {
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: '=value-without-key',
        }

        propagator.extract(carrier)

        sinon.assert.calledWith(tracerMetrics.count, 'context_header_style.malformed', ['header_style:baggage'])
        sinon.assert.called(tracerMetrics.count().inc)
        assert.deepStrictEqual(getAllBaggageItems(), {})
      })

      it('should drop excess baggage items when the carrier has too many pairs', () => {
        const entries = []
        for (let index = 0; index < config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS + 1; index++) {
          entries.push(`key${index}=${index}`)
        }
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: entries.join(','),
        }

        propagator.extract(carrier)

        assert.strictEqual(Object.keys(getAllBaggageItems()).length, config.baggage.DD_TRACE_BAGGAGE_MAX_ITEMS)
        sinon.assert.calledWith(tracerMetrics.count,
          'context_header.truncated',
          ['truncation_reason:baggage_item_count_exceeded']
        )
        sinon.assert.calledWith(tracerMetrics.count, 'context_header_style.extracted', ['header_style:baggage'])
      })

      it('should drop a single carrier baggage item that already exceeds the byte cap', () => {
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: `foo=${'a'.repeat(config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES)}`,
        }

        propagator.extract(carrier)

        assert.deepStrictEqual(getAllBaggageItems(), {})
        sinon.assert.calledWith(tracerMetrics.count,
          'context_header.truncated',
          ['truncation_reason:baggage_byte_count_exceeded']
        )
        sinon.assert.neverCalledWith(tracerMetrics.count,
          'context_header_style.extracted', ['header_style:baggage'])
      })

      it('should truncate later baggage items when their bytes would exceed the cap', () => {
        const half = config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES / 2
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: `key1=${'a'.repeat(half)},key2=${'b'.repeat(half)}`,
        }

        propagator.extract(carrier)

        assert.deepStrictEqual(getAllBaggageItems(), { key1: 'a'.repeat(half) })
        sinon.assert.calledWith(tracerMetrics.count,
          'context_header.truncated',
          ['truncation_reason:baggage_byte_count_exceeded']
        )
        sinon.assert.calledWith(tracerMetrics.count, 'context_header_style.extracted', ['header_style:baggage'])
      })

      it('should clear pre-existing baggage when the carrier baggage header is rejected', () => {
        setBaggageItem('stale', 'leftover')
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: `foo=${'a'.repeat(config.baggage.DD_TRACE_BAGGAGE_MAX_BYTES)}`,
        }

        propagator.extract(carrier)

        assert.deepStrictEqual(getAllBaggageItems(), {})
      })

      it('should silently drop carrier baggage that targets Object.prototype.__proto__', () => {
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: '__proto__=poison,foo=bar',
        }

        propagator.extract(carrier)

        const baggageItems = getAllBaggageItems()
        assert.strictEqual(Object.getOwnPropertyDescriptor(baggageItems, '__proto__'), undefined)
        assert.strictEqual(Object.getPrototypeOf(baggageItems), Object.prototype)
        assert.deepStrictEqual({ ...baggageItems }, { foo: 'bar' })
      })

      it('should join multi-value baggage headers from array carriers', () => {
        // Lambda hands repeated headers in via `event.multiValueHeaders` as `string[]`.
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: ['userId=alice', 'serverNode=DF%2028,isProduction=false'],
        }

        propagator.extract(carrier)

        assert.deepStrictEqual(getAllBaggageItems(), {
          userId: 'alice',
          serverNode: 'DF 28',
          isProduction: 'false',
        })
      })

      it('should ignore an empty array carrier baggage header', () => {
        setBaggageItem('stale', 'leftover')
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: [],
        }

        propagator.extract(carrier)

        assert.deepStrictEqual(getAllBaggageItems(), {})
      })

      it('should freeze the extracted baggage store so readers cannot mutate it', () => {
        const carrier = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          baggage: 'foo=bar',
        }

        propagator.extract(carrier)

        const baggageItems = getAllBaggageItems()
        assert.ok(Object.isFrozen(baggageItems), `Expected isFrozen, got ${inspect(baggageItems)}`)
        assert.throws(() => { baggageItems.foo = 'tampered' }, TypeError)
        assert.throws(() => { baggageItems.added = 'value' }, TypeError)
      })
    })

    it('should create span links when traces have inconsistent traceids', () => {
      // Add a traceparent header and it will prioritize it
      const traceId = '1111aaaa2222bbbb3333cccc4444dddd'
      const spanId = '5555eeee6666ffff'
      textMap.traceparent = `00-${traceId}-${spanId}-01`

      config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext', 'datadog']

      const first = propagator.extract(textMap)

      assert.strictEqual(first._links.length, 1)
      assert.strictEqual(first._links[0].context.toTraceId(), textMap['x-datadog-trace-id'])
      assert.strictEqual(first._links[0].context.toSpanId(), textMap['x-datadog-parent-id'])
      assert.strictEqual(first._links[0].attributes.reason, 'terminated_context')
      assert.strictEqual(first._links[0].attributes.context_headers, 'datadog')
    })

    describe('context header style telemetry metrics', () => {
      const validTraceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
      /** @type {Map<string, { inc: sinon.SinonSpy }>} */
      let counters

      beforeEach(() => {
        // One counter per metric and tag, since the propagator creates its counters once and reuses them.
        counters = new Map()
        telemetryMetrics.manager.namespace('tracers').count.callsFake((name, tags) => {
          const key = `${name}|${tags.join(',')}`
          if (!counters.has(key)) counters.set(key, { inc: sinon.spy() })
          return counters.get(key)
        })
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']
      })

      /**
       * @param {string} name
       * @param {string} style
       */
      function timesCounted (name, style) {
        return counters.get(`context_header_style.${name}|header_style:${style}`)?.inc.callCount ?? 0
      }

      /**
       * @param {string} name
       * @param {string} style
       */
      function assertCounted (name, style) {
        assert.strictEqual(timesCounted(name, style), 1)
      }

      /**
       * @param {string} name
       * @param {string} style
       */
      function assertNotCounted (name, style) {
        assert.strictEqual(timesCounted(name, style), 0)
      }

      it('should count extracted for each style that yields a context', () => {
        propagator.extract({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          traceparent: validTraceparent,
        })

        assertCounted('extracted', 'datadog')
        assertCounted('extracted', 'tracecontext')
        assertNotCounted('missing', 'datadog')
        assertNotCounted('malformed', 'tracecontext')
      })

      it('should count missing for styles without a header', () => {
        propagator.extract({ foo: 'bar' })

        assertCounted('missing', 'datadog')
        assertCounted('missing', 'tracecontext')
        assertNotCounted('extracted', 'datadog')
        assertNotCounted('malformed', 'datadog')
      })

      it('should count malformed for styles with an invalid header', () => {
        propagator.extract({
          'x-datadog-trace-id': 'not-a-number-0',
          traceparent: 'garbage',
        })

        assertCounted('malformed', 'tracecontext')
        assertNotCounted('missing', 'tracecontext')
      })

      it('should count malformed for a datadog trace id without a parent id', () => {
        propagator.extract({ 'x-datadog-trace-id': '123' })

        assertCounted('malformed', 'datadog')
        assertNotCounted('missing', 'datadog')
      })

      it('should count mismatch for the style whose trace id differs from the extracted context', () => {
        propagator.extract({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          traceparent: validTraceparent,
        })

        assertCounted('mismatch', 'tracecontext')
        assertNotCounted('mismatch', 'datadog')
      })

      it('should not count mismatch when the trace ids agree', () => {
        propagator.extract({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          traceparent: '00-0000000000000000000000000000007b-00000000000001c8-01',
        })

        assertNotCounted('mismatch', 'datadog')
        assertNotCounted('mismatch', 'tracecontext')
      })

      it('should not count styles that are not configured', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog']

        propagator.extract({ traceparent: 'garbage' })

        assertCounted('missing', 'datadog')
        assertNotCounted('malformed', 'tracecontext')
        assertNotCounted('missing', 'tracecontext')
      })
    })

    it('should log extraction', () => {
      const carrier = textMap

      propagator.extract(carrier)

      sinon.assert.called(log.debug)
      assert.strictEqual(log.debug.firstCall.args[0](), [
        'Extract from carrier (datadog, tracecontext, baggage):',
        '{"x-datadog-trace-id":"123","x-datadog-parent-id":"456"}.',
      ].join(' '))
    })

    describe('with B3 propagation as multiple headers', () => {
      beforeEach(() => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['b3multi']

        delete textMap['x-datadog-trace-id']
        delete textMap['x-datadog-parent-id']
      })

      it('should extract the headers', () => {
        textMap['x-b3-traceid'] = '0000000000000123'
        textMap['x-b3-spanid'] = '0000000000000456'
        textMap['x-b3-sampled'] = '1'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: {
            priority: AUTO_KEEP,
          },
        }))
      })

      it('should support unsampled traces', () => {
        textMap['x-b3-sampled'] = '0'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        const idExpr = /^[0-9a-f]{16}$/

        const traceId = spanContext._traceId
        assert.strictEqual(typeof traceId, 'object')
        assert.match(traceId.toString(), idExpr)
        assert.notStrictEqual(traceId.toString(), '0000000000000000')
        assert.strictEqual(spanContext._spanId, null)
        assert.strictEqual(spanContext._sampling.priority, AUTO_REJECT)
      })

      it('should support sampled traces', () => {
        textMap['x-b3-sampled'] = '1'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        const idExpr = /^[0-9a-f]{16}$/

        const traceId = spanContext._traceId
        assert.strictEqual(typeof traceId, 'object')
        assert.match(traceId.toString(), idExpr)
        assert.notStrictEqual(traceId.toString(), '0000000000000000')
        assert.strictEqual(spanContext._spanId, null)
        assert.strictEqual(spanContext._sampling.priority, AUTO_KEEP)
      })

      it('should support the debug flag', () => {
        textMap['x-b3-flags'] = '1'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        const idExpr = /^[0-9a-f]{16}$/

        const traceId = spanContext._traceId
        assert.strictEqual(typeof traceId, 'object')
        assert.match(traceId.toString(), idExpr)
        assert.notStrictEqual(traceId.toString(), '0000000000000000')
        assert.strictEqual(spanContext._spanId, null)
        assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
      })

      it('should skip extraction without the feature flag', () => {
        textMap['x-b3-traceid'] = '0000000000000123'
        textMap['x-b3-spanid'] = '0000000000000456'

        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = []

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.strictEqual(spanContext, null)
      })

      it('should log extraction', () => {
        textMap['x-b3-traceid'] = '0000000000000123'
        textMap['x-b3-spanid'] = '0000000000000456'

        propagator.extract(textMap)

        sinon.assert.called(log.debug)
        assert.strictEqual(log.debug.firstCall.args[0](), [
          'Extract from carrier (b3multi):',
          '{"x-b3-traceid":"0000000000000123","x-b3-spanid":"0000000000000456"}.',
        ].join(' '))
      })
    })

    describe('with the v5 B3 propagation style', () => {
      /**
       * @param {string} envName
       * @param {string} [injectEnvName]
       * @param {string} [injectOrigin]
       * @param {boolean} [trackOrigins]
       */
      function createV5Propagator (envName, injectEnvName, injectOrigin = 'calculated', trackOrigins = true) {
        if (trackOrigins) {
          sinon.stub(config, 'getOrigin')
            .withArgs('propagation.DD_TRACE_PROPAGATION_STYLE_INJECT')
            .returns(injectOrigin)
        } else {
          config.getOrigin = undefined
        }
        const getValidatedConfiguredEnvName = sinon.stub()
        getValidatedConfiguredEnvName.withArgs(envName).returns(envName)
        getValidatedConfiguredEnvName.withArgs('DD_TRACE_PROPAGATION_STYLE_INJECT').returns(injectEnvName)
        const V5TextMapPropagator = proxyquire('../../../src/opentracing/propagation/text_map', {
          '../../config/helper': {
            getValidatedConfiguredEnvName,
          },
          '../../log': log,
          '../../telemetry/metrics': telemetryMetrics,
          '../../../../../version': {
            DD_MAJOR: 5,
            '@noCallThru': true,
          },
        })

        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['b3']
        delete textMap['x-datadog-trace-id']
        delete textMap['x-datadog-parent-id']

        return new V5TextMapPropagator(config)
      }

      it('should support configs without origin tracking', () => {
        propagator = createV5Propagator('DD_TRACE_PROPAGATION_STYLE', undefined, undefined, false)
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier.b3, undefined)
      })

      it('should extract B3 as multiple headers', () => {
        propagator = createV5Propagator('DD_TRACE_PROPAGATION_STYLE')
        textMap['x-b3-traceid'] = '0000000000000123'
        textMap['x-b3-spanid'] = '0000000000000456'
        textMap['x-b3-sampled'] = '1'

        const spanContext = propagator.extract(textMap)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: {
            priority: AUTO_KEEP,
          },
        }))
      })

      it('should extract B3 as a single header', () => {
        propagator = createV5Propagator('OTEL_PROPAGATORS')
        textMap.b3 = '0000000000000123-0000000000000456-1'

        const spanContext = propagator.extract(textMap)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: {
            priority: AUTO_KEEP,
          },
        }))
      })

      it('should inject the OTEL B3 style as a single header', () => {
        propagator = createV5Propagator('OTEL_PROPAGATORS')
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1')
        assert.ok(!('x-b3-traceid' in carrier))
      })

      it('should inject the OTEL B3 style with tracecontext', () => {
        propagator = createV5Propagator('OTEL_PROPAGATORS')
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3', 'tracecontext']
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1')
        assert.ok('traceparent' in carrier)
        assert.ok(!('x-b3-traceid' in carrier))
      })

      it('should inject the legacy B3 style as multiple headers', () => {
        propagator = createV5Propagator('DD_TRACE_PROPAGATION_STYLE')
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier['x-b3-spanid'], '0000000000000456')
        assert.strictEqual(carrier['x-b3-sampled'], '1')
        assert.strictEqual(carrier.b3, undefined)
      })

      it('should prefer the explicit DD injection style over OTEL', () => {
        propagator = createV5Propagator(
          'OTEL_PROPAGATORS',
          'DD_TRACE_PROPAGATION_STYLE_INJECT',
          'env_var'
        )
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier.b3, undefined)
      })

      it('should prefer the programmatic injection style over OTEL', () => {
        propagator = createV5Propagator('OTEL_PROPAGATORS', undefined, 'code')
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier.b3, undefined)
      })

      it('should refresh the injection style after remote configuration', () => {
        propagator = createV5Propagator('OTEL_PROPAGATORS')
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        config.getOrigin.withArgs('propagation.DD_TRACE_PROPAGATION_STYLE_INJECT').returns('remote_config')
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier.b3, undefined)
      })

      it('should refresh the injection style after shared remote configuration', () => {
        propagator = createV5Propagator('OTEL_PROPAGATORS')
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3']
        config.getOrigin.withArgs('DD_TRACE_PROPAGATION_STYLE').returns('remote_config')
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier.b3, undefined)
      })

      it('should preserve both B3 styles for the experimental setting', () => {
        config.propagation.DD_TRACE_EXPERIMENTAL_B3_ENABLED = true
        config.propagation.DD_TRACE_PROPAGATION_STYLE_INJECT = ['b3', 'b3 single header']
        propagator = createV5Propagator('OTEL_PROPAGATORS')
        const carrier = {}

        propagator.inject(createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: { priority: AUTO_KEEP },
        }), carrier)

        assert.strictEqual(carrier['x-b3-traceid'], '0000000000000123')
        assert.strictEqual(carrier.b3, '0000000000000123-0000000000000456-1')
      })
    })

    describe('with B3 propagation as a single header', () => {
      beforeEach(() => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = [B3_SINGLE_STYLE]

        delete textMap['x-datadog-trace-id']
        delete textMap['x-datadog-parent-id']
      })

      it('should extract the header', () => {
        textMap.b3 = '0000000000000123-0000000000000456'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
        }))
      })

      it('should extract sampling', () => {
        textMap.b3 = '0000000000000123-0000000000000456-1'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: {
            priority: AUTO_KEEP,
          },
        }))
      })

      it('should support the full syntax', () => {
        textMap.b3 = '0000000000000123-0000000000000456-1-0000000000000789'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('123', 16),
          spanId: id('456', 16),
          sampling: {
            priority: AUTO_KEEP,
          },
        }))
      })

      it('should support the debug flag in the full syntax', () => {
        textMap.b3 = '0000000000000123-0000000000000456-d'

        const spanContext = propagator.extract(textMap)

        assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
      })

      it('should support the unsampled flag in the full syntax', () => {
        textMap.b3 = '0000000000000123-0000000000000456-0'

        const spanContext = propagator.extract(textMap)

        assert.strictEqual(spanContext._sampling.priority, AUTO_REJECT)
      })

      it('should support unsampled traces', () => {
        textMap.b3 = '0'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        const idExpr = /^[0-9a-f]{16}$/

        const traceId = spanContext._traceId
        assert.strictEqual(typeof traceId, 'object')
        assert.match(traceId.toString(), idExpr)
        assert.notStrictEqual(traceId.toString(), '0000000000000000')
        assert.strictEqual(spanContext._spanId, null)
        assert.strictEqual(spanContext._sampling.priority, AUTO_REJECT)
      })

      it('should support sampled traces', () => {
        textMap.b3 = '1'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        const idExpr = /^[0-9a-f]{16}$/

        const traceId = spanContext._traceId
        assert.strictEqual(typeof traceId, 'object')
        assert.match(traceId.toString(), idExpr)
        assert.notStrictEqual(traceId.toString(), '0000000000000000')
        assert.strictEqual(spanContext._spanId, null)
        assert.strictEqual(spanContext._sampling.priority, AUTO_KEEP)
      })

      it('should support the debug flag', () => {
        textMap.b3 = 'd'

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        const idExpr = /^[0-9a-f]{16}$/

        const traceId = spanContext._traceId
        assert.strictEqual(typeof traceId, 'object')
        assert.match(traceId.toString(), idExpr)
        assert.notStrictEqual(traceId.toString(), '0000000000000000')
        assert.strictEqual(spanContext._spanId, null)
        assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
      })

      it('should skip extraction without the feature flag', () => {
        textMap.b3 = '0000000000000123-0000000000000456-1-0000000000000789'

        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = []

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.strictEqual(spanContext, null)
      })

      it('should support 128-bit trace IDs', () => {
        textMap.b3 = '00000000000002340000000000000123-0000000000000456'

        config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = true

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('00000000000002340000000000000123', 16),
          spanId: id('456', 16),
          trace: {
            tags: {
              '_dd.p.tid': '0000000000000234',
            },
          },
        }))
      })

      it('should skip extracting upper bits for 64-bit trace IDs', () => {
        textMap.b3 = '00000000000000000000000000000123-0000000000000456'

        config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = true

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.deepStrictEqual(spanContext, createContext({
          traceId: id('00000000000000000000000000000123', 16),
          spanId: id('456', 16),
        }))
      })

      it('should log extraction', () => {
        textMap.b3 = '0000000000000123-0000000000000456'

        propagator.extract(textMap)

        sinon.assert.called(log.debug)
        assert.strictEqual(
          log.debug.firstCall.args[0](),
          `Extract from carrier (${B3_SINGLE_STYLE}): {"b3":"${textMap.b3}"}.`
        )
      })
    })

    describe('With traceparent propagation as single header', () => {
      beforeEach(() => {
        delete textMap['x-datadog-trace-id']
        delete textMap['x-datadog-parent-id']
      })

      it('should skip extraction without the feature flag', () => {
        textMap.traceparent = '00-000000000000000000000000000004d2-000000000000162e-01'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = []

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        assert.strictEqual(spanContext, null)
      })

      it('should extract the header', () => {
        textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-4'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        assert.strictEqual(spanContext._traceId.toString(16), '1111aaaa2222bbbb3333cccc4444dddd')
        assert.strictEqual(spanContext._spanId.toString(16), '5555eeee6666ffff')
        assert.strictEqual(spanContext._sampling.priority, USER_KEEP)
        assert.strictEqual(spanContext._trace.origin, 'foo')
        assert.ok('_dd.p.foo_bar_baz_' in spanContext._trace.tags)
        assert.strictEqual(spanContext._trace.tags['_dd.p.foo_bar_baz_'], 'abc_!@#$%^&*()_+`-=')
        assert.deepStrictEqual(spanContext._trace.tags['_dd.p.dm'], '-4')
      })

      it('should extract a 128-bit trace ID', () => {
        textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']
        config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = true

        const carrier = textMap
        const spanContext = propagator.extract(carrier)
        assert.strictEqual(spanContext._traceId.toString(16), '1111aaaa2222bbbb3333cccc4444dddd')
        assert.ok('_dd.p.tid' in spanContext._trace.tags)
        assert.strictEqual(spanContext._trace.tags['_dd.p.tid'], '1111aaaa2222bbbb')
      })

      it('should derive sampled bit from base-16 trace-flags per W3C §3.2.2.5', () => {
        // Sampled bit is the lower-nibble parity of the byte. Pin every
        // lower-nibble outcome plus upper nibbles that defeat base-10
        // parseInt: 1a-1f makes it stop after the leading digit, a-f as
        // upper nibble makes it return NaN.
        const cases = [
          ['00', 0], ['01', 1], ['02', 0], ['03', 1], ['04', 0], ['05', 1],
          ['06', 0], ['07', 1], ['08', 0], ['09', 1],
          ['0a', 0], ['0b', 1], ['0c', 0], ['0d', 1], ['0e', 0], ['0f', 1],
          ['1a', 0], ['1c', 0], ['1e', 0], ['1f', 1],
          ['ab', 1], ['cd', 1], ['fe', 0], ['ff', 1],
        ]
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']
        for (const [flags, sampled] of cases) {
          const carrier = { traceparent: `00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-${flags}` }
          const spanContext = propagator.extract(carrier)
          assert.strictEqual(spanContext._sampling.priority, sampled, `flags=${flags}`)
        }
      })

      it('should round-trip origin = through tracestate ~ encoding', () => {
        textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'dd=o:foo~bar'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)
        assert.strictEqual(spanContext._trace.origin, 'foo=bar')

        propagator.inject(spanContext, carrier)
        assert.match(carrier.tracestate, /o:foo~bar/)
      })

      it('should combine array-valued tracestate per W3C §3.3.1.1 / RFC 7230 §3.2.2', () => {
        textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = ['vendor1=value1', 'vendor2=value2']
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const spanContext = propagator.extract(textMap)
        assert.strictEqual(spanContext._tracestate.get('vendor1'), 'value1')
        assert.strictEqual(spanContext._tracestate.get('vendor2'), 'value2')
      })

      it('should ignore non-string members when extracting array-valued tracestate', () => {
        textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = [
          Symbol('x'),
          'dd=s:1',
          { toString () { throw new Error('boom') } },
        ]
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const spanContext = propagator.extract(textMap)
        assert.strictEqual(spanContext._traceId.toString(16), '1111aaaa2222bbbb3333cccc4444dddd')
        assert.strictEqual(spanContext._spanId.toString(16), '5555eeee6666ffff')
        assert.strictEqual(spanContext._sampling.priority, 1)
        assert.strictEqual(spanContext._tracestate.get('dd'), 's:1')
      })

      it('should extract a valid context when array-valued tracestate has only non-string members', () => {
        textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = [Symbol('x'), 42, { toString () { throw new Error('nope') } }]
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const spanContext = propagator.extract(textMap)
        assert.strictEqual(spanContext._traceId.toString(16), '1111aaaa2222bbbb3333cccc4444dddd')
        assert.strictEqual(spanContext._spanId.toString(16), '5555eeee6666ffff')
        assert.strictEqual(spanContext._sampling.priority, 1)
        assert.strictEqual(spanContext._tracestate.size, 0)
      })

      it('should ignore non-string traceparent values without crashing', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']
        for (const value of [['00-bad'], { foo: 'bar' }, 42, true, [42]]) {
          assert.strictEqual(propagator.extract({ traceparent: value }), null)
        }
      })

      it('should reject a repeated traceparent field', () => {
        textMap.traceparent = [
          '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01',
          '00-99998888777766665555444433332222-1111000022223333-01',
        ]
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        assert.strictEqual(propagator.extract(textMap), null)
      })

      it('should accept a single traceparent field represented as an array', () => {
        textMap.traceparent = ['00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01']
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const spanContext = propagator.extract(textMap)

        assert.strictEqual(spanContext._traceId.toString(16), '1111aaaa2222bbbb3333cccc4444dddd')
        assert.strictEqual(spanContext._spanId.toString(16), '5555eeee6666ffff')
      })

      it('should skip extracting upper bits for 64-bit trace IDs', () => {
        textMap.traceparent = '00-00000000000000003333cccc4444dddd-5555eeee6666ffff-01'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']
        config.traceId.DD_TRACE_128_BIT_TRACEID_GENERATION_ENABLED = true

        const carrier = textMap
        const spanContext = propagator.extract(carrier)

        assert.strictEqual(spanContext._traceId.toString(16), '00000000000000003333cccc4444dddd')
        assert.ok(!('_dd.p.tid' in spanContext._trace.tags))
      })

      it('should propagate the version', () => {
        textMap.traceparent = '01-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-4'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)

        propagator.inject(spanContext, carrier)

        assert.match(carrier.traceparent, /^01/)
        assert.match(carrier['x-datadog-tags'], /_dd.p.dm=-4/)
        assert.deepStrictEqual(spanContext._trace.tags['_dd.p.dm'], '-4')
      })

      it('should propagate other vendors', () => {
        textMap.traceparent = '01-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-4'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)

        propagator.inject(spanContext, carrier)

        assert.match(carrier.tracestate, /other=bleh/)
      })

      it('should propagate last datadog id', () => {
        textMap.traceparent = '01-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'other=bleh,dd=s:2;o:foo;t.dm:-4;p:4444eeee6666aaaa'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)
        // Ensure the span context is marked as remote (i.e. not generated by the current process)
        assert.strictEqual(spanContext._isRemote, true)

        propagator.inject(spanContext, carrier)

        assert.match(carrier.tracestate, /p:4444eeee6666aaaa/)
      })

      it('should propagate last datadog id from _dd.parent_id when tracestate has no p entry', () => {
        textMap['x-datadog-trace-id'] = '61185'
        textMap['x-datadog-parent-id'] = '15'
        textMap.traceparent = '00-0000000000000000000000000000ef01-0000000000011ef0-01'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['datadog', 'tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)
        assert.strictEqual(spanContext._isRemote, true)
        assert.strictEqual(spanContext._trace.tags['_dd.parent_id'], '000000000000000f')

        propagator.inject(spanContext, carrier)

        assert.match(carrier.tracestate, /dd=[^,]*p:000000000000000f/)
      })

      it('should fix _dd.p.dm if invalid (non-hyphenated) input is received', () => {
        textMap.traceparent = '01-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:4'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)

        propagator.inject(spanContext, carrier)

        assert.match(carrier['x-datadog-tags'], /_dd.p.dm=-4/)
        assert.deepStrictEqual(spanContext._trace.tags['_dd.p.dm'], '-4')
      })

      it('should maintain hyphen prefix when a default mechanism of 0 is received', () => {
        textMap.traceparent = '01-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-0'
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        const carrier = {}
        const spanContext = propagator.extract(textMap)

        propagator.inject(spanContext, carrier)

        assert.match(carrier['x-datadog-tags'], /_dd.p.dm=-0/)
        assert.deepStrictEqual(spanContext._trace.tags['_dd.p.dm'], '-0')
      })

      it('should log extraction', () => {
        const traceparent = textMap.traceparent = '00-1111aaaa2222bbbb3333cccc4444dddd-5555eeee6666ffff-01'
        const tracestate = textMap.tracestate = 'other=bleh,dd=t.foo_bar_baz_:abc_!@#$%^&*()_+`-~;s:2;o:foo;t.dm:-4'

        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['tracecontext']

        propagator.extract(textMap)

        sinon.assert.called(log.debug)
        assert.strictEqual(log.debug.firstCall.args[0](), [
          'Extract from carrier (tracecontext):',
          `{"traceparent":"${traceparent}","tracestate":"${tracestate}"}.`,
        ].join(' '))
      })
    })

    describe('tracePropagationBehaviorExtract', () => {
      let traceId
      let spanId

      beforeEach(() => {
        traceId = '1111aaaa2222bbbb3333cccc4444dddd'
        spanId = '5555eeee6666ffff'
        textMap = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          'ot-baggage-foo': 'bar',
          traceparent: `00-${traceId}-${spanId}-01`,
          baggage: 'foo=bar',
        }
      })

      afterEach(() => {
        delete process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT
        removeAllBaggageItems()
      })

      it('should reset span links when Trace_Propagation_Behavior_Extract is set to ignore', () => {
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'ignore'
        config = getConfigFresh({
          tracePropagationStyle: {
            extract: ['tracecontext', 'datadog'],
          },
        })
        propagator = new TextMapPropagator(config)
        const extractedContext = propagator.extract(textMap)

        // No span links should occur when we return from extract
        assert.strictEqual(extractedContext._links.length, 0)
      })

      it('should set span link to extracted trace when Trace_Propagation_Behavior_Extract is set to restart', () => {
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'restart'
        config = getConfigFresh({
          tracePropagationStyle: {
            extract: ['tracecontext', 'datadog'],
          },
        })
        propagator = new TextMapPropagator(config)
        const extractedContext = propagator.extract(textMap)

        // Expect to see span links related to the extracted span
        assert.strictEqual(extractedContext._links.length, 1)
        assert.strictEqual(extractedContext._links[0].context.toTraceId(true), traceId)
        assert.strictEqual(extractedContext._links[0].context.toSpanId(true), spanId)
        assert.strictEqual(extractedContext._links[0].attributes.reason, 'propagation_behavior_extract')
        assert.strictEqual(extractedContext._links[0].attributes.context_headers, 'tracecontext')
      })

      it('should not extract baggage when Trace_Propagation_Behavior_Extract is set to ignore', () => {
        setBaggageItem('existing', 'value')
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'ignore'
        config = getConfigFresh({
          tracePropagationStyle: {
            extract: ['tracecontext', 'datadog', 'baggage'],
          },
        })
        textMap = {
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          traceparent: `00-${traceId}-${spanId}-01`,
          baggage: 'foo=bar',
        }
        propagator = new TextMapPropagator(config)
        propagator.extract(textMap)

        assert.deepStrictEqual(getAllBaggageItems(), { existing: 'value' })
      })

      it('should preserve existing baggage for an invalid carrier when extraction behavior is ignore', () => {
        setBaggageItem('existing', 'value')
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'ignore'
        config = getConfigFresh()
        propagator = new TextMapPropagator(config)

        assert.strictEqual(propagator.extract('payload'), null)
        assert.deepStrictEqual(getAllBaggageItems(), { existing: 'value' })
      })

      it('returns null without throwing when ignore mode has no matching extractors', () => {
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'ignore'
        config = getConfigFresh({
          tracePropagationStyle: { extract: ['tracecontext', 'datadog'] },
        })
        propagator = new TextMapPropagator(config)

        assert.strictEqual(propagator.extract({}), null)
      })

      it('returns null without throwing when restart mode has no matching extractors', () => {
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'restart'
        config = getConfigFresh({
          tracePropagationStyle: { extract: ['tracecontext', 'datadog'] },
        })
        propagator = new TextMapPropagator(config)

        assert.strictEqual(propagator.extract({}), null)
      })

      it('falls back to the SQSD context in ignore mode when no extractors match', () => {
        process.env.DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT = 'ignore'
        config = getConfigFresh({
          tracePropagationStyle: { extract: ['tracecontext', 'datadog'] },
        })
        propagator = new TextMapPropagator(config)
        const sqsdCarrier = {
          'x-aws-sqsd-attr-_datadog': JSON.stringify({
            'x-datadog-trace-id': '123',
            'x-datadog-parent-id': '456',
          }),
        }

        const extracted = propagator.extract(sqsdCarrier)

        assert.strictEqual(extracted.toTraceId(), '123')
        assert.strictEqual(extracted.toSpanId(), '456')
      })
    })

    describe('b3 extractor cheap early-return', () => {
      let testPropagator

      beforeEach(() => {
        config = getConfigFresh({
          tracePropagationStyle: { extract: ['b3 single header', 'b3multi'] },
        })
        testPropagator = new TextMapPropagator(config)
      })

      it('returns null without throwing when the b3 carrier is empty', () => {
        assert.strictEqual(testPropagator.extract({}), null)
      })

      it('returns null when the b3 single header is present but not a string', () => {
        assert.strictEqual(testPropagator.extract({ b3: 123 }), null)
        assert.strictEqual(testPropagator.extract({ b3: undefined }), null)
        assert.strictEqual(testPropagator.extract({ b3: [123] }), null)
      })

      it('resolves a repeated b3 single header to the last field the sender wrote', () => {
        const context = testPropagator.extract({
          b3: ['1111aaaa2222bbbb-3333cccc4444dddd-1', '5555eeee6666ffff-7777aaaa8888bbbb-1'],
        })

        assert.strictEqual(context.toTraceId(true), '0000000000000000' + '5555eeee6666ffff')
        assert.strictEqual(context.toSpanId(true), '7777aaaa8888bbbb')
      })

      it('still parses a real b3 single header', () => {
        const context = testPropagator.extract({
          b3: '1111aaaa2222bbbb-3333cccc4444dddd-1',
        })

        assert.strictEqual(context.toTraceId(true), '0000000000000000' + '1111aaaa2222bbbb')
        assert.strictEqual(context.toSpanId(true), '3333cccc4444dddd')
      })

      it('returns null for an all-zero b3 trace ID', () => {
        assert.strictEqual(testPropagator.extract({
          b3: '0000000000000000-3333cccc4444dddd',
        }), null)
      })

      it('returns null when the b3-multi carrier carries no b3 header', () => {
        assert.strictEqual(testPropagator.extract({}), null)
        assert.strictEqual(testPropagator.extract({ 'x-b3-parentspanid': 'ignored' }), null)
      })

      it('still extracts when only the b3 sampled flag is present', () => {
        const context = testPropagator.extract({ 'x-b3-sampled': '1' })

        assert.strictEqual(context._sampling.priority, AUTO_KEEP)
      })

      it('resolves repeated b3-multi fields to the last ones', () => {
        const context = testPropagator.extract({
          'x-b3-traceid': ['1111aaaa2222bbbb', '5555eeee6666ffff'],
          'x-b3-spanid': ['3333cccc4444dddd', '7777aaaa8888bbbb'],
          'x-b3-sampled': ['0', '1'],
          'x-b3-flags': ['0', '1'],
        })

        assert.strictEqual(context.toTraceId(true), '0000000000000000' + '5555eeee6666ffff')
        assert.strictEqual(context.toSpanId(true), '7777aaaa8888bbbb')
        assert.strictEqual(context._sampling.priority, USER_KEEP)
      })

      it('still extracts a full b3-multi carrier', () => {
        const context = testPropagator.extract({
          'x-b3-traceid': '1111aaaa2222bbbb',
          'x-b3-spanid': '3333cccc4444dddd',
          'x-b3-sampled': '1',
        })

        assert.strictEqual(context.toTraceId(true), '0000000000000000' + '1111aaaa2222bbbb')
        assert.strictEqual(context.toSpanId(true), '3333cccc4444dddd')
        assert.strictEqual(context._sampling.priority, AUTO_KEEP)
      })
    })

    describe('legacy baggage extractor cheap key scan', () => {
      // Regression for the regex-per-carrier-key shape that previously ran
      // `key.match(/^ot-baggage-(.+)$/)` against every header on every traced
      // request. The cheap `startsWith` prefilter skips the regex (and the
      // match-object alloc on hits) without changing observable extraction.
      /** @param {Record<string, unknown>} carrier */
      function extractLegacyBaggage (carrier) {
        carrier['x-datadog-trace-id'] = '123'
        carrier['x-datadog-parent-id'] = '456'
        return propagator.extract(carrier)._baggageItems
      }

      it('skips keys that do not start with ot-baggage-', () => {
        const baggageItems = extractLegacyBaggage({
          'x-some-unrelated-header': 'value',
        })
        assert.deepStrictEqual(baggageItems, {})
      })

      it('ignores uppercase prefixes (case-sensitive)', () => {
        const baggageItems = extractLegacyBaggage({
          'OT-BAGGAGE-uppercase': 'ignored',
          'Ot-Baggage-Mixed': 'ignored',
        })
        assert.deepStrictEqual(baggageItems, {})
      })

      it('extracts every ot-baggage- prefixed key', () => {
        const baggageItems = extractLegacyBaggage({
          'ot-baggage-foo': 'bar',
          'ot-baggage-x': 'y',
          'ot-baggage-multi-dash': 'still-works',
        })
        assert.deepStrictEqual(baggageItems, {
          foo: 'bar',
          x: 'y',
          'multi-dash': 'still-works',
        })
      })

      it('resolves a repeated ot-baggage- field to the last one', () => {
        const baggageItems = extractLegacyBaggage({
          'ot-baggage-foo': ['stale', 'current'],
        })
        assert.deepStrictEqual(baggageItems, { foo: 'current' })
      })

      it('skips the bare ot-baggage- prefix without a suffix', () => {
        const baggageItems = extractLegacyBaggage({
          'ot-baggage-': 'ignored',
          'ot-baggage': 'ignored',
          'ot-baggage-foo': 'bar',
        })
        assert.deepStrictEqual(baggageItems, { foo: 'bar' })
      })

      it('skips the entire scan when legacyBaggageEnabled is false', () => {
        const disabledConfig = getConfigFresh({ legacyBaggageEnabled: false })
        const disabledPropagator = new TextMapPropagator(disabledConfig)
        const context = disabledPropagator.extract({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
          'ot-baggage-foo': 'bar',
        })
        assert.deepStrictEqual(context._baggageItems, {})
      })
    })

    describe('extract dispatch table', () => {
      it('skips the warn for the silent baggage entry', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['baggage']

        assert.strictEqual(propagator.extract({}), null)
        sinon.assert.notCalled(log.warn)
      })

      it('skips the warn for the none propagation style', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['none']

        assert.strictEqual(propagator.extract({}), null)
        sinon.assert.notCalled(log.warn)
      })

      it('warns once per unknown style without crashing the extract loop', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['unknown_style']

        assert.strictEqual(propagator.extract({}), null)
        sinon.assert.calledOnceWithExactly(log.warn, 'Unknown propagation style:', 'unknown_style')
      })

      it('continues to the next extractor when one returns undefined', () => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['unknown_style', 'datadog']

        const extracted = propagator.extract({
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
        })

        assert.strictEqual(extracted.toTraceId(), '123')
        assert.strictEqual(extracted.toSpanId(), '456')
        sinon.assert.calledOnceWithExactly(log.warn, 'Unknown propagation style:', 'unknown_style')
      })
    })

    describe('b3-multi empty extraction path', () => {
      beforeEach(() => {
        config.propagation.DD_TRACE_PROPAGATION_STYLE_EXTRACT = ['b3multi']
      })

      it('returns null when an empty b3-sampled value defeats the fast-path guard', () => {
        assert.strictEqual(propagator.extract({ 'x-b3-sampled': '' }), null)
      })

      it('returns null when invalid trace/span ids pair with a falsy sampled value', () => {
        const context = propagator.extract({
          'x-b3-traceid': 'not-hex',
          'x-b3-spanid': 'not-hex',
          'x-b3-sampled': '',
        })

        assert.strictEqual(context, null)
      })
    })

    describe('SQSD carrier with invalid JSON', () => {
      it('extract() returns null when the SQSD header carries malformed JSON', () => {
        const extracted = propagator.extract({
          'x-aws-sqsd-attr-_datadog': '{not valid json',
        })

        assert.strictEqual(extracted, null)
      })

      it('extract() falls back to the live carrier when SQSD JSON is malformed', () => {
        const extracted = propagator.extract({
          'x-aws-sqsd-attr-_datadog': '{not valid json',
          'x-datadog-trace-id': '123',
          'x-datadog-parent-id': '456',
        })

        assert.strictEqual(extracted.toTraceId(), '123')
        assert.strictEqual(extracted.toSpanId(), '456')
      })
    })
  })
})
