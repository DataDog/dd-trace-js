'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { describe, it, beforeEach } = require('mocha')
const dc = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')
const { storage } = require('../../../../datadog-core')
const { isACFActive } = require('../../../../datadog-core/src/storage')
const { endpointNameFromTags } = require('../../../src/profiling/webspan-utils')
const id = require('../../../src/id')

// Test adapter: these specs predate the constructor reading canonical DD_PROFILING_*
// names off the tracer config. Map the legacy flat option names to the (config, runtime)
// shape the wall profiler now expects. The sampling interval is a fixed constant the
// profiler imports directly, so it is no longer a configurable option.
function makeWall (Cls, {
  asyncContextFrameEnabled = false,
  codeHotspotsEnabled = false,
  cpuProfilingEnabled = false,
  endpointCollectionEnabled = false,
  flushInterval = 60 * 1e3,
  heartbeatInterval = 60 * 1e3,
  timelineEnabled = false,
  v8ProfilerBugWorkaroundEnabled = false,
  otlp = false,
} = {}) {
  return new Cls({
    OTEL_PROFILES_EXPORTER: otlp ? 'otlp' : undefined,
    DD_PROFILING_CODEHOTSPOTS_ENABLED: codeHotspotsEnabled,
    DD_PROFILING_CPU_ENABLED: cpuProfilingEnabled,
    DD_PROFILING_ENDPOINT_COLLECTION_ENABLED: endpointCollectionEnabled,
    DD_PROFILING_TIMELINE_ENABLED: timelineEnabled,
    DD_PROFILING_V8_PROFILER_BUG_WORKAROUND: v8ProfilerBugWorkaroundEnabled,
    telemetry: { DD_TELEMETRY_HEARTBEAT_INTERVAL: heartbeatInterval },
  }, { asyncContextFrameEnabled, flushInterval })
}

describe('profilers/native/wall', () => {
  let NativeWallProfiler
  let pprof
  let captured0

  beforeEach(() => {
    captured0 = { visit: sinon.stub().returns({ hasMissingMapFiles: false }) }
    pprof = {
      time: {
        start: sinon.stub(),
        stopAndCapture: sinon.stub().returns(captured0),
        setContext: sinon.stub(),
        getContext: sinon.stub(),
        v8ProfilerStuckEventLoopDetected: sinon.stub().returns(false),
        constants: {
          kSampleCount: 0,
          NON_JS_THREADS_FUNCTION_NAME: 'Non JS threads activity',
        },
        getState: sinon.stub().returns({ 0: 0 }),
        getMetrics: sinon.stub().returns({
          totalAsyncContextCount: 0,
          usedAsyncContextCount: 0,
        }),
      },
    }

    NativeWallProfiler = proxyquire('../../../src/profiling/profilers/wall', {
      '@datadog/pprof': pprof,
    })
  })

  it('should prefer the resource name as the endpoint', () => {
    const tags = {
      'http.method': 'GET',
      'http.route': '/foo/bar',
      'resource.name': 'GET /resolved',
    }

    assert.strictEqual(endpointNameFromTags(tags), 'GET /resolved')
  })

  it('should build the endpoint from the method and route', () => {
    assert.strictEqual(endpointNameFromTags({
      'http.method': 'GET',
      'http.route': '/foo/bar',
    }), 'GET /foo/bar')
  })

  it('should build the same endpoint from OTel tags', () => {
    assert.strictEqual(endpointNameFromTags({
      'http.request.method': 'GET',
      'http.route': '/foo/bar',
    }), 'GET /foo/bar')
  })

  it('should use the original method for an unknown OTel method', () => {
    assert.strictEqual(endpointNameFromTags({
      'http.request.method': '_OTHER',
      'http.request.method_original': 'PROPFIND',
      'http.route': '/foo/bar',
    }), 'PROPFIND /foo/bar')
  })

  it('should use the route when the method is missing', () => {
    assert.strictEqual(endpointNameFromTags({ 'http.route': '/foo/bar' }), '/foo/bar')
  })

  it('should report whether it collects CPU time', () => {
    assert.strictEqual(makeWall(NativeWallProfiler, { cpuProfilingEnabled: true }).collectsCpuTime, true)
    assert.strictEqual(makeWall(NativeWallProfiler, { cpuProfilingEnabled: false }).collectsCpuTime, false)
  })

  it('should start the internal time profiler', () => {
    const profiler = makeWall(NativeWallProfiler)

    profiler.start()

    sinon.assert.calledOnce(pprof.time.start)
    sinon.assert.calledWith(pprof.time.start,
      {
        intervalMicros: 1e6 / 99,
        durationMillis: 60000,
        sourceMapper: undefined,
        withContexts: false,
        lineNumbers: false,
        workaroundV8Bug: false,
        collectCpuTime: false,
        useCPED: false,
      })
  })

  it('should use the provided configuration options', () => {
    const profiler = makeWall(NativeWallProfiler, { flushInterval: 30000 })

    profiler.start()
    profiler.stop()

    sinon.assert.calledWith(pprof.time.start,
      {
        intervalMicros: 1e6 / 99,
        durationMillis: 30000,
        sourceMapper: undefined,
        withContexts: false,
        lineNumbers: false,
        workaroundV8Bug: false,
        collectCpuTime: false,
        useCPED: false,
      })
  })

  it('should not stop when not started', () => {
    const profiler = makeWall(NativeWallProfiler)

    profiler.stop()

    sinon.assert.notCalled(pprof.time.stopAndCapture)
  })

  it('should stop the internal time profiler', () => {
    const profiler = makeWall(NativeWallProfiler)

    profiler.start()
    profiler.stop()

    sinon.assert.calledOnce(pprof.time.stopAndCapture)
  })

  it('should stop the internal time profiler only once', () => {
    const profiler = makeWall(NativeWallProfiler)

    profiler.start()
    profiler.stop()
    profiler.stop()

    sinon.assert.calledOnce(pprof.time.stopAndCapture)
  })

  for (const asyncContextFrameEnabled of [true, false]) {
    it(`should uninstrument legacy storage when stopped (asyncContextFrameEnabled=${asyncContextFrameEnabled})`, () => {
      const legacyStorage = storage('legacy')
      const profiler = makeWall(NativeWallProfiler, { asyncContextFrameEnabled, codeHotspotsEnabled: true })

      profiler.start()
      assert.ok(Object.hasOwn(legacyStorage, 'enterWith'))
      // run() needs separate instrumentation only when the runtime doesn't use ACF.
      assert.strictEqual(Object.hasOwn(legacyStorage, 'run'), !isACFActive)

      profiler.capture(true)
      assert.ok(Object.hasOwn(legacyStorage, 'enterWith'))

      profiler.capture(false)
      assert.strictEqual(Object.hasOwn(legacyStorage, 'enterWith'), false)
      assert.strictEqual(Object.hasOwn(legacyStorage, 'run'), false)

      profiler.start()
      assert.ok(Object.hasOwn(legacyStorage, 'enterWith'))

      profiler.stop()
      assert.strictEqual(Object.hasOwn(legacyStorage, 'enterWith'), false)
      assert.strictEqual(Object.hasOwn(legacyStorage, 'run'), false)
    })

    it(`should ${asyncContextFrameEnabled ? 'not ' : ''}need the async hook (asyncContextFrameEnabled=${
      asyncContextFrameEnabled})`, () => {
      const acquireChannels = sinon.spy()
      const releaseChannels = sinon.spy()
      const WallProfiler = proxyquire('../../../src/profiling/profilers/wall', {
        '@datadog/pprof': pprof,
        '../../storage-channels': { acquireChannels, releaseChannels },
      })
      const profiler = makeWall(WallProfiler, { asyncContextFrameEnabled, codeHotspotsEnabled: true })

      profiler.start()
      sinon.assert.calledOnceWithExactly(acquireChannels, !asyncContextFrameEnabled)

      profiler.stop()
      sinon.assert.calledOnceWithExactly(releaseChannels, !asyncContextFrameEnabled)
    })
  }

  it('should provide info', () => {
    const profiler = makeWall(NativeWallProfiler)
    profiler.start()
    const info = profiler.getInfo()
    profiler.stop()

    assert.notStrictEqual(info.totalAsyncContextCount, undefined)
    assert.notStrictEqual(info.usedAsyncContextCount, undefined)
  })

  it('should collect profiles from the internal time profiler', () => {
    const profiler = makeWall(NativeWallProfiler)

    assert.strictEqual(profiler.isStarted(), false)
    profiler.start()
    assert.strictEqual(profiler.isStarted(), true)

    const profile = profiler.capture(true)

    assert.strictEqual(profile, captured0)

    sinon.assert.calledOnce(pprof.time.stopAndCapture)
    sinon.assert.calledOnce(pprof.time.start)
    assert.strictEqual(profiler.isStarted(), true)
    profiler.stop()
    assert.strictEqual(profiler.isStarted(), false)
    sinon.assert.calledTwice(pprof.time.stopAndCapture)
  })

  it('should capture OTLP profiles with timestamps as sample timestamps instead of labels', () => {
    const profiler = makeWall(NativeWallProfiler, { timelineEnabled: true, otlp: true })
    profiler.start()

    assert.strictEqual(profiler.capture(true), captured0)

    sinon.assert.calledOnceWithExactly(pprof.time.stopAndCapture, true, sinon.match({ samplePerContext: true }))
    assert.strictEqual(profiler.isStarted(), true)
    const { generateLabels } = pprof.time.stopAndCapture.firstCall.args[1]
    // Semantic-convention attributes and Datadog execution context labels, and no end_timestamp_ns: the time is the
    // sample's timestamp
    const threadLabels = {
      'thread.name': 'Main Event Loop',
      'thread.id': 0,
      'process.context.label.datadog.os_thread_id': require('@datadog/pprof').getNativeThreadId().toString(),
    }
    assert.deepStrictEqual(generateLabels({ node: {}, context: undefined }), threadLabels)
    assert.deepStrictEqual(generateLabels({ node: {}, context: { timestamp: 1234n, asyncId: 7 } }), {
      ...threadLabels,
      'process.context.label.datadog.async_id': 7,
    })
    assert.deepStrictEqual(generateLabels({ node: { name: 'Non JS threads activity' } }), {
      'thread.name': 'Non-JS threads',
    })
    // A span's IDs, for the sample's link, and its local root span ID and endpoint. The trace ID is its lower 64
    // bits' identifier and the hex of its upper 64 bits, as span contexts have them.
    const ref = {
      spanId: 42n,
      rootSpanId: 41n,
      traceIdLow: id('00000000000000ff', 16),
      traceIdHigh: '0123456789abcdef',
      endpoint: 'GET /',
    }
    assert.deepStrictEqual(generateLabels({ node: {}, context: { timestamp: 1234n, context: { ref } } }), {
      ...threadLabels,
      'span id': 42n,
      'trace id': 0x0123456789abcdef00000000000000ffn,
      'process.context.label.datadog.local_root_span_id': 41n,
      'process.context.label.datadog.trace_endpoint': 'GET /',
    })
    // Made once for the span's samples
    assert.strictEqual(ref.traceId, 0x0123456789abcdef00000000000000ffn)
    const traceIdOf = (traceIdLow, traceIdHigh) => {
      const labels = generateLabels({
        node: {},
        context: { timestamp: 1234n, context: { ref: { spanId: 42n, traceIdLow, traceIdHigh } } },
      })
      return labels['trace id']
    }
    // A 64-bit trace ID, without upper bits
    assert.strictEqual(traceIdOf(id('00000000000000ff', 16), undefined), 0xffn)
    // A 128-bit identifier has its upper bits itself
    assert.strictEqual(
      traceIdOf(id('0123456789abcdef00000000000000ff', 16), 'ffffffffffffffff'),
      0x0123456789abcdef00000000000000ffn
    )
    // Upper bits that aren't 64 bits of hex are left out, rather than throw
    assert.strictEqual(traceIdOf(id('00000000000000ff', 16), 'not hex'), 0xffn)
    // Without a trace ID there is no link to make
    const refWithoutTrace = { spanId: 42n, rootSpanId: 41n }
    assert.deepStrictEqual(
      generateLabels({ node: {}, context: { timestamp: 1234n, context: { ref: refWithoutTrace } } }),
      { ...threadLabels, 'process.context.label.datadog.local_root_span_id': 41n }
    )

    profiler.capture(false)
    assert.strictEqual(profiler.isStarted(), false)
  })

  it('should capture OTLP profiles with custom labels as execution context labels', () => {
    const profiler = makeWall(NativeWallProfiler, {
      timelineEnabled: true,
      asyncContextFrameEnabled: true,
      otlp: true,
    })
    profiler.start()

    profiler.capture(true)

    const { generateLabels } = pprof.time.stopAndCapture.firstCall.args[1]
    const customLabels = { customer: 'acme', 'datadog.os_thread_id': 'custom' }
    const context = { timestamp: 1234n, context: [{ rootSpanId: 41n }, customLabels] }
    const labels = generateLabels({ node: {}, context })
    assert.deepStrictEqual(labels, {
      'process.context.label.customer': 'acme',
      // Internal labels take precedence over custom labels of the same key
      'process.context.label.datadog.os_thread_id': require('@datadog/pprof').getNativeThreadId().toString(),
      'thread.name': 'Main Event Loop',
      'thread.id': 0,
      'process.context.label.datadog.local_root_span_id': 41n,
    })

    // A labels object changed between profiles has its new values in the next one, as in pprof
    customLabels.customer = 'beta'
    profiler.capture(true)
    const { generateLabels: generateNextLabels } = pprof.time.stopAndCapture.secondCall.args[1]
    assert.strictEqual(generateNextLabels({ node: {}, context })['process.context.label.customer'], 'beta')

    profiler.capture(false)
  })

  it('should capture pprof profiles with pprof labels', () => {
    const profiler = makeWall(NativeWallProfiler, { timelineEnabled: true })
    profiler.start()

    profiler.capture(true)

    const options = pprof.time.stopAndCapture.firstCall.args[1]
    assert.strictEqual(options.samplePerContext, undefined)
    const context = { timestamp: 1234n, context: { ref: { spanId: 42n } } }
    const labels = options.generateLabels({ node: {}, context })
    assert.strictEqual(labels['span id'], 42n)
    // The timeline's sample time is a label
    assert.strictEqual(labels.end_timestamp_ns, 1234000n)

    profiler.capture(false)
  })

  it('should collect profiles from the internal time profiler and stop profiler if not restarted', () => {
    const profiler = makeWall(NativeWallProfiler)

    profiler.start()

    const profile = profiler.capture(false)

    assert.strictEqual(profile, captured0)

    sinon.assert.calledOnce(pprof.time.stopAndCapture)
    sinon.assert.calledOnce(pprof.time.start)
    assert.strictEqual(profiler.isStarted(), false)
    profiler.stop()
    sinon.assert.calledOnce(pprof.time.stopAndCapture)
  })

  it('should publish v8 bug warning to the central log warn channel', () => {
    pprof.time.v8ProfilerStuckEventLoopDetected = sinon.stub().returns(1)
    const { warnChannel } = require('../../../src/log/channels')
    const warnings = []
    const subscriber = msg => warnings.push(msg)
    warnChannel.subscribe(subscriber)

    try {
      const profiler = makeWall(NativeWallProfiler)
      profiler.start()
      profiler.capture(true)
      profiler.stop()

      assert.ok(
        warnings.some(m => m.includes('v8 profiler stuck event loop')),
        `Expected v8 warning in: ${inspect(warnings)}`
      )
    } finally {
      warnChannel.unsubscribe(subscriber)
    }
  })

  it('should build pprof profiles with low-cardinality labels and columns for unminification', () => {
    const profiler = makeWall(NativeWallProfiler)
    profiler.setCustomLabelKeys(['customer'])

    assert.deepStrictEqual(profiler.pprofBuilderOptions, {
      lowCardinalityLabels: ['thread name', 'thread id', 'os thread id', 'trace endpoint', 'customer'],
      columnNumbers: 'emit',
    })
  })

  it('should use mapper if given', () => {
    const profiler = makeWall(NativeWallProfiler)

    const mapper = {}

    profiler.start({ mapper })
    profiler.stop()

    sinon.assert.calledWith(pprof.time.start,
      {
        intervalMicros: 1e6 / 99,
        durationMillis: 60000,
        sourceMapper: mapper,
        withContexts: false,
        lineNumbers: false,
        workaroundV8Bug: false,
        collectCpuTime: false,
        useCPED: false,
      })
  })

  it('should generate appropriate sample labels', () => {
    const profiler = makeWall(NativeWallProfiler, { timelineEnabled: true })
    profiler.start()
    profiler.stop()

    function expectLabels (context, expected) {
      const actual = profiler._generateLabels({ node: {}, context })
      assert.deepStrictEqual(actual, expected)
    }

    assert.deepStrictEqual(profiler._generateLabels({ node: { name: 'Non JS threads activity' } }), {
      'thread name': 'Non-JS threads',
      'thread id': 'NA',
      'os thread id': 'NA',
    })

    const shared = require('../../../src/profiling/profilers/shared')
    const nativeThreadId = shared.getThreadLabels()['os thread id']
    const threadInfo = {
      'thread name': 'Main Event Loop',
      'thread id': '0',
      'os thread id': nativeThreadId,
    }

    expectLabels(undefined, threadInfo)

    const threadInfoWithTimestamp = {
      ...threadInfo,
      end_timestamp_ns: 1234000n,
    }

    expectLabels({ timestamp: 1234n }, threadInfoWithTimestamp)

    expectLabels({ timestamp: 1234n, asyncId: -1 }, threadInfoWithTimestamp)

    expectLabels({ timestamp: 1234n, asyncId: 1 }, {
      ...threadInfoWithTimestamp,
      'async id': 1,
    })

    expectLabels({ timestamp: 1234n, context: {} }, threadInfoWithTimestamp)

    expectLabels({ timestamp: 1234n, context: { ref: {} } }, threadInfoWithTimestamp)

    expectLabels({ timestamp: 1234n, context: { ref: { spanId: 'foo' } } }, {
      ...threadInfoWithTimestamp,
      'span id': 'foo',
    })

    expectLabels({ timestamp: 1234n, context: { ref: { rootSpanId: 'foo' } } }, {
      ...threadInfoWithTimestamp,
      'local root span id': 'foo',
    })

    expectLabels({
      timestamp: 1234n,
      context: { ref: { webTags: { 'http.method': 'GET', 'http.route': '/foo/bar' } } },
    }, {
      ...threadInfoWithTimestamp,
      'trace endpoint': 'GET /foo/bar',
    })

    expectLabels({
      timestamp: 1234n,
      context: { ref: { webTags: { 'http.request.method': 'GET', 'http.route': '/foo/bar' } } },
    }, {
      ...threadInfoWithTimestamp,
      'trace endpoint': 'GET /foo/bar',
    })

    expectLabels({ timestamp: 1234n, context: { ref: { endpoint: 'GET /foo/bar/2' } } }, {
      ...threadInfoWithTimestamp,
      'trace endpoint': 'GET /foo/bar/2',
    })

    // All at once
    expectLabels({
      timestamp: 1234n,
      asyncId: 2,
      context: {
        ref: {
          spanId: '1234567890',
          rootSpanId: '0987654321',
          webTags: { 'http.method': 'GET', 'http.route': '/foo/bar' },
        },
      },
    }, {
      ...threadInfoWithTimestamp,
      'async id': 2,
      'span id': '1234567890',
      'local root span id': '0987654321',
      'trace endpoint': 'GET /foo/bar',
    })
  })

  describe('_generateLabels with custom labels (ACF)', () => {
    it('should include custom labels from array context', () => {
      const profiler = makeWall(NativeWallProfiler, {
        timelineEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()
      profiler.stop()

      const shared = require('../../../src/profiling/profilers/shared')
      const nativeThreadId = shared.getThreadLabels()['os thread id']
      const threadInfo = {
        'thread name': 'Main Event Loop',
        'thread id': '0',
        'os thread id': nativeThreadId,
      }

      // Array context: [profilingContext, customLabels]
      const actual = profiler._generateLabels({
        node: {},
        context: {
          timestamp: 1234n,
          context: [
            { spanId: '123', rootSpanId: '456' },
            { customer: 'acme', region: 'us-east' },
          ],
        },
      })

      assert.deepStrictEqual(actual, {
        ...threadInfo,
        end_timestamp_ns: 1234000n,
        'span id': '123',
        'local root span id': '456',
        customer: 'acme',
        region: 'us-east',
      })
    })

    it('should handle array context with empty profiling context', () => {
      const profiler = makeWall(NativeWallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()
      profiler.stop()

      const shared = require('../../../src/profiling/profilers/shared')
      const nativeThreadId = shared.getThreadLabels()['os thread id']
      const threadInfo = {
        'thread name': 'Main Event Loop',
        'thread id': '0',
        'os thread id': nativeThreadId,
      }

      // ref is not an object (e.g. undefined) but custom labels exist
      const actual = profiler._generateLabels({
        node: {},
        context: {
          context: [undefined, { tier: 'premium' }],
        },
      })

      assert.deepStrictEqual(actual, {
        ...threadInfo,
        tier: 'premium',
      })
    })

    it('should not treat non-ACF ref context as array', () => {
      const profiler = makeWall(NativeWallProfiler, {
        timelineEnabled: true,
        asyncContextFrameEnabled: false,
      })
      profiler.start()
      profiler.stop()

      const shared = require('../../../src/profiling/profilers/shared')
      const nativeThreadId = shared.getThreadLabels()['os thread id']
      const threadInfo = {
        'thread name': 'Main Event Loop',
        'thread id': '0',
        'os thread id': nativeThreadId,
      }

      // In non-ACF mode, context.context.ref is used, not context.context
      const actual = profiler._generateLabels({
        node: {},
        context: {
          timestamp: 1234n,
          context: { ref: { spanId: '789' } },
        },
      })

      assert.deepStrictEqual(actual, {
        ...threadInfo,
        end_timestamp_ns: 1234000n,
        'span id': '789',
      })
    })
  })

  describe('runWithLabels', () => {
    let enterCh
    let currentStore
    let localPprof
    let WallProfiler

    beforeEach(() => {
      enterCh = dc.channel('dd-trace:storage:enter')
      currentStore = null

      localPprof = {
        ...pprof,
        time: {
          ...pprof.time,
          setContext: sinon.stub(),
          getContext: sinon.stub(),
          runWithContext: sinon.stub(),
        },
      }

      WallProfiler = proxyquire('../../../src/profiling/profilers/wall', {
        '@datadog/pprof': localPprof,
        '../../storage-channels': {
          enterCh,
          beforeCh: dc.channel('dd-trace:storage:before'),
          spanFinishCh: dc.channel('dd-trace:span:finish'),
          tagsUpdateCh: dc.channel('dd-trace:span:tags:update'),
          getActiveSpan: () => currentStore && currentStore.span,
          acquireChannels: () => {},
          releaseChannels: () => {},
        },
      })
    })

    it('should call runWithContext with array context when ACF is enabled', () => {
      localPprof.time.getContext.returns({ spanId: '123' })
      localPprof.time.runWithContext.callsFake((ctx, fn) => fn())

      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      let called = false
      profiler.runWithLabels({ customer: 'acme' }, () => { called = true })

      assert.ok(called)
      sinon.assert.calledOnce(localPprof.time.runWithContext)
      const [ctx] = localPprof.time.runWithContext.firstCall.args
      assert.ok(Array.isArray(ctx), `Expected array, got ${inspect(ctx)}`)
      assert.deepStrictEqual(ctx[0], { spanId: '123' })
      assert.deepStrictEqual(ctx[1], { customer: 'acme' })

      profiler.stop()
    })

    it('should merge labels when nested', () => {
      // Outer call: no existing array context
      localPprof.time.getContext.onFirstCall().returns({ spanId: '123' })
      // Inner call: existing array context from outer call
      localPprof.time.getContext.onSecondCall().returns([{ spanId: '123' }, { customer: 'acme' }])
      localPprof.time.runWithContext.callsFake((ctx, fn) => fn())

      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      profiler.runWithLabels({ customer: 'acme' }, () => {
        profiler.runWithLabels({ region: 'us-east' }, () => {})
      })

      const innerCtx = localPprof.time.runWithContext.secondCall.args[0]
      assert.ok(Array.isArray(innerCtx), `Expected array, got ${inspect(innerCtx)}`)
      assert.deepStrictEqual(innerCtx[0], { spanId: '123' })
      assert.deepStrictEqual(innerCtx[1], { customer: 'acme', region: 'us-east' })

      profiler.stop()
    })

    it('should override outer labels with inner labels of same key', () => {
      localPprof.time.getContext.onFirstCall().returns({})
      localPprof.time.getContext.onSecondCall().returns([{}, { customer: 'acme' }])
      localPprof.time.runWithContext.callsFake((ctx, fn) => fn())

      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      profiler.runWithLabels({ customer: 'acme' }, () => {
        profiler.runWithLabels({ customer: 'beta' }, () => {})
      })

      const innerCtx = localPprof.time.runWithContext.secondCall.args[0]
      assert.deepStrictEqual(innerCtx[1], { customer: 'beta' })

      profiler.stop()
    })

    it('should passthrough when ACF is not enabled', () => {
      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: false,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      let called = false
      const result = profiler.runWithLabels({ customer: 'acme' }, () => {
        called = true
        return 42
      })

      assert.ok(called)
      assert.strictEqual(result, 42)
      sinon.assert.notCalled(localPprof.time.runWithContext)

      profiler.stop()
    })

    it('should passthrough when contexts are not enabled', () => {
      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      let called = false
      profiler.runWithLabels({ customer: 'acme' }, () => { called = true })

      assert.ok(called)
      sinon.assert.notCalled(localPprof.time.runWithContext)

      profiler.stop()
    })

    it('should let internal labels overwrite custom labels with same key', () => {
      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()
      profiler.stop()

      const shared = require('../../../src/profiling/profilers/shared')
      const nativeThreadId = shared.getThreadLabels()['os thread id']

      // Custom label collides with internal 'span id' label
      const actual = profiler._generateLabels({
        node: {},
        context: {
          context: [
            { spanId: '123' },
            { 'span id': 'should-be-overwritten', customer: 'acme' },
          ],
        },
      })

      assert.deepStrictEqual(actual, {
        'thread name': 'Main Event Loop',
        'thread id': '0',
        'os thread id': nativeThreadId,
        'span id': '123',
        customer: 'acme',
      })
    })

    it('should preserve custom labels in #enter when custom labels are active', () => {
      const customLabelsCtx = [{ spanId: '123' }, { customer: 'acme' }]
      localPprof.time.getContext.returns(customLabelsCtx)
      localPprof.time.runWithContext.callsFake((ctx, fn) => {
        // Simulate #enter being called inside runWithContext scope
        currentStore = { span: null }
        enterCh.publish()
        return fn()
      })

      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      profiler.runWithLabels({ customer: 'acme' }, () => {})

      // Verify that setContext was called with an array preserving custom labels
      const setContextCall = localPprof.time.setContext.lastCall
      assert.ok(setContextCall, 'setContext should have been called')
      const setCtx = setContextCall.args[0]
      assert.ok(Array.isArray(setCtx), 'setContext should receive an array when custom labels are active')
      assert.deepStrictEqual(setCtx[1], { customer: 'acme' })

      profiler.stop()
    })

    it('should skip setContext when profiling context is unchanged (array)', () => {
      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      // Activate custom labels
      localPprof.time.getContext.returns({})
      localPprof.time.runWithContext.callsFake((ctx, fn) => fn())
      profiler.runWithLabels({ customer: 'acme' }, () => {})

      // Now simulate #enter where the profiling context is the same object
      const sameCtx = { spanId: '123' }
      localPprof.time.getContext.returns([sameCtx, { customer: 'acme' }])

      // Make getActiveSpan return a span that produces sameCtx
      const spanCtx = { _spanId: {}, _parentId: null, _tags: {}, _trace: { started: [] } }
      const span = { context: () => spanCtx }
      spanCtx._trace.started.push(span)
      currentStore = { span }

      // First enter — sets context
      enterCh.publish()
      const callCountAfterFirst = localPprof.time.setContext.callCount

      // Second enter with same span — getActiveSpan returns same cached context
      const lastCtx = localPprof.time.setContext.lastCall?.args[0]?.[0] ?? sameCtx
      localPprof.time.getContext.returns([lastCtx, { customer: 'acme' }])
      enterCh.publish()

      // setContext should not have been called again since the profiling context is the same object
      assert.strictEqual(localPprof.time.setContext.callCount, callCountAfterFirst)

      profiler.stop()
    })

    it('should skip setContext when context is unchanged (non-array)', () => {
      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      // Activate the monotonic flag
      localPprof.time.getContext.returns({})
      localPprof.time.runWithContext.callsFake((ctx, fn) => fn())
      profiler.runWithLabels({ customer: 'acme' }, () => {})

      // Simulate an async context without custom labels
      const sameCtx = { spanId: '456' }
      const spanCtx = { _spanId: {}, _parentId: null, _tags: {}, _trace: { started: [] } }
      const span = { context: () => spanCtx }
      spanCtx._trace.started.push(span)
      currentStore = { span }

      // First enter — sets context
      localPprof.time.getContext.returns(sameCtx)
      enterCh.publish()
      const callCountAfterFirst = localPprof.time.setContext.callCount

      // Second enter — getContext returns the same object that was just set
      const lastSet = localPprof.time.setContext.lastCall.args[0]
      localPprof.time.getContext.returns(lastSet)
      enterCh.publish()

      // setContext should not have been called again
      assert.strictEqual(localPprof.time.setContext.callCount, callCountAfterFirst)

      profiler.stop()
    })

    it('should preserve custom labels in #enter for async continuations after runWithLabels returns', () => {
      // After runWithLabels returns, async continuations still carry the custom
      // labels in their CPED frame. The monotonic flag ensures #enter checks.
      const profiler = makeWall(WallProfiler, {
        asyncContextFrameEnabled: true,
        codeHotspotsEnabled: true,
      })
      profiler.start()

      // First call sets the monotonic flag
      localPprof.time.getContext.returns({})
      localPprof.time.runWithContext.callsFake((ctx, fn) => fn())
      profiler.runWithLabels({ customer: 'acme' }, () => {})

      // Now simulate an async continuation where getContext returns array
      // (CPED frame from the runWithContext scope is restored)
      localPprof.time.getContext.returns([{ spanId: '789' }, { customer: 'acme' }])
      currentStore = { span: null }
      enterCh.publish()

      // #enter should have preserved the custom labels
      const setCtx = localPprof.time.setContext.lastCall.args[0]
      assert.ok(Array.isArray(setCtx), 'setContext should receive an array for async continuations')
      assert.deepStrictEqual(setCtx[1], { customer: 'acme' })

      profiler.stop()
    })
  })

  describe('webTags caching in getProfilingContext', () => {
    // TracingPlugin.startSpan() calls storage.enterWith({span}) immediately on span
    // creation, before the plugin calls addRequestTags() to set span.type='web'.
    // This means the first enterCh event fires with span.type unset. The profiler
    // caches the profilingContext with webTags=undefined. When addRequestTags()
    // later sets span.type='web', the dd-trace:span:tags:update channel fires and
    // the profiler updates the cached context's webTags in place.
    let enterCh
    let tagsUpdateCh
    let currentStore
    let localPprof
    let WallProfiler

    beforeEach(() => {
      enterCh = dc.channel('dd-trace:storage:enter')
      tagsUpdateCh = dc.channel('dd-trace:span:tags:update')
      currentStore = null

      // Fresh setContext stub so we can track calls independently per test.
      localPprof = {
        ...pprof,
        time: {
          ...pprof.time,
          setContext: sinon.stub(),
          getContext: sinon.stub(),
        },
      }

      WallProfiler = proxyquire('../../../src/profiling/profilers/wall', {
        '@datadog/pprof': localPprof,
        '../../storage-channels': {
          enterCh,
          beforeCh: dc.channel('dd-trace:storage:before'),
          spanFinishCh: dc.channel('dd-trace:span:finish'),
          tagsUpdateCh: dc.channel('dd-trace:span:tags:update'),
          getActiveSpan: () => currentStore && currentStore.span,
          acquireChannels: () => {},
          releaseChannels: () => {},
        },
      })
    })

    function makeWebSpan () {
      const tags = {}
      const spanId = {}
      const ctx = {
        _tags: tags,
        _spanId: spanId,
        _parentId: null,
        _trace: { started: [] },
        getTags () { return this._tags },
      }
      const span = { context: () => ctx }
      ctx._trace.started.push(span)
      return { span, tags, spanId }
    }

    function makeChildSpan (webSpanId, webSpan) {
      const tags = { 'span.type': 'router' }
      const spanId = {}
      // Shares the parent's _trace, as spans of one trace chunk do: it is the
      // object holding the started-spans list the parent walk reads, and what the
      // shared cache scopes its per-trace bookkeeping to.
      const trace = webSpan.context()._trace
      const ctx = {
        _tags: tags,
        _spanId: spanId,
        _parentId: webSpanId,
        _trace: trace,
        getTags () { return this._tags },
      }
      const span = { context: () => ctx }
      trace.started.push(span)
      return { span, tags }
    }

    it('should resolve webTags via tags update channel (ACF path)', () => {
      const { span: webSpan, tags: webSpanTags } = makeWebSpan()
      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      // First activation: span.type not yet set → webTags cached as undefined
      currentStore = { span: webSpan }
      enterCh.publish()
      const ctx0 = localPprof.time.setContext.getCall(0).args[0]
      assert.strictEqual(ctx0.webTags, undefined)

      // Re-activation alone won't resolve webTags — cached context returned as-is
      webSpanTags['span.type'] = 'web'
      enterCh.publish()
      assert.strictEqual(localPprof.time.setContext.getCall(1).args[0], ctx0)
      assert.strictEqual(ctx0.webTags, undefined)

      // The tags update channel resolves it in place — no re-activation needed
      tagsUpdateCh.publish(webSpan)
      assert.strictEqual(ctx0.webTags, webSpanTags)

      profiler.stop()
    })

    it('should resolve webTags via tags update channel (non-ACF path)', () => {
      const { span: webSpan, tags: webSpanTags } = makeWebSpan()
      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: false,
      })
      profiler.start()

      const contextHolder = localPprof.time.setContext.getCall(0).args[0]

      // First activation: span.type not yet set → webTags cached as undefined
      currentStore = { span: webSpan }
      enterCh.publish()
      assert.strictEqual(contextHolder.ref.webTags, undefined)

      // Re-activation alone won't resolve webTags — cached context returned as-is
      webSpanTags['span.type'] = 'web'
      enterCh.publish()
      assert.strictEqual(contextHolder.ref.webTags, undefined)

      // The tags update channel resolves it in place through the ref
      tagsUpdateCh.publish(webSpan)
      assert.strictEqual(contextHolder.ref.webTags, webSpanTags)

      profiler.stop()
    })

    it('should only snapshot the fallback endpoint once its value has settled (non-ACF path)', () => {
      // The endpoint snapshot on the sample context is a fallback for when the
      // tag bag is no longer readable at serialization time, and it is never
      // refreshed once set — so capturing it while routing tags are still
      // arriving would pin it to an interim value like a bare `GET`.
      const { span: webSpan, tags: webSpanTags } = makeWebSpan()
      Object.assign(webSpanTags, { 'span.type': 'web', 'http.method': 'GET' })
      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        asyncContextFrameEnabled: false,
      })
      profiler.start()

      const contextHolder = localPprof.time.setContext.getCall(0).args[0]
      currentStore = { span: webSpan }
      enterCh.publish()
      const sampleContext = contextHolder.ref
      assert.strictEqual(sampleContext.webTags, webSpanTags)

      // A sample was taken, so the profiler updates the context it was bound to.
      // The route hasn't arrived: no endpoint may be snapshotted yet.
      const profilerState = localPprof.time.getState()
      profilerState[0] = 1
      enterCh.publish()
      assert.strictEqual(sampleContext.endpoint, undefined)

      // Routing resolves, and the next sample picks the settled value up.
      webSpanTags['http.route'] = '/x'
      profilerState[0] = 2
      enterCh.publish()
      assert.strictEqual(sampleContext.endpoint, 'GET /x')

      profiler.stop()
    })

    it('should refresh a child snapshot taken before its parent became a web span (ACF path)', () => {
      // The reverse order of the test below: the child is activated first, so its
      // snapshot records "no web-server ancestor". It must be refreshed the moment
      // the parent is promoted, without waiting for the child to be reactivated —
      // a child running uninterrupted synchronous work is never reactivated, and
      // that is exactly the stretch samples are taken over.
      const { span: webSpan, tags: webSpanTags, spanId: webSpanId } = makeWebSpan()
      const { span: childSpan } = makeChildSpan(webSpanId, webSpan)

      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      currentStore = { span: childSpan }
      enterCh.publish()
      const childCtx = localPprof.time.setContext.lastCall.args[0]
      assert.strictEqual(childCtx.webTags, undefined)

      webSpanTags['span.type'] = 'web'
      tagsUpdateCh.publish(webSpan)
      assert.strictEqual(childCtx.webTags, webSpanTags)

      profiler.stop()
    })

    it('should repoint a child snapshot at a nearer web span promoted later (ACF path)', () => {
      // Nested request handling: the child first resolves to the outer request,
      // then an intermediate span becomes a web-server span of its own. From then
      // on the child's samples belong to the inner request's endpoint.
      const { span: outerSpan, tags: outerTags, spanId: outerSpanId } = makeWebSpan()
      Object.assign(outerTags, { 'span.type': 'web', 'http.method': 'GET', 'http.route': '/outer' })
      const { span: innerSpan, tags: innerTags } = makeChildSpan(outerSpanId, outerSpan)
      const innerSpanId = innerSpan.context()._spanId
      const { span: childSpan } = makeChildSpan(innerSpanId, innerSpan)

      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      currentStore = { span: childSpan }
      enterCh.publish()
      const childCtx = localPprof.time.setContext.lastCall.args[0]
      assert.strictEqual(childCtx.webTags, outerTags)

      Object.assign(innerTags, { 'span.type': 'web', 'http.method': 'GET', 'http.route': '/inner' })
      tagsUpdateCh.publish(innerSpan)
      assert.strictEqual(childCtx.webTags, innerTags)

      profiler.stop()
    })

    it('should propagate webTags to child spans after tags update resolves parent (ACF path)', () => {
      const { span: webSpan, tags: webSpanTags, spanId: webSpanId } = makeWebSpan()
      const { span: childSpan } = makeChildSpan(webSpanId, webSpan)

      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      // Activate web span, then resolve via tags update channel
      currentStore = { span: webSpan }
      enterCh.publish()
      webSpanTags['span.type'] = 'web'
      tagsUpdateCh.publish(webSpan)

      // Now activate the child span — it must inherit webTags via parent walk
      currentStore = { span: childSpan }
      enterCh.publish()
      const childCtx = localPprof.time.setContext.lastCall.args[0]
      assert.strictEqual(childCtx.webTags, webSpanTags)

      profiler.stop()
    })

    it('should not update webTags for non-web spans via tags update channel', () => {
      const { span: webSpan, spanId: webSpanId } = makeWebSpan()
      const { span: childSpan } = makeChildSpan(webSpanId, webSpan)

      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      // Activate child span (router type)
      currentStore = { span: childSpan }
      enterCh.publish()
      const childCtx = localPprof.time.setContext.lastCall.args[0]

      // Tags update on child span should not set webTags (it's not a web span)
      tagsUpdateCh.publish(childSpan)
      assert.strictEqual(childCtx.webTags, undefined)

      profiler.stop()
    })

    it('should ignore tags update for spans without cached profiling context', () => {
      const { span: webSpan, tags: webSpanTags } = makeWebSpan()
      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      // Publish tags update before the span is ever activated — no cached context
      webSpanTags['span.type'] = 'web'
      tagsUpdateCh.publish(webSpan)

      // No setContext call beyond the initial setup
      sinon.assert.notCalled(localPprof.time.setContext)

      profiler.stop()
    })

    it('should not update already-resolved webTags via tags update channel', () => {
      const { span: webSpan, tags: webSpanTags } = makeWebSpan()
      webSpanTags['span.type'] = 'web'

      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      // Activate with span.type already set → webTags resolved immediately
      currentStore = { span: webSpan }
      enterCh.publish()
      const ctx0 = localPprof.time.setContext.getCall(0).args[0]
      assert.strictEqual(ctx0.webTags, webSpanTags)

      // Tags update should be a no-op since webTags is already set
      tagsUpdateCh.publish(webSpan)
      assert.strictEqual(ctx0.webTags, webSpanTags)

      profiler.stop()
    })

    it('should skip setContext in ACF mode when current CPED context equals sampleContext', () => {
      // Every native setContext in ACF mode allocates a fresh contextHolder
      // (Object+Global), so repeated activations of the same span must short-
      // circuit when the CPED already holds the cached profilingContext.
      const { span: webSpan } = makeWebSpan()
      const profiler = makeWall(WallProfiler, {
        endpointCollectionEnabled: true,
        codeHotspotsEnabled: true,
        asyncContextFrameEnabled: true,
      })
      profiler.start()

      currentStore = { span: webSpan }
      enterCh.publish()
      sinon.assert.calledOnce(localPprof.time.setContext)
      const ctx0 = localPprof.time.setContext.firstCall.args[0]

      // Simulate the CPED now holding ctx0 (which the native side would have
      // done in response to the previous setContext call).
      localPprof.time.getContext.returns(ctx0)

      // Re-activation with the same span returns the cached ctx0 from
      // #getProfilingContext → #enter must skip the native setContext call.
      enterCh.publish()
      sinon.assert.calledOnce(localPprof.time.setContext)

      profiler.stop()
    })
  })
})
