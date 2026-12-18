'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
const { getAgent } = require('../../src/ci-visibility/exporters/agents')
require('../setup/core')

describe('sendData', () => {
  const application = {
    language_name: 'nodejs',
    tracer_version: 'version',
  }
  const host = { hostname: 'test-host' }
  const tracing = { DD_TRACE_EXPERIMENTAL_EXPORTER: '' }

  let sendDataModule
  let request

  beforeEach(() => {
    request = sinon.stub()
    sendDataModule = proxyquire('../../src/telemetry/send-data', {
      '../exporters/common/request': request,
    })
  })

  it('sends telemetry to the agent using hostname and port', () => {
    sendDataModule.sendData({
      agent: {
        DD_AGENT_HOST: '',
        DD_TRACE_AGENT_PORT: '12345',
      },
      resource: { DD_TAGS: { 'runtime-id': '123' } },
      tracing,
    }, application, host, 'req-type')

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]

    assertObjectContains(options, {
      method: 'POST',
      path: '/telemetry/proxy/api/v2/apmtelemetry',
      headers: {
        'content-type': 'application/json',
        'dd-telemetry-api-version': 'v2',
        'dd-telemetry-request-type': 'req-type',
        'DD-Client-Library-Language': application.language_name,
        'DD-Client-Library-Version': application.tracer_version,
        'dd-session-id': '123',
      },
      url: undefined,
      hostname: '',
      port: '12345',
    })
    assert.strictEqual(options.agent, undefined)
    assert.strictEqual(options.bypassInterceptors, undefined)
  })

  it('sends telemetry to the configured socket url', () => {
    sendDataModule.sendData({
      agent: { DD_TRACE_AGENT_URL: 'unix:/foo/bar/baz' },
      resource: { DD_TAGS: { 'runtime-id': '123' } },
      tracing,
    }, application, host, 'req-type')

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]

    assertObjectContains(options, {
      method: 'POST',
      path: '/telemetry/proxy/api/v2/apmtelemetry',
      headers: {
        'content-type': 'application/json',
        'dd-telemetry-api-version': 'v2',
        'dd-telemetry-request-type': 'req-type',
        'DD-Client-Library-Language': application.language_name,
        'DD-Client-Library-Version': application.tracer_version,
        'dd-session-id': '123',
      },
      url: 'unix:/foo/bar/baz',
      hostname: undefined,
      port: undefined,
    })
  })

  it('does not send the API key to the Agent', () => {
    sendDataModule.sendData({
      DD_API_KEY: 'secret-key',
      agent: { DD_TRACE_AGENT_URL: new URL('https://agent.example:8126') },
      resource: { DD_TAGS: { 'runtime-id': '123' } },
      tracing,
    }, application, host, 'req-type')

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]

    assert.strictEqual(options.headers['dd-api-key'], undefined)
  })

  it('adds the debug header when telemetry debug mode is enabled', () => {
    sendDataModule.sendData({
      agent: { DD_TRACE_AGENT_URL: '/test' },
      resource: { DD_TAGS: { 'runtime-id': '123' } },
      telemetry: { DD_TELEMETRY_DEBUG: true },
      tracing,
    }, application, host, 'req-type')

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]

    assert.strictEqual(options.headers['dd-telemetry-debug-enabled'], 'true')
  })

  it('includes both child and root session ids when provided', () => {
    sendDataModule.sendData({
      agent: { DD_TRACE_AGENT_URL: '/test' },
      resource: { DD_TAGS: { 'runtime-id': 'child-runtime-id' } },
      DD_ROOT_JS_SESSION_ID: 'root-runtime-id',
      tracing,
    }, application, host, 'req-type')

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]

    assert.strictEqual(options.headers['dd-session-id'], 'child-runtime-id')
    assert.strictEqual(options.headers['dd-root-session-id'], 'root-runtime-id')
  })

  it('removes internal-only fields from object payloads before sending them', () => {
    const payload = {
      message: 'test',
      logger: {},
      tags: {},
      serviceMapping: {},
    }
    sendDataModule.sendData(
      { agent: {}, resource: { DD_TAGS: { 'runtime-id': '123' } }, tracing },
      application,
      host,
      'req-type',
      payload
    )

    sinon.assert.calledOnce(request)
    const data = JSON.parse(request.getCall(0).args[0])

    const { logger, tags, serviceMapping, ...trimmedPayload } = payload
    assert.deepStrictEqual(data.payload, trimmedPayload)
  })

  it('sends the configured span naming schema in the telemetry envelope', () => {
    const config = {
      agent: {},
      resource: { DD_TAGS: { 'runtime-id': '123' } },
      tracing: { ...tracing, DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v1' },
    }

    sendDataModule.sendData(config, application, host, 'req-type')

    sinon.assert.calledOnce(request)
    assert.strictEqual(JSON.parse(request.firstCall.args[0]).naming_schema_version, 'v1')
  })

  it('preserves batch payload items when sending message batches', () => {
    const retryObjData = { payload: { foo: 'bar' }, request_type: 'req-type-1' }
    const payload = [{
      request_type: 'req-type-2',
      payload: {
        integrations: [
          { name: 'foo2', enabled: true, auto_enabled: true },
          { name: 'bar2', enabled: false, auto_enabled: true },
        ],
      },

    }, retryObjData]

    sendDataModule.sendData({ agent: {}, resource: { DD_TAGS: { 'runtime-id': '123' } }, tracing },
      application, host, 'message-batch', payload)

    sinon.assert.calledOnce(request)

    const data = JSON.parse(request.getCall(0).args[0])
    const expectedPayload = [{
      request_type: 'req-type-2',
      payload: {
        integrations: [
          { name: 'foo2', enabled: true, auto_enabled: true },
          { name: 'bar2', enabled: false, auto_enabled: true },
        ],
      },
    }, {
      request_type: 'req-type-1',
      payload: { foo: 'bar' },
    }]
    assert.strictEqual(data.request_type, 'message-batch')
    assert.deepStrictEqual(data.payload, expectedPayload)
  })

  it('uses the CI Visibility agentless intake when agentless mode is enabled', () => {
    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        isCiVisibility: true,
        testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: true },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        tracing,
        agent: { DD_SITE: 'datadoghq.eu' },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]
    assertObjectContains(options, {
      method: 'POST',
      path: '/api/v2/apmtelemetry',
    })
    const { url } = options
    assert.deepStrictEqual(url, new URL('https://instrumentation-telemetry-intake.datadoghq.eu'))
    assert.strictEqual(options.agent, getAgent(url))
    assert.strictEqual(options.headers['dd-api-key'], 'secret-key')
  })

  it('uses DD_CIVISIBILITY_AGENTLESS_URL for telemetry when the agentless intake is overridden', () => {
    sendDataModule.sendData(
      {
        isCiVisibility: true,
        testOptimization: {
          DD_CIVISIBILITY_AGENTLESS_ENABLED: true,
          DD_CIVISIBILITY_AGENTLESS_URL: new URL('https://my-intake.example/'),
        },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        tracing,
        agent: { DD_SITE: 'datadoghq.eu' },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]
    const { url } = options
    assert.deepStrictEqual(url, new URL('https://my-intake.example/'))
    assert.strictEqual(options.agent, getAgent(url))
  })

  it('uses the dedicated Test Optimization agent in agent-proxy mode', () => {
    const url = new URL('http://127.0.0.1:8126')
    sendDataModule.sendData(
      {
        isCiVisibility: true,
        testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: false },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        tracing,
        agent: { DD_TRACE_AGENT_URL: url },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.calledOnce(request)
    const options = request.firstCall.args[1]
    assert.strictEqual(options.path, '/telemetry/proxy/api/v2/apmtelemetry')
    assert.strictEqual(options.agent, getAgent(url))
    assert.strictEqual(options.bypassInterceptors, true)
    assert.strictEqual(options.deferTimeoutAbort, true)
  })

  it('selects the HTTPS Test Optimization agent when falling back to the agentless backend', () => {
    request.onFirstCall().yields(new Error('agent unreachable'))
    request.onSecondCall().yields(null)

    const url = new URL('http://127.0.0.1:8126')
    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        isCiVisibility: true,
        agent: {
          DD_SITE: 'datadoghq.eu',
          DD_TRACE_AGENT_URL: url,
        },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: false },
        tracing,
      },
      application,
      host,
      'req-type'
    )

    assert.strictEqual(request.callCount, 2)
    assert.strictEqual(request.firstCall.args[1].agent, getAgent(url))
    const fallbackUrl = new URL('https://instrumentation-telemetry-intake.datadoghq.eu')
    assert.strictEqual(request.secondCall.args[1].agent, getAgent(fallbackUrl))
    assert.strictEqual(request.firstCall.args[1].bypassInterceptors, true)
    assert.strictEqual(request.secondCall.args[1].bypassInterceptors, true)
    assert.strictEqual(request.firstCall.args[1].deferTimeoutAbort, true)
    assert.strictEqual(request.secondCall.args[1].deferTimeoutAbort, true)
  })

  it('uses the direct telemetry intake for APM agentless mode without contacting the Agent', () => {
    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'agentless' },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        agent: { DD_SITE: 'datadoghq.eu' },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]
    assert.strictEqual(options.path, '/api/v2/apmtelemetry')
    assert.deepStrictEqual(options.url, new URL('https://instrumentation-telemetry-intake.datadoghq.eu'))
    assert.strictEqual(options.headers['dd-api-key'], 'secret-key')
  })

  it('uses the staging telemetry intake for APM agentless mode', () => {
    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'agentless' },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        agent: { DD_SITE: 'datad0g.com' },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.calledOnce(request)
    const options = request.getCall(0).args[1]
    assert.deepStrictEqual(options.url, new URL('https://all-http-intake.logs.datad0g.com'))
  })

  it('rejects an APM agentless site that could redirect the API key', () => {
    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'agentless' },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        agent: { DD_SITE: 'datadoghq.com@evil.example' },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.notCalled(request)
  })

  it('does not fall back to the Agent after an APM agentless telemetry failure', () => {
    request.yields(new Error('intake unavailable'))

    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'agentless' },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        agent: { DD_SITE: 'datadoghq.eu' },
      },
      application,
      host,
      'req-type'
    )

    sinon.assert.calledOnce(request)
  })

  it('sends the agentless backend telemetry with a URL object when the agent request fails', () => {
    request.yields(new Error('agent unreachable'))

    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        agent: { DD_SITE: 'datadoghq.eu' },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        tracing,
      },
      application,
      host,
      'req-type'
    )

    assert.strictEqual(request.callCount, 2)
    const backendOptions = request.getCall(1).args[1]
    assert.deepStrictEqual(backendOptions.url, new URL('https://instrumentation-telemetry-intake.datadoghq.eu'))
    assert.strictEqual(backendOptions.headers['DD-API-KEY'], 'secret-key')
    assert.strictEqual(request.getCall(0).args[1].bypassInterceptors, undefined)
    assert.strictEqual(backendOptions.bypassInterceptors, undefined)
  })

  it('restores Agent telemetry mode after the Agent recovers', () => {
    const log = {
      info: sinon.stub(),
      warn: sinon.stub(),
    }
    request.onFirstCall().yields(new Error('agent unreachable'))
    request.onThirdCall().yields()
    sendDataModule = proxyquire('../../src/telemetry/send-data', {
      '../exporters/common/request': request,
      '../log': log,
    })
    const config = {
      DD_API_KEY: 'secret-key',
      agent: { DD_SITE: 'datadoghq.eu' },
      resource: { DD_TAGS: { 'runtime-id': '123' } },
      tracing,
    }

    sendDataModule.sendData(config, application, host, 'req-type')
    sendDataModule.sendData(config, application, host, 'req-type')

    sinon.assert.calledOnceWithExactly(log.warn, 'Agent telemetry failed, started agentless telemetry')
    sinon.assert.calledOnceWithExactly(log.info, 'Started agent telemetry')
  })

  it('skips the agentless backend request when the endpoint URL is invalid', () => {
    request.yields(new Error('agent unreachable'))
    const cb = sinon.spy()
    const payload = { foo: 'bar' }

    sendDataModule.sendData(
      {
        DD_API_KEY: 'secret-key',
        agent: { DD_SITE: 'x:notaport' },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        tracing,
      },
      application,
      host,
      'req-type',
      payload,
      cb
    )

    assert.strictEqual(request.callCount, 1)
    sinon.assert.calledOnce(cb)
    assert.ok(cb.firstCall.args[0] instanceof Error)
    assert.deepStrictEqual(cb.firstCall.args[1], { payload, reqType: 'req-type' })
  })

  for (const fallbackError of [null, new Error('intake unavailable')]) {
    const outcome = fallbackError ? 'fails' : 'succeeds'
    it(`waits for the agentless fallback request before invoking the callback when fallback ${outcome}`, () => {
      let completeAgentRequest
      let completeFallbackRequest
      request.onFirstCall().callsFake((_data, _options, callback) => {
        completeAgentRequest = callback
      })
      request.onSecondCall().callsFake((_data, _options, callback) => {
        completeFallbackRequest = callback
      })

      const cb = sinon.spy()
      const payload = { foo: 'bar' }

      sendDataModule.sendData(
        {
          DD_API_KEY: 'secret-key',
          isCiVisibility: true,
          agent: {
            DD_SITE: 'datadoghq.eu',
            DD_TRACE_AGENT_URL: new URL('http://127.0.0.1:8126'),
          },
          resource: { DD_TAGS: { 'runtime-id': '123' } },
          testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: false },
          tracing,
        },
        application,
        host,
        'req-type',
        payload,
        cb
      )

      sinon.assert.calledOnce(request)
      sinon.assert.notCalled(cb)

      completeAgentRequest(new Error('agent unreachable'))
      assert.strictEqual(request.callCount, 2)
      sinon.assert.notCalled(cb)

      completeFallbackRequest(fallbackError)
      sinon.assert.calledOnceWithExactly(cb, fallbackError, { payload, reqType: 'req-type' })
    })
  }

  describe('waitForPendingRequests', () => {
    it('invokes the callback immediately when no requests are in flight', () => {
      const onDone = sinon.spy()

      sendDataModule.waitForPendingRequests(onDone)

      sinon.assert.calledOnceWithExactly(onDone)
    })

    it('waits for in-flight requests and fallbacks without waiting for later requests', () => {
      const callbacks = []
      request.callsFake((_data, _options, callback) => {
        callbacks.push(callback)
      })

      const config = {
        DD_API_KEY: 'secret-key',
        isCiVisibility: true,
        agent: {
          DD_SITE: 'datadoghq.eu',
          DD_TRACE_AGENT_URL: new URL('http://127.0.0.1:8126'),
        },
        resource: { DD_TAGS: { 'runtime-id': '123' } },
        testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: false },
        tracing,
      }

      sendDataModule.sendData(config, application, host, 'generate-metrics')
      sendDataModule.sendData(config, application, host, 'logs')
      assert.strictEqual(callbacks.length, 2)

      const onDone = sinon.spy()
      sendDataModule.waitForPendingRequests(onDone)
      sinon.assert.notCalled(onDone)

      // A request started after waitForPendingRequests does not block the existing waiter.
      sendDataModule.sendData(config, application, host, 'app-heartbeat')
      assert.strictEqual(callbacks.length, 3)

      // First request fails and enters agentless fallback; waiter must stay pending.
      callbacks[0](new Error('agent unreachable'))
      assert.strictEqual(callbacks.length, 4)
      sinon.assert.notCalled(onDone)

      // Second request settles; fallback is still pending.
      callbacks[1](null)
      sinon.assert.notCalled(onDone)

      // Fallback settles; waiter completes even while the later heartbeat request is still pending.
      callbacks[3](null)
      sinon.assert.calledOnceWithExactly(onDone)
    })

    it('does not leave a leaked active request when request throws synchronously', () => {
      request.throws(new Error('sync failure'))

      assert.throws(() => {
        sendDataModule.sendData(
          { agent: {}, resource: { DD_TAGS: { 'runtime-id': '123' } }, tracing },
          application,
          host,
          'req-type'
        )
      }, { message: 'sync failure' })

      const onDone = sinon.spy()
      sendDataModule.waitForPendingRequests(onDone)
      sinon.assert.calledOnceWithExactly(onDone)
    })
  })
})
