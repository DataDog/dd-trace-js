'use strict'

const assert = require('node:assert/strict')
const { AsyncResource } = require('node:async_hooks')
const { once } = require('node:events')
const { inspect } = require('node:util')

const { context, ROOT_CONTEXT, trace } = require('@opentelemetry/api')

const { isACFActive, storage } = require('../../../datadog-core/src/storage')
const { getDataStreamsContext, setDataStreamsContext } = require('../../src/datastreams/context')
const TracerProvider = require('../../src/opentelemetry/tracer_provider')
const { acquireChannels, enterCh, getActiveSpan, releaseChannels } = require('../../src/storage-channels')

const tracer = require('../../../..').init({ plugins: false, startupLogs: false, url: 'http://127.0.0.1:1' })
const scope = tracer.scope()
const provider = new TracerProvider()
provider.register()
const otel = provider.getTracer('scope-retention')
const scenario = process.argv[2]
let pathway = { hash: 1n }

if (scenario === 'capture') {
  const missing = createSpans('missing scope')
  const empty = tracer.trace('outer', () => createSpans('empty scope'))
  const restored = createSpans('restored after outer scope')

  setDataStreamsContext(pathway)
  assert.deepStrictEqual(checkMetadata(missing), [pathway, pathway])
  assert.deepStrictEqual(checkMetadata(empty), [null, null])
  assert.deepStrictEqual(checkMetadata(restored), [isACFActive ? pathway : null, pathway])
} else if (scenario === 'live') {
  checkLiveStore()
} else if (scenario === 'transitions') {
  checkTransitions()
} else if (scenario === 'mixed') {
  checkMixedScope()
} else if (scenario === 'middleware') {
  checkMiddlewareRetention()
} else if (scenario === 'plugin-enter' || scenario === 'plugin-bind') {
  checkPluginRetention(scenario === 'plugin-bind')
} else if (scenario === 'fetch') {
  checkFetchRetention()
} else if (scenario === 'http' || scenario === 'http-metadata') {
  checkHttpClientRetention(scenario === 'http-metadata')
} else if (scenario === 'http2' || scenario === 'http2-metadata') {
  checkHttp2ClientRetention(scenario === 'http2-metadata')
} else {
  const hasMetadata = scenario === 'metadata' || scenario === 'rebind'
  if (hasMetadata) setDataStreamsContext(pathway)

  const sampled = new Map()
  let ticks = 0
  let traceId

  function run () {
    const active = scope.active()
    assert.ok(active)
    const spanContext = active.context()
    if (++ticks === 1) traceId = spanContext.toTraceId()
    if (scenario === 'root' && ticks > 1) {
      assert.notStrictEqual(spanContext.toTraceId(), traceId)
    } else {
      assert.strictEqual(spanContext.toTraceId(), traceId)
    }
    if (hasMetadata) assert.strictEqual(getDataStreamsContext(), pathway)
    if (scenario === 'rebind') {
      pathway = { hash: BigInt(ticks) }
      setDataStreamsContext(pathway)
    }
    // The Agent's pending flush timer can hold the first tick on its own.
    if (ticks === 3 || ticks === 15 || ticks === 30) sampled.set(ticks, new WeakRef(active))
    if (ticks < 50) {
      setTimeout(poll, 0)
    } else {
      setImmediate(() => {
        assert.strictEqual(scope.active(), active)
        assertCollectedSpans(sampled)
      })
    }
  }

  function poll () {
    if (scenario === 'otel') {
      otel.startActiveSpan('tick', span => {
        run()
        span.end()
      })
    } else {
      tracer.trace('tick', scenario === 'root' ? { childOf: null } : {}, run)
    }
  }

  poll()
}

/** @param {boolean} bind */
function checkPluginRetention (bind) {
  const TracingPlugin = require('../../src/plugins/tracing')
  const plugin = new TracingPlugin(tracer, {})
  const legacy = storage('legacy')
  const sampled = new Map()
  let resource
  let leafId
  tracer.trace('warmup', () => {})
  legacy.run({ request: true }, () => enter(0))
  setImmediate(() => {
    try {
      assert.strictEqual(resource.runInAsyncScope(() => scope.active().context().toSpanId()), leafId)
      assertCollectedSpans(sampled)
    } finally {
      resource.emitDestroy()
    }
  })

  function enter (depth) {
    const ctx = {}
    const span = plugin.startSpan('operation', {}, bind ? ctx : true)
    function run () {
      if (depth === 4) {
        resource = new AsyncResource('retained operation')
        leafId = span.context().toSpanId()
      } else {
        sampled.set(depth, new WeakRef(span))
        enter(depth + 1)
      }
    }
    if (bind) legacy.run(ctx.currentStore, run)
    else run()
    span.finish()
  }
}

async function checkMiddlewareRetention () {
  tracer.use('http', { client: false })
  tracer.use('express')
  tracer.use('router', { middleware: true })
  const express = require('express')
  const app = express()
  const sampled = new Map()
  let resource
  let leafId
  let sample = false
  for (let i = 0; i < 4; i++) {
    app.use((_req, _res, next) => {
      if (sample) sampled.set(i, new WeakRef(scope.active()))
      next()
    })
  }
  app.get('/', (_req, res) => {
    if (sample) {
      resource = new AsyncResource('retained request')
      leafId = scope.active().context().toSpanId()
    }
    res.end()
  })

  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = /** @type {import('node:net').AddressInfo} */ (server.address())
    const url = `http://127.0.0.1:${address.port}/`
    // The exporter starts its flush timer during the first trace.
    for (const shouldSample of [false, true, false]) {
      sample = shouldSample
      const res = await fetch(url, { headers: { connection: 'close' } })
      assert.strictEqual(res.status, 200)
      await res.text()
    }
    assert.strictEqual(sampled.size, 4)
    assert.strictEqual(resource.runInAsyncScope(() => scope.active().context().toSpanId()), leafId)
    await new Promise(resolve => setImmediate(resolve))
    assertCollectedSpans(sampled)
  } finally {
    resource?.emitDestroy()
    server.close()
  }
}

async function checkFetchRetention () {
  tracer.use('fetch')
  const http = require('node:http')
  const { channel } = require('dc-polyfill')
  const create = channel('undici:request:create')
  const sampled = new Map()
  const spanIds = new Set()
  let resource
  let leafId
  let traceId
  let requests = 0
  const server = http.createServer((_req, res) => res.end('ok'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  const url = `http://127.0.0.1:${address.port}/`

  // A dispatcher can schedule the next request while its fetch span is active.
  function onCreate () {
    const active = scope.active()
    if (!active) {
      return
    }
    if (++requests === 3 || requests === 5 || requests === 7) {
      sampled.set(requests, new WeakRef(active))
    }
    const context = active.context()
    traceId ??= context.toTraceId()
    leafId = context.toSpanId()
    spanIds.add(leafId)
    resource = new AsyncResource('next fetch')
  }

  create.subscribe(onCreate)
  try {
    for (let i = 0; i < 10; i++) {
      const previous = resource
      const response = await (previous ? previous.runInAsyncScope(fetch, globalThis, url) : fetch(url))
      await response.text()
      previous?.emitDestroy()
      assert.strictEqual(response.status, 200)
      assert.strictEqual(requests, i + 1)
      assert.strictEqual(spanIds.size, requests)
      assert.strictEqual(resource.runInAsyncScope(() => scope.active().context().toTraceId()), traceId)
    }
    assert.strictEqual(sampled.size, 3)
    assert.strictEqual(resource.runInAsyncScope(() => scope.active().context().toSpanId()), leafId)
    await new Promise(resolve => setImmediate(resolve))
    assertCollectedSpans(sampled)
  } finally {
    create.unsubscribe(onCreate)
    resource?.emitDestroy()
    server.close()
  }
}

/** @param {boolean} hasMetadata */
function checkHttpClientRetention (hasMetadata) {
  tracer.use('http', { server: false })

  const http = require('node:http')
  const server = http.createServer((_req, res) => res.end('ok'))
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const sampled = new Map()
  let ticks = 0

  server.listen(0, '127.0.0.1', () => {
    const address = /** @type {import('node:net').AddressInfo} */ (server.address())
    const url = `http://127.0.0.1:${address.port}/`

    tracer.trace('poller', seed => {
      const traceId = seed.context().toTraceId()
      const seedId = seed.context().toSpanId()
      if (hasMetadata) setDataStreamsContext(pathway)
      poll()

      function poll () {
        http.get(url, { agent }).once('response', res => {
          assert.strictEqual(res.statusCode, 200)
          res.once('end', () => {
            const active = scope.active()
            assert.ok(active)
            assert.strictEqual(active.context().toTraceId(), traceId)
            assert.notStrictEqual(active.context().toSpanId(), seedId)
            assert.strictEqual(getDataStreamsContext(), hasMetadata ? pathway : null)

            if (++ticks === 3 || ticks === 15 || ticks === 30) sampled.set(ticks, new WeakRef(active))
            setImmediate(ticks === 40 ? checkRetainedSpans : poll)
          })
          res.resume()
        })
      }
    })
  })

  function checkRetainedSpans () {
    try {
      assertCollectedSpans(sampled)
    } finally {
      agent.destroy()
      server.close()
    }
  }
}

/**
 * @param {Map<number, WeakRef<import('../../../../index').Span>>} sampled
 */
function assertCollectedSpans (sampled) {
  const collectGarbage = /** @type {() => void} */ (global.gc)
  collectGarbage()
  const retained = [...sampled].filter(([, span]) => span.deref()).map(([tick]) => tick)
  assert.deepStrictEqual(retained, [])
}

/** @param {boolean} hasMetadata */
function checkHttp2ClientRetention (hasMetadata) {
  tracer.use('http2', { server: false })

  const http2 = require('node:http2')
  const server = http2.createServer()
  server.on('stream', stream => {
    stream.respond({ ':status': 200 })
    stream.end('ok')
  })

  server.listen(0, '127.0.0.1', async () => {
    const address = /** @type {import('node:net').AddressInfo} */ (server.address())
    const session = http2.connect('http://127.0.0.1:' + address.port)
    // Pending requests on Node.js 18 inherit the session's connection context.
    await once(session, 'connect')

    const sampled = new Map()
    let ticks = 0

    tracer.trace('poller', seed => {
      const traceId = seed.context().toTraceId()
      let previousId = seed.context().toSpanId()
      if (hasMetadata) setDataStreamsContext(pathway)
      poll()

      function poll () {
        const stream = session.request({ ':path': '/' })
        stream.once('response', headers => {
          assert.strictEqual(headers[':status'], 200)
        })
        stream.once('end', () => {
          const active = scope.active()
          assert.ok(active)
          const context = active.context()
          assert.strictEqual(context.toTraceId(), traceId)
          assert.notStrictEqual(context.toSpanId(), previousId)
          assert.strictEqual(getDataStreamsContext(), hasMetadata ? pathway : null)
          previousId = context.toSpanId()

          if (++ticks === 3 || ticks === 15 || ticks === 30) sampled.set(ticks, new WeakRef(active))
          setImmediate(ticks === 40 ? checkRetainedSpans : poll)
        })
        stream.resume()
        stream.end()
      }
    })

    function checkRetainedSpans () {
      try {
        assertCollectedSpans(sampled)
      } finally {
        session.destroy()
        server.close()
      }
    }
  })
}

/**
 * @param {string} name
 * @returns {[import('../../../../index').Span, import('@opentelemetry/api').Span]}
 */
function createSpans (name) {
  const nativeSpan = tracer.startSpan(name)
  const otelSpan = otel.startSpan(name, {}, ROOT_CONTEXT)
  nativeSpan.finish()
  otelSpan.end()
  return [nativeSpan, otelSpan]
}

/** @param {[import('../../../../index').Span, import('@opentelemetry/api').Span]} spans */
function checkMetadata ([nativeSpan, otelSpan]) {
  return [
    scope.activate(nativeSpan, getDataStreamsContext),
    context.with(trace.setSpan(ROOT_CONTEXT, otelSpan), getDataStreamsContext),
  ]
}

function checkLiveStore () {
  const legacy = storage('legacy')
  const key = Symbol('request context for inspection')
  const initial = { hash: 2n }
  const updated = { hash: 3n }

  const parent = tracer.startSpan('raw parent')
  for (const store of [undefined, {}, { span: parent }]) {
    legacy.run(store, () => {
      tracer.trace('raw child', span => {
        assert.strictEqual(scope.active(), span)
        const captured = tracer.startSpan('captured from raw child')
        captured.finish()
        const childStore = legacy.getStore()
        assert.ok(childStore)

        childStore[key] = initial
        assert.deepStrictEqual(Reflect.ownKeys(childStore), ['span', key])
        assert.strictEqual(scope.activate(captured, () => legacy.getStore()?.[key]), initial)
        assert.strictEqual(legacy.getStore(), childStore)
        if (store) assert.strictEqual(Object.hasOwn(store, key), false)
        delete childStore[key]
        assert.strictEqual(scope.activate(captured, () => legacy.getStore()?.[key]), undefined)
      })
    })
  }
  parent.finish()

  legacy.run({ noop: true, [key]: initial, dataStreamsContext: pathway }, () => {
    tracer.trace('origin', span => {
      const store = legacy.getStore()
      assert.strictEqual(legacy.getHandle().noop, true)
      assert.deepStrictEqual({ ...store }, { span, noop: true, [key]: initial, dataStreamsContext: pathway })
      assert.ok('span' in store)
      assert.ok(key in store)

      const captured = legacy.run(store, () => {
        assert.strictEqual(getDataStreamsContext(), pathway)
        return tracer.startSpan('captured')
      })
      captured.finish()
      assert.doesNotMatch(inspect(captured), /request context for inspection/)

      store[key] = updated
      scope.activate(captured, () => {
        const resumed = legacy.getStore()
        assert.strictEqual(resumed.span, captured)
        assert.strictEqual(resumed[key], updated)
        delete resumed[key]
        resumed.span = span
        assert.strictEqual(scope.active(), span)
        delete resumed.span
        assert.strictEqual(Reflect.ownKeys(resumed).includes('span'), false)
        assert.strictEqual(scope.active(), null)
      })

      assert.strictEqual(store[key], updated)
      delete store[key]
      assert.strictEqual(scope.activate(captured, () => legacy.getStore()[key]), undefined)
    })
  })
}

function checkTransitions () {
  const legacy = storage('legacy')
  setDataStreamsContext(pathway)
  const parent = tracer.startSpan('parent')
  const child = tracer.startSpan('child')
  const transitions = []
  const error = new Error('scope callback')
  const onEnter = () => transitions.push(getActiveSpan() ?? null)

  acquireChannels(false)
  enterCh.subscribe(onEnter)
  try {
    scope.activate(parent, () => {
      if (isACFActive) {
        legacy.run(legacy.getHandle(), () => {})
        legacy.run(legacy.getStore(), () => {})
      }
      scope.activate(child, () => {})
      assert.throws(() => scope.activate(child, () => { throw error }), error)
    })
    assert.deepStrictEqual(transitions, [parent, child, parent, child, parent, null])
  } finally {
    enterCh.unsubscribe(onEnter)
    releaseChannels(false)
    child.finish()
    parent.finish()
  }
}

function checkMixedScope () {
  const legacy = storage('legacy')
  setDataStreamsContext(pathway)
  tracer.trace('outer', outer => {
    const prior = legacy.getHandle()
    otel.startActiveSpan('inner', inner => {
      assert.strictEqual(getDataStreamsContext(), pathway)
      inner.end()
    })
    assert.strictEqual(scope.active(), outer)
    assert.strictEqual(Object.is(legacy.getHandle(), prior), true)
  })
}
