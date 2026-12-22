'use strict'

const assert = require('node:assert/strict')
const { gunzipSync } = require('node:zlib')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const log = require('../../src/log')
const { getConfigFresh } = require('../helpers/config')
const agent = require('../plugins/agent')
const { assertExactlyOneLambdaSpan } = require('./helpers')

const originalEnv = process.env
const context = {
  functionName: 'appsec-waf-test',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:appsec-waf-test',
  awsRequestId: 'request',
  getRemainingTimeInMillis: () => 30000,
}
const start = dc.channel('dd-trace:span:start')
const sensitive = "1' OR 1=1; -- dd-sensitive-sentinel"

function event (kind = 'v1', attack = true) {
  const headers = { host: 'example.com', 'content-type': 'application/json' }
  if (attack) headers['user-agent'] = 'Arachni/v1.0'
  const common = {
    headers,
    body: Buffer.from('{"field":true}').toString('base64'),
    isBase64Encoded: true,
    queryStringParameters: attack ? { password: sensitive } : { safe: 'yes' },
    pathParameters: { id: '1' },
  }
  if (kind === 'v2' || kind === 'url') {
    return {
      ...common,
      version: '2.0',
      rawQueryString: '',
      rawPath: '/users/1',
      routeKey: 'GET /users/{id}',
      requestContext: {
        domainName: kind === 'url' ? 'abc.lambda-url.us-east-1.on.aws' : 'example.com',
        http: { method: 'GET', sourceIp: '1.2.3.4' },
      },
    }
  }
  if (kind === 'alb') {
    return {
      ...common,
      httpMethod: 'GET',
      path: '/users/1',
      headers: { ...headers, 'x-forwarded-for': '1.2.3.4, 10.0.0.1' },
      requestContext: { elb: { targetGroupArn: 'arn' } },
    }
  }
  return {
    ...common,
    httpMethod: 'GET',
    resource: '/users/{id}',
    path: '/users/1',
    requestContext: { stage: 'prod', path: '/prod/users/1', identity: { sourceIp: '1.2.3.4' } },
  }
}

/** @param {string} encoded */
function schema (encoded) {
  return JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')).toString())
}

describe('Lambda AppSec real WAF and API Security', () => {
  let tracer, facade, traces, rawSpans, waf, reporter, run, dispose, finishRequest
  const onStart = ({ span }) => { if (span._name === 'aws.lambda') rawSpans.push(span) }

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      AWS_LAMBDA_FUNCTION_NAME: context.functionName,
      DD_APPSEC_ENABLED: 'true',
      DD_API_SECURITY_ENABLED: 'true',
      DD_API_SECURITY_SAMPLE_DELAY: '0',
    }
    delete process.env._X_AMZN_TRACE_ID
    tracer = await agent.load('aws-lambda', {}, { appsec: { enabled: true }, experimental: { exporter: 'agent' } })
    delete require.cache[require.resolve('../../src/lambda/facade')]
    facade = require('../../src/lambda/facade')
    traces = []; rawSpans = []
    sinon.stub(tracer._tracer._exporter, 'export').callsFake(trace => traces.push(trace))
    waf = require('../../src/appsec/waf')
    reporter = require('../../src/appsec/reporter')
    run = sinon.spy(waf, 'run')
    dispose = sinon.spy(waf, 'disposeContext')
    finishRequest = sinon.spy(reporter, 'finishRequest')
    start.subscribe(onStart)
  })

  afterEach(async () => {
    start.unsubscribe(onStart)
    sinon.restore()
    require('../../src/appsec').disable()
    await agent.close({ ritmReset: false })
    process.env = originalEnv
  })

  for (const kind of ['v1', 'v2', 'url', 'alb']) {
    it(`detects and obfuscates an attack through ${kind}, preserving the customer result`, async () => {
      const result = { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: '{"orderId":123}' }
      const handler = sinon.stub().returns(result)
      const wrapped = facade.wrap(handler, { injectLogContext: false })
      assert.strictEqual(await wrapped(event(kind), { ...context }), result)
      sinon.assert.calledOnce(handler)
      const invocation = assertExactlyOneLambdaSpan(traces)
      assert.strictEqual(invocation.metrics['_dd.appsec.enabled'], 1)
      assert.strictEqual(invocation.meta['appsec.event'], 'true')
      const report = invocation.meta['_dd.appsec.json']
      assert.ok(report)
      assert.strictEqual(report.includes('dd-sensitive-sentinel'), false)
      const matches = JSON.parse(report).triggers.flatMap(trigger => trigger.rule_matches)
        .flatMap(match => match.parameters)
      assert.ok(matches.some(parameter => parameter.key_path.includes('password') && parameter.value === '<Redacted>'))
      assert.strictEqual(invocation.meta['http.client_ip'], '1.2.3.4')
      assert.strictEqual(invocation.meta['http.status_code'], '200')
      assert.deepStrictEqual(run.firstCall.args[0]['server.request.body'], { field: true })
      assert.strictEqual(run.firstCall.args[3], rawSpans[0])
      assert.strictEqual(run.lastCall.args[3], rawSpans[0])
      sinon.assert.calledOnceWithExactly(dispose, run.firstCall.args[1])
      sinon.assert.calledOnce(finishRequest)
      if (kind !== 'url' && kind !== 'alb') {
        assert.ok(JSON.stringify(schema(invocation.meta['_dd.appsec.s.res.body'])).includes('orderId'))
        assert.ok(invocation.meta['_dd.appsec.s.req.query'])
      }
    })
  }

  for (const kind of ['v1', 'alb', 'v2', 'url']) {
    const modes = kind === 'v1' || kind === 'alb' ? ['single', 'one', 'many'] : ['single']
    for (const mode of modes) {
      it(`detects an own __proto__ query key through ${kind} ${mode} values`, async () => {
        const input = event(kind, false)
        const multi = mode !== 'single'
        const value = mode === 'single' ? 'probe' : mode === 'one' ? ['probe'] : ['probe', 'second']
        const query = JSON.parse('{"__proto__":' + JSON.stringify(value) + '}')
        input[multi ? 'multiValueQueryStringParameters' : 'queryStringParameters'] = query
        const result = { statusCode: 200 }
        const handler = sinon.stub().returns(result)
        const wrapped = facade.wrap(handler, { injectLogContext: false })
        assert.strictEqual(await wrapped(input, { ...context }), result)
        sinon.assert.calledOnce(handler)
        const invocation = assertExactlyOneLambdaSpan(traces)
        const report = JSON.parse(invocation.meta['_dd.appsec.json'])
        const trigger = report.triggers.find(trigger => trigger.rule.id === 'dog-000-005')
        assert.ok(trigger)
        assert.ok(trigger.rule_matches.some(match => match.parameters.some(parameter =>
          parameter.address === 'server.request.query' && parameter.key_path.includes('__proto__'))))
        const inspected = run.firstCall.args[0]['server.request.query']
        assert.strictEqual(Object.hasOwn(inspected, '__proto__'), true)
        assert.strictEqual(Object.getPrototypeOf(inspected), Object.prototype)
        sinon.assert.calledOnce(dispose)
        sinon.assert.calledOnce(finishRequest)

        traces.length = 0
        assert.strictEqual(await wrapped(event(kind, false), { ...context }), result)
        assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], undefined)
        assert.strictEqual(dispose.callCount, 2)
        assert.strictEqual(finishRequest.callCount, 2)
      })
    }
  }

  for (const kind of ['v1', 'alb']) {
    it(`inspects the second multi-value cookie by name through ${kind}`, async () => {
      waf.updateConfig('ASM', 'lambda-cookie', 'lambda-cookie-regression', {
        custom_rules: [{
          id: 'lambda-lang-cookie',
          name: 'Inspect a named Lambda cookie',
          tags: { type: 'test', category: 'attack_attempt' },
          conditions: [{
            operator: 'exact_match',
            parameters: { inputs: [{ address: 'server.request.cookies', key_path: ['lang'] }], list: ['en'] },
          }],
        }],
      })
      const input = event(kind, false)
      input.multiValueHeaders = { Cookie: ['session=abc', 'lang=en'] }
      const result = { statusCode: 200 }
      const handler = sinon.stub().returns(result)
      const wrapped = facade.wrap(handler, { injectLogContext: false })
      assert.strictEqual(await wrapped(input, { ...context }), result)
      sinon.assert.calledOnce(handler)
      const invocation = assertExactlyOneLambdaSpan(traces)
      const report = JSON.parse(invocation.meta['_dd.appsec.json'])
      const trigger = report.triggers.find(trigger => trigger.rule.id === 'lambda-lang-cookie')
      assert.ok(trigger)
      assert.ok(trigger.rule_matches.some(match => match.parameters.some(parameter =>
        parameter.address === 'server.request.cookies' &&
        parameter.key_path.includes('lang') && parameter.value === 'en')))
      assert.deepStrictEqual(run.firstCall.args[0]['server.request.cookies'], { session: 'abc', lang: 'en' })
      assert.strictEqual(run.firstCall.args[0]['server.request.headers.no_cookies'].cookie, undefined)
      sinon.assert.calledOnce(dispose)
      sinon.assert.calledOnce(finishRequest)

      traces.length = 0
      assert.strictEqual(await wrapped(event(kind, false), { ...context }), result)
      assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], undefined)
      assert.strictEqual(dispose.callCount, 2)
      assert.strictEqual(finishRequest.callCount, 2)
    })
  }

  for (const kind of ['v1', 'v2', 'url', 'alb']) {
    for (const encoded of [false, true]) {
      it(`keeps ${kind} inspection after size overflow (base64=${encoded})`, async () => {
        const input = event(kind)
        const body = ' '.repeat(1024 * 1024 + 1)
        input.body = encoded ? Buffer.from(body).toString('base64') : body
        input.isBase64Encoded = encoded
        let expectedBody = input.body
        const result = { statusCode: 200 }
        const handler = sinon.spy(received => {
          tracer.trace('customer.child', () => {})
          assert.strictEqual(received.body, expectedBody)
          return result
        })
        const wrapped = facade.wrap(handler, { injectLogContext: false })
        assert.strictEqual(await wrapped(input, { ...context }), result)
        sinon.assert.calledOnce(handler)
        const first = assertExactlyOneLambdaSpan(traces)
        const firstRequest = run.firstCall.args[1]
        assert.strictEqual(first.meta['appsec.event'], 'true')
        assert.ok(first.meta['_dd.appsec.json'])
        assert.strictEqual(first.meta['_dd.appsec.json'].includes('dd-sensitive-sentinel'), false)
        assert.strictEqual(Object.hasOwn(run.firstCall.args[0], 'server.request.body'), false)
        assert.strictEqual(run.firstCall.args[0]['server.request.query'].password, sensitive)
        const child = traces.flat().find(span => span.name === 'customer.child')
        assert.ok(child)
        assert.strictEqual(child.trace_id.toString(), first.trace_id.toString())
        assert.strictEqual(child.parent_id.toString(), first.span_id.toString())
        sinon.assert.calledOnceWithExactly(dispose, firstRequest)
        sinon.assert.calledOnce(finishRequest)

        const clean = event(kind, false)
        expectedBody = clean.body
        traces.length = 0
        run.resetHistory()
        assert.strictEqual(await wrapped(clean, { ...context }), result)
        const second = assertExactlyOneLambdaSpan(traces)
        assert.strictEqual(second.meta['appsec.event'], undefined)
        assert.deepStrictEqual(run.firstCall.args[0]['server.request.body'], { field: true })
        assert.notStrictEqual(firstRequest, run.firstCall.args[1])
        assert.strictEqual(dispose.callCount, 2)
        assert.strictEqual(finishRequest.callCount, 2)
      })
    }
  }

  for (const outcome of ['throw', 'reject', 'callback']) {
    it('preserves a customer ' + outcome + ' after skipping an over-budget body', async () => {
      const error = new Error('customer failure')
      const result = { statusCode: 200 }
      let fail = true
      const wrapped = facade.wrap((input, ctx, callback) => {
        if (!fail) return callback(null, result)
        if (outcome === 'throw') throw error
        if (outcome === 'reject') return Promise.reject(error)
        callback(error)
      }, { injectLogContext: false })
      const input = event('url')
      input.body = ' '.repeat(1024 * 1024 + 1)
      input.isBase64Encoded = false
      await assert.rejects(wrapped(input, { ...context }), caught => caught === error)
      assert.strictEqual(assertExactlyOneLambdaSpan(traces).error, 1)
      sinon.assert.calledOnce(dispose)
      sinon.assert.calledOnce(finishRequest)
      assert.strictEqual(Object.hasOwn(run.firstCall.args[0], 'server.request.body'), false)

      fail = false
      traces.length = 0
      run.resetHistory()
      assert.strictEqual(await wrapped(event('url', false), { ...context }), result)
      assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], undefined)
      assert.deepStrictEqual(run.firstCall.args[0]['server.request.body'], { field: true })
      assert.strictEqual(dispose.callCount, 2)
      assert.strictEqual(finishRequest.callCount, 2)
    })
  }

  function addBodyProbeRule () {
    waf.updateConfig('ASM', 'lambda-body', 'lambda-body-regression', {
      custom_rules: [{
        id: 'lambda-body-field',
        name: 'Inspect a Lambda body field',
        tags: { type: 'test', category: 'attack_attempt' },
        conditions: [{
          operator: 'exact_match',
          parameters: { inputs: [{ address: 'server.request.body', key_path: ['field'] }], list: ['body-probe'] },
        }],
      }],
    })
  }

  it('still detects a normal JSON body independently of its content type', async () => {
    addBodyProbeRule()
    const input = event('url', false)
    input.body = '{"field":"body-probe"}'
    input.isBase64Encoded = false
    input.headers['content-type'] = 'text/plain'
    const result = { statusCode: 200 }
    const wrapped = facade.wrap(() => result, { injectLogContext: false })
    assert.strictEqual(await wrapped(input, { ...context }), result)
    const invocation = assertExactlyOneLambdaSpan(traces)
    const report = JSON.parse(invocation.meta['_dd.appsec.json'])
    assert.ok(report.triggers.some(trigger => trigger.rule.id === 'lambda-body-field'))
    sinon.assert.calledOnce(dispose)
    sinon.assert.calledOnce(finishRequest)
  })

  for (const kind of ['v1', 'v2', 'url', 'alb']) {
    for (const encoded of [false, true]) {
      // The WAF truncates each branch at its own depth limit, so nesting must not hide a shallow attack.
      for (const depth of [21, 500000]) {
        it(`detects a ${kind} body field beside ${depth} nested arrays (base64=${encoded})`, async () => {
          addBodyProbeRule()
          const input = event(kind, false)
          const body = '{"field":"body-probe","nested":' + '['.repeat(depth) + ']'.repeat(depth) + '}'
          input.body = encoded ? Buffer.from(body).toString('base64') : body
          input.isBase64Encoded = encoded
          const result = { statusCode: 200 }
          const handler = sinon.spy(received => {
            tracer.trace('customer.child', () => {})
            assert.strictEqual(received.body, input.body)
            return result
          })
          const wrapped = facade.wrap(handler, { injectLogContext: false })
          assert.strictEqual(await wrapped(input, { ...context }), result)
          sinon.assert.calledOnce(handler)
          const invocation = assertExactlyOneLambdaSpan(traces)
          assert.strictEqual(invocation.meta['appsec.event'], 'true')
          const report = JSON.parse(invocation.meta['_dd.appsec.json'])
          assert.ok(report.triggers.some(trigger => trigger.rule.id === 'lambda-body-field'))
          assert.strictEqual(invocation.metrics['_dd.appsec.truncated.container_depth'], 20)
          assert.strictEqual(run.firstCall.args[0]['server.request.body'].field, 'body-probe')
          const child = traces.flat().find(span => span.name === 'customer.child')
          assert.ok(child)
          assert.strictEqual(child.parent_id.toString(), invocation.span_id.toString())
          sinon.assert.calledOnce(dispose)
          sinon.assert.calledOnce(finishRequest)
        })
      }
    }
  }

  it('extracts an inferred HTTP response body schema', async () => {
    const result = { inferredPayload: [{ value: 1 }] }
    const wrapped = facade.wrap(() => result, { injectLogContext: false })
    assert.strictEqual(await wrapped(event('v2', false), { ...context }), result)
    const invocation = assertExactlyOneLambdaSpan(traces)
    assert.ok(JSON.stringify(schema(invocation.meta['_dd.appsec.s.res.body'])).includes('inferredPayload'))
    assert.strictEqual(run.lastCall.args[0]['server.response.status'], '200')
    assert.strictEqual(dispose.callCount, 1)
  })

  it('keeps actual WAF request state and response schemas isolated across warm calls', async () => {
    let call = 0
    const results = [
      { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"firstField":1}' },
      { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{"secondField":true}' },
    ]
    const wrapped = facade.wrap(() => results[call++], { injectLogContext: false })
    await wrapped(event('v1'), { ...context })
    const first = assertExactlyOneLambdaSpan(traces)
    traces.length = 0
    await wrapped(event('v1', false), { ...context })
    const second = assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(first.meta['appsec.event'], 'true')
    assert.strictEqual(second.meta['appsec.event'], undefined)
    assert.ok(JSON.stringify(schema(first.meta['_dd.appsec.s.res.body'])).includes('firstField'))
    const secondSchema = JSON.stringify(schema(second.meta['_dd.appsec.s.res.body']))
    assert.ok(secondSchema.includes('secondField'))
    assert.strictEqual(secondSchema.includes('firstField'), false)
    assert.notStrictEqual(rawSpans[0], rawSpans[1])
    assert.notStrictEqual(dispose.firstCall.args[0], dispose.secondCall.args[0])
    assert.strictEqual(dispose.callCount, 2)
    assert.strictEqual(finishRequest.callCount, 2)
  })

  it('still scans a 5xx response before invocation finishing', async () => {
    const result = { statusCode: 503, headers: { 'content-type': 'application/json' }, body: '{"failure":true}' }
    const wrapped = facade.wrap(() => result, { injectLogContext: false })
    assert.strictEqual(await wrapped(event(), { ...context }), result)
    const invocation = assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(invocation.error, 1)
    assert.strictEqual(run.lastCall.args[0]['server.response.status'], '503')
    assert.ok(invocation.meta['_dd.appsec.s.res.body'])
    assert.strictEqual(dispose.callCount, 1)
  })

  it('leaves per-handler-disabled and unsupported requests outside the WAF', async () => {
    const disabled = facade.wrap(() => ({ statusCode: 200 }), { appsecEnabled: false, injectLogContext: false })
    await disabled(event(), { ...context })
    const span = assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(span.metrics['_dd.appsec.enabled'], undefined)
    sinon.assert.notCalled(run)
    traces.length = 0
    const unsupported = facade.wrap(() => 42, { injectLogContext: false })
    assert.strictEqual(await unsupported({ Records: [] }, { ...context }), 42)
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).metrics['_dd.appsec.unsupported_event_type'], 1)
    sinon.assert.notCalled(run)
    sinon.assert.notCalled(dispose)
  })

  it('supports actual subscriber activation after startup without stale invocation state', async () => {
    const appsec = require('../../src/appsec')
    appsec.disable()
    const wrapped = facade.wrap(() => ({ statusCode: 200 }), { injectLogContext: false })
    await wrapped(event(), { ...context })
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).metrics['_dd.appsec.enabled'], undefined)
    traces.length = 0
    appsec.enable(getConfigFresh({ appsec: { enabled: true } }))
    await wrapped(event(), { ...context })
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], 'true')
  })

  it('starts a fresh real WAF context after unsupported input and extraction failure', async () => {
    const warn = sinon.stub(log, 'warn')
    const result = { statusCode: 200 }
    const wrapped = facade.wrap(() => result, { injectLogContext: false })
    const broken = event()
    broken.headers.bad = { toString () { throw new Error('unreadable header') } }
    for (const input of [null, { requestContext: null }, broken]) {
      traces.length = 0
      assert.strictEqual(await wrapped(input, { ...context }), result)
      assert.strictEqual(assertExactlyOneLambdaSpan(traces).metrics['_dd.appsec.enabled'], undefined)
      sinon.assert.notCalled(run)
      sinon.assert.notCalled(dispose)
      sinon.assert.notCalled(finishRequest)
    }
    sinon.assert.calledOnce(warn)
    traces.length = 0
    assert.strictEqual(await wrapped(event(), { ...context }), result)
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], 'true')
    assert.strictEqual(dispose.callCount, 1)
    assert.strictEqual(finishRequest.callCount, 1)
    traces.length = 0
    assert.strictEqual(await wrapped(event('v1', false), { ...context }), result)
    assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], undefined)
    assert.strictEqual(dispose.callCount, 2)
    sinon.assert.calledOnce(warn)
  })

  for (const failure of ['getter', 'conversion']) {
    it(`disposes and reports the real WAF request after status ${failure} fails`, async () => {
      const broken = failure === 'getter'
        ? { get statusCode () { throw new Error('unreadable status') } }
        : { statusCode: { toString () { throw new Error('unreadable status') } } }
      let result = broken
      const wrapped = facade.wrap(() => result, { injectLogContext: false, createInferredSpan: true })

      assert.strictEqual(await wrapped(event(), { ...context }), broken)
      const first = assertExactlyOneLambdaSpan(traces)
      const request = run.firstCall.args[1]
      sinon.assert.calledOnceWithExactly(dispose, request)
      sinon.assert.calledOnceWithExactly(finishRequest, request, null, {}, undefined, rawSpans[0])
      assert.strictEqual(first.meta['appsec.event'], 'true')
      assert.strictEqual(typeof first.metrics['_dd.appsec.waf.duration'], 'number')
      assert.strictEqual(first.meta['http.status_code'], undefined)

      result = { statusCode: 200 }
      traces.length = 0
      assert.strictEqual(await wrapped(event('v1', false), { ...context }), result)
      const second = assertExactlyOneLambdaSpan(traces)
      assert.strictEqual(second.meta['appsec.event'], undefined)
      assert.strictEqual(typeof second.metrics['_dd.appsec.waf.duration'], 'number')
      assert.strictEqual(dispose.callCount, 2)
      assert.strictEqual(finishRequest.callCount, 2)
      assert.notStrictEqual(dispose.firstCall.args[0], dispose.secondCall.args[0])
      assert.strictEqual(finishRequest.secondCall.args[4], rawSpans[1])

      traces.length = 0
      assert.strictEqual(await wrapped(event(), { ...context }), result)
      assert.strictEqual(assertExactlyOneLambdaSpan(traces).meta['appsec.event'], 'true')
      assert.strictEqual(dispose.callCount, 3)
      assert.strictEqual(finishRequest.callCount, 3)
    })
  }

  it('preserves customer outcomes when the actual AppSec subscriber catches a WAF failure', async () => {
    run.restore()
    sinon.stub(waf, 'run').throws(new Error('WAF failure'))
    const customerError = new Error('customer failure')
    const wrapped = facade.wrap(() => { throw customerError }, { injectLogContext: false })
    await assert.rejects(wrapped(event(), { ...context }), error => error === customerError)
    assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(dispose.callCount, 1)
    assert.strictEqual(finishRequest.callCount, 1)
  })
})
