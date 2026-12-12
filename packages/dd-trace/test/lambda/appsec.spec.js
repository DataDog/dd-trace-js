'use strict'

const assert = require('node:assert/strict')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const { HANDLER_STREAMING, STREAM_RESPONSE } = require('../../../datadog-instrumentations/src/helpers/lambda-handler')
const shimmer = require('../../../datadog-shimmer')
const log = require('../../src/log')
const agent = require('../plugins/agent')
const { assertExactlyOneLambdaSpan } = require('./helpers')

const start = dc.channel('datadog:lambda:start-invocation')
const end = dc.channel('datadog:lambda:end-invocation')
const context = {
  functionName: 'appsec-test',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:appsec-test',
  awsRequestId: 'request',
  getRemainingTimeInMillis: () => 30000,
}
const originalEnv = process.env

function httpEvent () {
  return {
    version: '2.0',
    rawPath: '/orders/1',
    rawQueryString: 'id=1',
    headers: { host: 'example.com' },
    routeKey: 'POST /orders/{id}',
    queryStringParameters: { id: '1' },
    requestContext: { domainName: 'example.com', http: { method: 'POST', sourceIp: '1.2.3.4' } },
  }
}

describe('Lambda AppSec lifecycle', () => {
  let tracer, facade, traces, requests, responses, order
  const observe = (target, name) => data => {
    target.push({
      data,
      active: tracer.scope().active(),
      status: data.span.context().getTag('http.status_code'),
      finished: data.span._duration !== undefined,
    })
    order.push(name)
  }
  let onStart, onEnd

  beforeEach(async () => {
    process.env = { ...originalEnv, AWS_LAMBDA_FUNCTION_NAME: context.functionName, DD_APPSEC_ENABLED: 'false' }
    delete process.env._X_AMZN_TRACE_ID
    tracer = await agent.load('aws-lambda', {}, { appsec: false, experimental: { exporter: 'agent' } })
    delete require.cache[require.resolve('../../src/lambda/facade')]
    facade = require('../../src/lambda/facade')
    traces = []; requests = []; responses = []; order = []
    sinon.stub(tracer._tracer._exporter, 'export').callsFake(trace => traces.push(trace))
    onStart = observe(requests, 'appsec:start')
    onEnd = observe(responses, 'appsec:end')
    start.subscribe(onStart)
    end.subscribe(onEnd)
  })

  afterEach(async () => {
    start.unsubscribe(onStart)
    end.unsubscribe(onEnd)
    sinon.restore()
    await agent.close({ ritmReset: false })
    process.env = originalEnv
  })

  for (const outcome of ['sync', 'promise', 'callback', 'throw', 'reject']) {
    it(`publishes once with the active invocation span for ${outcome}`, async () => {
      const result = { statusCode: 201, headers: { 'Content-Type': 'application/json' }, body: '{"ok":true}' }
      const error = new Error('customer failure')
      const handler = outcome === 'callback'
        ? (event, ctx, callback) => { order.push('handler'); callback(null, result) }
        : () => {
            order.push('handler')
            if (outcome === 'throw') throw error
            if (outcome === 'reject') return Promise.reject(error)
            return outcome === 'promise' ? Promise.resolve(result) : result
          }
      const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false })
      if (outcome === 'throw' || outcome === 'reject') {
        await assert.rejects(wrapped(httpEvent(), { ...context }), value => value === error)
      } else {
        assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
      }
      assertExactlyOneLambdaSpan(traces)
      assert.deepStrictEqual(order, ['appsec:start', 'handler', 'appsec:end'])
      assert.strictEqual(requests.length, 1)
      assert.strictEqual(responses.length, 1)
      assert.strictEqual(requests[0].active, requests[0].data.span)
      assert.strictEqual(responses[0].active, requests[0].data.span)
      assert.strictEqual(responses[0].data.span, requests[0].data.span)
      assert.strictEqual(requests[0].finished, false)
      assert.strictEqual(responses[0].finished, false)
      assert.strictEqual(responses[0].status, responses[0].data.statusCode)
    })
  }

  it('publishes request data during invocation start while customer code remains deferred', async () => {
    const handler = sinon.spy(() => { order.push('handler'); return 42 })
    const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false })
    const invocation = wrapped(httpEvent(), { ...context })

    assert.deepStrictEqual(order, ['appsec:start'])
    sinon.assert.notCalled(handler)
    assert.strictEqual(requests[0].active, requests[0].data.span)
    assert.strictEqual(tracer.scope().active(), null)

    assert.strictEqual(await invocation, 42)
    assert.deepStrictEqual(order, ['appsec:start', 'handler', 'appsec:end'])
    sinon.assert.calledOnce(handler)
    assertExactlyOneLambdaSpan(traces)
  })

  it('runs AppSec after an awaited extractor with current upstream and customer child IDs', async () => {
    const parents = [{ traceId: '1234', parentId: '5678' }, { traceId: '4321', parentId: '8765' }]
    let call = 0
    const wrapped = facade.wrap(() => tracer.trace('customer', () => ({ statusCode: 200 })), {
      appsecEnabled: true,
      createInferredSpan: true,
      injectLogContext: false,
      traceExtractor: async () => ({ ...parents[call++], sampleMode: 2, source: 'event' }),
    })
    for (const parent of parents) {
      traces.length = 0
      await wrapped(httpEvent(), { ...context })
      const invocation = assertExactlyOneLambdaSpan(traces)
      const spans = traces.flat()
      const inferred = spans.find(span => span.name === 'aws.httpapi')
      const child = spans.find(span => span.name === 'customer')
      assert.strictEqual(invocation.trace_id.toString(10), parent.traceId)
      assert.strictEqual(invocation.parent_id.toString(10), inferred.span_id.toString(10))
      assert.strictEqual(inferred.parent_id.toString(10), parent.parentId)
      assert.strictEqual(child.parent_id.toString(10), invocation.span_id.toString(10))
    }
    assert.strictEqual(requests.length, 2)
    assert.strictEqual(responses.length, 2)
    assert.notStrictEqual(requests[0].data.span, requests[1].data.span)
  })

  it('publishes response data after tags and before the inferred 5xx early return', async () => {
    const result = { statusCode: 503, headers: { 'X-Response': 'error' }, body: 'failure' }
    const wrapped = facade.wrap(() => result, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
    const invocation = assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(invocation.error, 1)
    assert.strictEqual(responses[0].status, '503')
    assert.strictEqual(responses[0].data.statusCode, '503')
    assert.strictEqual(responses[0].data.responseBody, 'failure')
    assert.deepStrictEqual(responses[0].data.responseHeaders, { 'x-response': 'error' })
    assert.strictEqual(responses[0].finished, false)
  })

  for (const [env, override, expected] of [
    ['false', true, true], ['true', false, false], ['true', null, false], ['true', 0, false],
    ['true', undefined, true], ['1', undefined, true], ['TrUe', undefined, true],
    ['false', undefined, false], ['0', undefined, false], ['', undefined, false],
    ['false', 'false', true],
  ]) {
    it(`preserves source AppSec flag fallback: env=${env}, override=${override}`, async () => {
      process.env.DD_APPSEC_ENABLED = env
      tracer.use('aws-lambda', {})
      const wrapped = facade.wrap(() => ({ statusCode: 200 }), {
        appsecEnabled: override, injectLogContext: false,
      })
      await wrapped(httpEvent(), { ...context })
      assert.strictEqual(requests.length, expected ? 1 : 0)
      assert.strictEqual(responses.length, expected ? 1 : 0)
      assertExactlyOneLambdaSpan(traces)
    })
  }

  it('keeps AppSec disabled without extracting or tagging unsupported events', async () => {
    const wrapped = facade.wrap(() => 42, { appsecEnabled: false, injectLogContext: false })
    assert.strictEqual(await wrapped({}, { ...context }), 42)
    assert.strictEqual(requests.length, 0)
    assert.strictEqual(responses.length, 0)
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).metrics['_dd.appsec.unsupported_event_type'], undefined)
  })

  it('tags unsupported requests and publishes the source ending packet', async () => {
    const wrapped = facade.wrap(() => 42, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped({ Records: [] }, { ...context }), 42)
    assert.strictEqual(requests.length, 0)
    assert.strictEqual(responses.length, 1)
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).metrics['_dd.appsec.unsupported_event_type'], 1)
  })

  it('skips source extraction when the request channel has no subscribers', async () => {
    start.unsubscribe(onStart)
    const handler = sinon.stub().returns(42)
    const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped(undefined, { ...context }), 42)
    sinon.assert.calledOnce(handler)
    assert.strictEqual(requests.length, 0)
    assert.strictEqual(responses.length, 1)
  })

  for (const value of [null, { requestContext: null }, false, 0, 'payload', []]) {
    for (const throws of [false, true]) {
      it(`preserves the handler for ${JSON.stringify(value)}, throws=${throws}`, async () => {
        const warn = sinon.stub(log, 'warn')
        const error = new Error('customer failure')
        const handler = sinon.spy(() => { if (throws) throw error; return 42 })
        const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false })
        if (throws) await assert.rejects(wrapped(value, { ...context }), failure => failure === error)
        else assert.strictEqual(await wrapped(value, { ...context }), 42)
        sinon.assert.calledOnce(handler)
        sinon.assert.notCalled(warn)
        assert.strictEqual(requests.length, 0)
        assert.strictEqual(responses.length, 1)
        assert.strictEqual(assertExactlyOneLambdaSpan(traces).metrics['_dd.appsec.unsupported_event_type'], 1)
      })
    }
  }

  for (const outcome of ['sync', 'promise', 'callback', 'throw', 'reject', 'callback-error']) {
    it(`contains request extraction failure and preserves ${outcome} completion and warm recovery`, async () => {
      const warn = sinon.stub(log, 'warn')
      const extractionError = new Error('bad header value')
      const customerError = new Error('customer failure')
      const event = httpEvent()
      event.headers = { bad: { toString () { throw extractionError } } }
      const result = { statusCode: 200 }
      let first = true
      const fails = outcome === 'throw' || outcome === 'reject' || outcome === 'callback-error'
      const handler = sinon.spy(outcome.startsWith('callback')
        ? (event, ctx, callback) => callback(first && fails ? customerError : null, result)
        : () => {
            if (first && outcome === 'throw') throw customerError
            if (first && outcome === 'reject') return Promise.reject(customerError)
            return outcome === 'promise' ? Promise.resolve(result) : result
          })
      const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false, captureLambdaPayload: true })
      if (fails) await assert.rejects(wrapped(event, { ...context }), error => error === customerError)
      else assert.strictEqual(await wrapped(event, { ...context }), result)
      sinon.assert.calledOnce(handler)
      sinon.assert.calledOnceWithExactly(warn,
        '[ASM] Unable to extract Lambda request data; skipping AppSec inspection', extractionError)
      const invocation = assertExactlyOneLambdaSpan(traces)
      assert.strictEqual(invocation.error, fails ? 1 : 0)
      assert.strictEqual(invocation.meta['function.request.version'], '2')
      assert.strictEqual(requests.length, 0)
      assert.strictEqual(responses.length, 1)
      first = false
      traces.length = 0
      assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
      assert.strictEqual(handler.callCount, 2)
      assert.strictEqual(requests.length, 1)
      assert.strictEqual(responses.length, 2)
      sinon.assert.calledOnce(warn)
      assertExactlyOneLambdaSpan(traces)
    })
  }

  for (const failure of ['getter', 'conversion']) {
    for (const outcome of ['sync', 'promise', 'callback']) {
      for (const createInferredSpan of [false, true]) {
        it(`ends AppSec after status ${failure} fails for ${outcome}, inferred=${createInferredSpan}`, async () => {
          const error = failure === 'getter' ? new Error('unreadable status') : 'unreadable status'
          const broken = failure === 'getter'
            ? { get statusCode () { throw error } }
            : { statusCode: { toString () { throw error } } }
          const healthy = { statusCode: 201 }
          let result = broken
          const handler = outcome === 'callback'
            ? (event, ctx, callback) => { order.push('handler'); callback(null, result) }
            : () => { order.push('handler'); return outcome === 'promise' ? Promise.resolve(result) : result }
          const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false, createInferredSpan })

          assert.strictEqual(await wrapped(httpEvent(), { ...context }), broken)
          assertExactlyOneLambdaSpan(traces)
          assert.deepStrictEqual(order, ['appsec:start', 'handler', 'appsec:end'])
          assert.strictEqual(requests.length, 1)
          assert.strictEqual(responses.length, 1)
          assert.deepStrictEqual(responses[0].data, {
            span: requests[0].data.span,
            statusCode: undefined,
            responseHeaders: undefined,
            responseBody: undefined,
            isBase64Encoded: false,
          })
          assert.strictEqual(responses[0].active, requests[0].data.span)
          assert.strictEqual(responses[0].finished, false)

          result = healthy
          traces.length = 0
          assert.strictEqual(await wrapped(httpEvent(), { ...context }), healthy)
          assertExactlyOneLambdaSpan(traces)
          assert.strictEqual(requests.length, 2)
          assert.strictEqual(responses.length, 2)
          assert.strictEqual(responses[1].data.statusCode, '201')
          assert.notStrictEqual(requests[0].data.span, requests[1].data.span)
          assert.strictEqual(responses[1].active, requests[1].data.span)
        })
      }
    }
  }

  it('retains the extracted AppSec status when invocation status tagging fails', async () => {
    const failTag = ({ span }) => {
      sinon.stub(span, 'setTag').callThrough().withArgs('http.status_code').throws(new Error('tag failed'))
    }
    start.subscribe(failTag)
    const result = { statusCode: 202 }
    try {
      const wrapped = facade.wrap(() => result, { appsecEnabled: true, injectLogContext: false })
      assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
    } finally {
      start.unsubscribe(failTag)
    }
    assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(requests.length, 1)
    assert.strictEqual(responses.length, 1)
    assert.strictEqual(responses[0].data.statusCode, '202')
    assert.strictEqual(responses[0].active, requests[0].data.span)
    assert.strictEqual(responses[0].finished, false)
  })

  it('degrades a source-supported throwing response body getter to status alone', async () => {
    const result = { statusCode: 200, get body () { throw new Error('unreadable body') } }
    const wrapped = facade.wrap(() => result, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
    assert.strictEqual(responses[0].data.statusCode, '200')
    assert.strictEqual(responses[0].data.responseHeaders, undefined)
    assert.strictEqual(responses[0].data.responseBody, undefined)
    assert.strictEqual(responses[0].data.isBase64Encoded, false)
  })

  it('reads the current event identity after a handler mutates it', async () => {
    const result = { value: 1 }
    const wrapped = facade.wrap(event => {
      delete event.version
      delete event.requestContext
      return result
    }, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
    assert.strictEqual(requests.length, 1)
    assert.strictEqual(responses[0].data.responseBody, undefined)
  })

  it('excludes streaming return-value data', async () => {
    const result = { statusCode: 200, body: 'not the streamed body' }
    const handler = (event, stream, ctx) => { assert.ok(stream); assert.ok(ctx); return result }
    Object.defineProperty(handler, HANDLER_STREAMING, { value: STREAM_RESPONSE })
    const wrapped = facade.wrap(handler, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped(httpEvent(), {}, { ...context }), result)
    assert.strictEqual(responses.length, 1)
    assert.strictEqual(responses[0].data.responseBody, undefined)
    assert.strictEqual(responses[0].data.responseHeaders, undefined)
  })

  it('keeps channel cardinality through repeated wrapping and disable/re-enable', async () => {
    const handler = () => ({ statusCode: 200 })
    process.env.DD_APPSEC_ENABLED = 'true'
    tracer.use('aws-lambda', {})
    const wrapped = facade.wrap(handler, { injectLogContext: false })
    assert.strictEqual(facade.wrap(wrapped), wrapped)
    await wrapped(httpEvent(), { ...context })
    tracer.use('aws-lambda', { enabled: false })
    await wrapped(httpEvent(), { ...context })
    tracer.use('aws-lambda', {})
    await wrapped(httpEvent(), { ...context })
    assert.strictEqual(requests.length, 2)
    assert.strictEqual(responses.length, 2)
    assert.strictEqual(traces.flat().filter(span => span.name === 'aws.lambda').length, 2)
  })

  for (const first of ['external', 'native']) {
    it(`preserves one AppSec pair with an actual shimmer wrapper installed ${first} first`, async () => {
      const called = sinon.spy()
      const config = { appsecEnabled: true, injectLogContext: false }
      const base = () => { called(); return { statusCode: 200 } }
      const target = { handler: first === 'native' ? facade.wrap(base, config) : base }
      const native = target.handler
      shimmer.wrap(target, 'handler', original => function (...args) { return Reflect.apply(original, this, args) })
      const wrapped = first === 'external' ? facade.wrap(target.handler, config) : target.handler
      if (first === 'external') assert.strictEqual(facade.wrap(target.handler, config), wrapped)
      else assert.strictEqual(facade.wrap(base, config), native)
      await wrapped(httpEvent(), { ...context })
      await wrapped(httpEvent(), { ...context })
      assert.strictEqual(called.callCount, 2)
      assert.strictEqual(requests.length, 2)
      assert.strictEqual(responses.length, 2)
      assert.strictEqual(traces.flat().filter(span => span.name === 'aws.lambda').length, 2)
    })
  }

  it('ignores a late losing completion without another AppSec end', async () => {
    let complete
    const result = { statusCode: 201 }
    const wrapped = facade.wrap((event, ctx, callback) => {
      callback(null, result)
      return new Promise(resolve => { complete = resolve })
    }, { appsecEnabled: true, injectLogContext: false })
    assert.strictEqual(await wrapped(httpEvent(), { ...context }), result)
    complete({ statusCode: 500 })
    await Promise.resolve()
    assert.strictEqual(requests.length, 1)
    assert.strictEqual(responses.length, 1)
    assert.strictEqual(responses[0].data.statusCode, '201')
    assertExactlyOneLambdaSpan(traces)
  })
})

describe('Lambda AppSec warning context', () => {
  let tracer, facade, traces, spans, finished, warnings, lookups, writer
  const onStart = ({ span }) => {
    assert.strictEqual(finished.has(span.context()._parentId?.toString(10)), false)
    spans.push(span)
  }
  const onFinish = span => finished.add(span.context().toSpanId())

  beforeEach(async () => {
    process.env = { ...originalEnv, AWS_LAMBDA_FUNCTION_NAME: context.functionName, DD_APPSEC_ENABLED: 'false' }
    delete process.env._X_AMZN_TRACE_ID
    tracer = await agent.load(['aws-lambda', 'dns'], [{}, {}], {
      appsec: false, experimental: { exporter: 'agent' },
    })
    delete require.cache[require.resolve('../../src/lambda/facade')]
    facade = require('../../src/lambda/facade')
    traces = []; spans = []; finished = new Set(); warnings = []; lookups = []
    sinon.stub(tracer._tracer._exporter, 'export').callsFake(trace => traces.push(trace))
    writer = require('../../src/log/writer')
    const dns = require('node:dns')
    writer.configure(true, 'warn', {
      debug () {},
      error () {},
      warn (message) {
        warnings.push(message)
        lookups.push(new Promise(resolve => dns.lookup('localhost', { family: 4 }, error => resolve(error))))
      },
    })
    dc.channel('dd-trace:span:start').subscribe(onStart)
    dc.channel('dd-trace:span:finish').subscribe(onFinish)
    start.subscribe(observe)
  })

  afterEach(async () => {
    start.unsubscribe(observe)
    dc.channel('dd-trace:span:start').unsubscribe(onStart)
    dc.channel('dd-trace:span:finish').unsubscribe(onFinish)
    writer.configure(false)
    sinon.restore()
    await agent.close({ ritmReset: false })
    process.env = originalEnv
  })

  function observe () {}

  it('suppresses logger DNS while preserving current customer parent IDs over warm failures', async () => {
    const { lookup } = require('node:dns')
    const { promisify } = require('node:util')
    const customerLookup = promisify(lookup)
    const parents = [{ traceId: '1234', parentId: '5678' }, { traceId: '4321', parentId: '8765' }]
    let call = 0
    const wrapped = facade.wrap(() => tracer.trace('customer', async () => {
      await customerLookup('localhost', { family: 4 })
      return { statusCode: 200 }
    }), {
      appsecEnabled: true,
      createInferredSpan: true,
      injectLogContext: false,
      traceExtractor: async () => ({ ...parents[call++], sampleMode: 2, source: 'event' }),
    })
    for (const parent of parents) {
      traces.length = 0
      const event = httpEvent()
      event.headers.bad = { toString () { throw new Error('unreadable header') } }
      await wrapped(event, { ...context })
      for (const error of await Promise.all(lookups.splice(0))) assert.ifError(error)
      const invocation = assertExactlyOneLambdaSpan(traces)
      const current = traces.flat().filter(span => span.trace_id.toString(10) === parent.traceId)
      const inferred = current.find(span => span.name === 'aws.httpapi')
      const child = current.find(span => span.name === 'customer')
      const dns = current.filter(span => span.name === 'dns.lookup')
      assert.strictEqual(invocation.trace_id.toString(10), parent.traceId)
      assert.strictEqual(invocation.parent_id.toString(10), inferred.span_id.toString(10))
      assert.strictEqual(inferred.parent_id.toString(10), parent.parentId)
      assert.strictEqual(child.parent_id.toString(10), invocation.span_id.toString(10))
      assert.strictEqual(dns.length, 1)
      assert.strictEqual(dns[0].parent_id.toString(10), child.span_id.toString(10))
    }
    // The tracer logger publishes the formatted message and Error cause separately.
    assert.strictEqual(warnings.length, 4)
    for (const offset of [0, 2]) {
      assert.strictEqual(warnings[offset], '[ASM] Unable to extract Lambda request data; skipping AppSec inspection')
      assert.ok(warnings[offset + 1] instanceof Error)
      assert.strictEqual(warnings[offset + 1].message, 'unreadable header')
    }
    assert.strictEqual(spans.filter(span => span._name === 'dns.lookup').length, 2)
    for (const span of spans) assert.notStrictEqual(span._duration, undefined)
  })
})
