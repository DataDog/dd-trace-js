'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

require('../../setup/core')

describe('Test Optimization telemetry request transport', () => {
  let exporterRequest
  let log
  let telemetryRequest

  beforeEach(() => {
    exporterRequest = sinon.stub()
    log = { error: sinon.stub() }
    telemetryRequest = proxyquire('../../../src/ci-visibility/exporters/telemetry-request', {
      '../../log': log,
      './request': exporterRequest,
    })
  })

  it('invokes waitForPendingRequests immediately when no telemetry requests are in flight', () => {
    const onDone = sinon.spy()

    telemetryRequest.waitForPendingRequests(onDone)

    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('ignores non-function callbacks passed to waitForPendingRequests', () => {
    telemetryRequest.waitForPendingRequests()
    telemetryRequest.waitForPendingRequests(null)
  })

  it('waits for in-flight requests and synchronous fallback requests without waiting for later requests', () => {
    const callbacks = []
    exporterRequest.callsFake((_data, _options, callback) => {
      callbacks.push(callback)
    })

    const firstCb = sinon.spy((error) => {
      if (error) {
        telemetryRequest.sendRequest('{"fallback":true}', { path: '/api/v2/apmtelemetry' }, () => {})
      }
    })
    const secondCb = sinon.spy()
    const laterCb = sinon.spy()

    telemetryRequest.sendRequest('{"req":1}', { path: '/telemetry/proxy/api/v2/apmtelemetry' }, firstCb)
    telemetryRequest.sendRequest('{"req":2}', { path: '/telemetry/proxy/api/v2/apmtelemetry' }, secondCb)
    assert.strictEqual(callbacks.length, 2)

    const onDone = sinon.spy()
    telemetryRequest.waitForPendingRequests(onDone)
    sinon.assert.notCalled(onDone)

    // A request started after waitForPendingRequests does not block the existing waiter.
    telemetryRequest.sendRequest('{"req":3}', { path: '/telemetry/proxy/api/v2/apmtelemetry' }, laterCb)
    assert.strictEqual(callbacks.length, 3)

    // First request fails and synchronously triggers a fallback request; waiter must stay pending.
    const agentError = new Error('agent unreachable')
    callbacks[0](agentError)
    sinon.assert.calledOnceWithExactly(firstCb, agentError, undefined, undefined, undefined)
    assert.strictEqual(callbacks.length, 4)
    sinon.assert.notCalled(onDone)

    // Second request settles; fallback is still pending.
    callbacks[1](null, 'ok', 200)
    sinon.assert.calledOnceWithExactly(secondCb, null, 'ok', 200, undefined)
    sinon.assert.notCalled(onDone)

    // Fallback settles; waiter completes even while the later request is still pending.
    callbacks[3](null, 'ok', 200)
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('waits for both earlier appClosing sends and later flush sends through sendData', () => {
    const callbacks = []
    exporterRequest.callsFake((data, _options, callback) => {
      callbacks.push({ data: JSON.parse(data), callback })
    })

    const sendDataModule = proxyquire('../../../src/telemetry/send-data', {
      '../ci-visibility/exporters/telemetry-request': telemetryRequest,
    })
    const metricsSend = sinon.stub().callsFake((cfg, app, hostObj) => {
      sendDataModule.sendData(cfg, app, hostObj, 'generate-metrics', { namespace: 'civisibility', series: [] })
    })
    const logsSend = sinon.stub().callsFake((cfg, app, hostObj) => {
      sendDataModule.sendData(cfg, app, hostObj, 'logs', { logs: [] })
    })
    const telemetry = proxyquire('../../../src/telemetry/telemetry', {
      '../exporters/common/docker': { id () { return 'test docker id' } },
      './send-data': sendDataModule,
      './metrics': { manager: { send: metricsSend } },
      './logs': { start: sinon.stub(), send: logsSend },
    })

    telemetry.start({
      isCiVisibility: true,
      testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: false },
      telemetry: {
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: true,
        DD_TELEMETRY_HEARTBEAT_INTERVAL: 60_000,
        DD_TELEMETRY_EXTENDED_HEARTBEAT_INTERVAL: 3_600_000,
      },
      agent: { DD_AGENT_HOST: '127.0.0.1', DD_TRACE_AGENT_PORT: 8126 },
      resource: { DD_SERVICE: 'test-service', DD_TAGS: { 'runtime-id': '1a2b3c' } },
      tracing: { DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v0' },
      appsec: { DD_APPSEC_ENABLED: false, DD_API_SECURITY_ENDPOINT_COLLECTION_ENABLED: false },
      profiling: { DD_PROFILING_ENABLED: 'false' },
      dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_ENABLED: false },
    }, { _pluginsByName: {} })

    for (const entry of callbacks.splice(0)) {
      entry.callback(null)
    }

    // Earlier fire-and-forget appClosing() (as in Jest and Playwright before exporter.flush).
    telemetry.appClosing()
    const earlierRequests = callbacks.splice(0)
    assert.ok(earlierRequests.some(({ data }) => data.request_type === 'app-closing'))
    assert.ok(earlierRequests.some(({ data }) => data.request_type === 'generate-metrics'))
    assert.ok(earlierRequests.some(({ data }) => data.request_type === 'logs'))

    telemetry.flush()
    const laterRequests = callbacks.splice(0)
    assert.strictEqual(laterRequests.length, 2)

    const onDone = sinon.spy()
    telemetryRequest.waitForPendingRequests(onDone)
    sinon.assert.notCalled(onDone)

    // Even if later flush requests finish first, onDone waits for earlier appClosing requests.
    for (const entry of laterRequests) {
      entry.callback(null)
    }
    sinon.assert.notCalled(onDone)

    for (let i = 0; i < earlierRequests.length - 1; i++) {
      earlierRequests[i].callback(null)
      sinon.assert.notCalled(onDone)
    }

    earlierRequests.at(-1).callback(null)
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('waits for agentless fallback triggered by sendData when agent telemetry fails', () => {
    const callbacks = []
    exporterRequest.callsFake((_data, options, callback) => {
      callbacks.push({ options, callback })
    })

    const sendDataModule = proxyquire('../../../src/telemetry/send-data', {
      '../ci-visibility/exporters/telemetry-request': telemetryRequest,
    })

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
        tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: '' },
      },
      { language_name: 'nodejs', tracer_version: 'version' },
      { hostname: 'test-host' },
      'generate-metrics',
      { namespace: 'civisibility', series: [] }
    )

    assert.strictEqual(callbacks.length, 1)
    assert.strictEqual(callbacks[0].options.path, '/telemetry/proxy/api/v2/apmtelemetry')

    const onDone = sinon.spy()
    telemetryRequest.waitForPendingRequests(onDone)
    sinon.assert.notCalled(onDone)

    callbacks[0].callback(new Error('agent unreachable'))
    assert.strictEqual(callbacks.length, 2)
    assert.strictEqual(callbacks[1].options.path, '/api/v2/apmtelemetry')
    sinon.assert.notCalled(onDone)

    callbacks[1].callback(null)
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('does not leak an active request when exporterRequest throws synchronously', () => {
    exporterRequest.throws(new Error('sync failure'))

    assert.throws(() => {
      telemetryRequest.sendRequest('{}', { path: '/api/v2/apmtelemetry' }, () => {})
    }, { message: 'sync failure' })

    const onDone = sinon.spy()
    telemetryRequest.waitForPendingRequests(onDone)
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('does not leak an active request when callback throws', () => {
    let completeRequest
    exporterRequest.callsFake((_data, _options, callback) => {
      completeRequest = callback
    })

    telemetryRequest.sendRequest('{}', { path: '/api/v2/apmtelemetry' }, () => {
      throw new Error('callback failure')
    })

    const onDone = sinon.spy()
    telemetryRequest.waitForPendingRequests(onDone)

    assert.throws(() => completeRequest(null), { message: 'callback failure' })
    sinon.assert.calledOnceWithExactly(onDone)
  })

  it('logs and continues notifying remaining waiters when a waiter callback throws', () => {
    let completeRequest
    exporterRequest.callsFake((_data, _options, callback) => {
      completeRequest = callback
    })

    telemetryRequest.sendRequest('{}', { path: '/api/v2/apmtelemetry' }, () => {})

    const waiterError = new Error('waiter failed')
    const secondWaiter = sinon.spy()
    telemetryRequest.waitForPendingRequests(() => {
      throw waiterError
    })
    telemetryRequest.waitForPendingRequests(secondWaiter)

    completeRequest(null)

    sinon.assert.calledOnceWithExactly(
      log.error,
      'Error completing Test Optimization telemetry flush waiter',
      waiterError
    )
    sinon.assert.calledOnceWithExactly(secondWaiter)
  })

  it('delegates to exporterRequest so timeout aborts defer to ready responses and settle waiters', () => {
    const clock = sinon.useFakeTimers()
    try {
      const pending = []
      const transport = sinon.stub().callsFake((data, options, callback) => {
        pending.push({ data, options, callback })
      })
      transport.writable = true

      const realTelemetryRequest = proxyquire('../../../src/ci-visibility/exporters/telemetry-request', {
        './request': proxyquire('../../../src/ci-visibility/exporters/request', {
          '../../exporters/common/request': transport,
        }),
      })

      // Ready response arrives at timeout boundary before deferred setImmediate abort.
      const readyCb = sinon.spy()
      const readyWaiter = sinon.spy()
      realTelemetryRequest.sendRequest(
        '{}',
        { path: '/api/v2/apmtelemetry', method: 'POST', timeout: 2000, retry: false },
        readyCb
      )
      realTelemetryRequest.waitForPendingRequests(readyWaiter)
      assert.strictEqual(pending.length, 1)
      assert.strictEqual(pending[0].options.bypassInterceptors, true)
      assert.strictEqual(pending[0].options.deferTimeoutAbort, true)
      assert.strictEqual(pending[0].options.retry, false)

      clock.tick(2000)
      assert.strictEqual(pending[0].options.signal.aborted, false)
      pending[0].callback(null, 'ok', 200, {})
      clock.tick(1)
      sinon.assert.calledOnceWithExactly(readyCb, null, 'ok', 200, {})
      sinon.assert.calledOnceWithExactly(readyWaiter)

      // Hung request aborts on deferred immediate and settles waiters.
      const hungCb = sinon.spy()
      const hungWaiter = sinon.spy()
      realTelemetryRequest.sendRequest(
        '{}',
        { path: '/api/v2/apmtelemetry', method: 'POST', timeout: 2000, retry: false },
        hungCb
      )
      realTelemetryRequest.waitForPendingRequests(hungWaiter)
      assert.strictEqual(pending.length, 2)
      pending[1].options.signal.addEventListener('abort', () => {
        pending[1].callback(pending[1].options.signal.reason)
      })

      clock.tick(2000)
      sinon.assert.notCalled(hungWaiter)
      clock.tick(1)
      assert.strictEqual(pending[1].options.signal.aborted, true)
      sinon.assert.calledOnce(hungCb)
      assert.strictEqual(hungCb.firstCall.args[0].code, 'ERR_DD_TEST_OPTIMIZATION_REQUEST_TIMEOUT')
      sinon.assert.calledOnceWithExactly(hungWaiter)
    } finally {
      clock.restore()
    }
  })

  it('disables exporterRequest retries by default so 5xx agent failures fall back before shutdown timeout', () => {
    const clock = sinon.useFakeTimers()
    try {
      const transportCalls = []
      const transport = sinon.stub().callsFake((data, options, callback) => {
        transportCalls.push({ data, options, callback })
      })
      transport.writable = true

      const realTelemetryRequest = proxyquire('../../../src/ci-visibility/exporters/telemetry-request', {
        './request': proxyquire('../../../src/ci-visibility/exporters/request', {
          '../../exporters/common/request': transport,
        }),
      })
      const sendDataModule = proxyquire('../../../src/telemetry/send-data', {
        '../ci-visibility/exporters/telemetry-request': realTelemetryRequest,
      })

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
          tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: '' },
        },
        { language_name: 'nodejs', tracer_version: 'version' },
        { hostname: 'test-host' },
        'generate-metrics',
        { namespace: 'civisibility', series: [] }
      )

      assert.strictEqual(transportCalls.length, 1)
      assert.strictEqual(transportCalls[0].options.path, '/telemetry/proxy/api/v2/apmtelemetry')

      const onDone = sinon.spy()
      realTelemetryRequest.waitForPendingRequests(onDone)
      sinon.assert.notCalled(onDone)

      // Agent returns 503: must start direct-intake fallback immediately without waiting on a retry timer.
      const serverError = Object.assign(new Error('Service Unavailable'), { status: 503 })
      transportCalls[0].callback(serverError, null, 503, {})
      assert.strictEqual(transportCalls.length, 2)
      assert.strictEqual(transportCalls[1].options.path, '/api/v2/apmtelemetry')
      sinon.assert.notCalled(onDone)

      transportCalls[1].callback(null, 'ok', 200, {})
      sinon.assert.calledOnceWithExactly(onDone)
    } finally {
      clock.restore()
    }
  })

  it('ignores duplicate callbacks and cleans up when exporterRequest completes synchronously', () => {
    exporterRequest.callsFake((_data, _options, callback) => {
      callback(null, 'ok', 200)
      callback(null, 'duplicate', 200)
    })

    const cb = sinon.spy()
    telemetryRequest.sendRequest('{}', { path: '/api/v2/apmtelemetry' }, cb)

    sinon.assert.calledOnceWithExactly(cb, null, 'ok', 200, undefined)
    const onDone = sinon.spy()
    telemetryRequest.waitForPendingRequests(onDone)
    sinon.assert.calledOnceWithExactly(onDone)
  })
})
