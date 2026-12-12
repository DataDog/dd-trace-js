'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')
require('../../setup/mocha')

const { DEBUGGER_DIAGNOSTICS_V1, DIAGNOSTICS_QUEUE_MAX_BYTES } = require('../../../src/debugger/constants')
const { DROPPED_REASON, EVENT_TYPE } = require('../../../src/debugger/guardrail-metrics')
const JSONBuffer = require('../../../src/debugger/devtools_client/json-buffer')
const { getRequestOptions } = require('./utils')

const ddsource = 'dd_debugger'
const service = 'my-service'
const runtimeId = 'my-runtime-id'
const now = 1_700_000_000_000

describe('diagnostic message http requests', function () {
  let clock, statusproxy, request, jsonBuffer, jsonBufferOptions
  /** @type {{ eventDropped: sinon.SinonStub, '@noCallThru': boolean }} */
  let guardrailMetrics

  /** @type {Array<[string, string] | [string, string, Error]>} */
  const acks = [
    ['ackReceived', 'RECEIVED'],
    ['ackInstalled', 'INSTALLED'],
    ['ackEmitting', 'EMITTING'],
    ['ackError', 'ERROR', new Error('boom')],
  ]

  beforeEach(function () {
    clock = sinon.useFakeTimers({
      now,
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })

    request = sinon.spy()
    request['@noCallThru'] = true

    guardrailMetrics = { eventDropped: sinon.stub(), '@noCallThru': true }

    class JSONBufferSpy extends JSONBuffer {
      /** @param {ConstructorParameters<typeof JSONBuffer>[0]} options */
      constructor (options) {
        super(options)
        jsonBufferOptions = options
        jsonBuffer = this
        sinon.spy(this, 'write')
      }
    }

    statusproxy = proxyquire('../../../src/debugger/devtools_client/status', {
      './config': {
        service,
        runtimeId,
        maxTotalPayloadSize: 5 * 1024 * 1024, // 5MB
        dynamicInstrumentation: {
          DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 1,
        },
        '@noCallThru': true,
      },
      './guardrail-metrics': guardrailMetrics,
      './json-buffer': JSONBufferSpy,
      '../../exporters/common/request': request,
    })
  })

  afterEach(function () {
    clock.restore()
  })

  for (const [ackFnName, status, err] of acks) {
    describe(ackFnName, function () {
      let ackFn, exception

      beforeEach(function () {
        if (err) {
          ackFn = statusproxy[ackFnName].bind(null, err)
          exception = {
            message: err.message,
            stacktrace: err.stack,
          }
        } else {
          ackFn = statusproxy[ackFnName]
          exception = undefined
        }
      })

      it('should buffer instead of calling request directly', function () {
        ackFn({ id: 'foo', version: 0 })
        sinon.assert.notCalled(request)
        sinon.assert.calledOnceWithExactly(jsonBuffer.write,
          JSON.stringify(formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status, exception }))
        )
      })

      it('should only add to buffer once if no change', function () {
        ackFn({ id: 'foo', version: 0 })
        sinon.assert.calledOnceWithExactly(jsonBuffer.write,
          JSON.stringify(formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status, exception }))
        )

        ackFn({ id: 'foo', version: 0 })
        sinon.assert.calledOnce(jsonBuffer.write)
      })

      it('should add to buffer again if version changes', function () {
        ackFn({ id: 'foo', version: 0 })
        sinon.assert.calledOnceWithExactly(jsonBuffer.write,
          JSON.stringify(formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status, exception }))
        )

        ackFn({ id: 'foo', version: 1 })
        sinon.assert.calledTwice(jsonBuffer.write)
        sinon.assert.calledWith(jsonBuffer.write.lastCall,
          JSON.stringify(formatAsDiagnosticsEvent({ probeId: 'foo', version: 1, status, exception }))
        )
      })

      it('should add to buffer again if probeId changes', function () {
        ackFn({ id: 'foo', version: 0 })
        sinon.assert.calledOnceWithExactly(jsonBuffer.write,
          JSON.stringify(formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status, exception }))
        )

        ackFn({ id: 'bar', version: 0 })
        sinon.assert.calledTwice(jsonBuffer.write)
        sinon.assert.calledWith(jsonBuffer.write.lastCall,
          JSON.stringify(formatAsDiagnosticsEvent({ probeId: 'bar', version: 0, status, exception }))
        )
      })

      it('should call request with the expected payload once the buffer is flushed', function (done) {
        ackFn({ id: 'foo', version: 0 })
        ackFn({ id: 'foo', version: 1 })
        ackFn({ id: 'bar', version: 0 })
        sinon.assert.notCalled(request)

        clock.tick(1000)

        sinon.assert.calledOnce(request)

        const payload = getFormPayload(request)

        assert.deepStrictEqual(payload, [
          formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status, exception }),
          formatAsDiagnosticsEvent({ probeId: 'foo', version: 1, status, exception }),
          formatAsDiagnosticsEvent({ probeId: 'bar', version: 0, status, exception }),
        ])

        const opts = getRequestOptions(request)
        assert.strictEqual(opts.method, 'POST')
        assert.strictEqual(opts.path, DEBUGGER_DIAGNOSTICS_V1)

        done()
      })

      it('should timestamp the status when it is queued, not when it is flushed', function () {
        ackFn({ id: 'foo', version: 0 })
        clock.tick(400)
        ackFn({ id: 'foo', version: 1 })
        clock.tick(1000)

        assert.deepStrictEqual(getFormPayload(request), [
          formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status, exception }),
          formatAsDiagnosticsEvent({ probeId: 'foo', version: 1, status, exception, timestamp: now + 400 }),
        ])
      })
    })
  }

  describe('budget statuses', function () {
    const probe = { id: 'foo', version: 0, budget: { limit: 5, unit: 'TOTAL' } }
    const emitting = formatAsDiagnosticsEvent({ probeId: 'foo', version: 0, status: 'EMITTING', exception: undefined })
    const budgetExceeded = {
      ...formatAsDiagnosticsEvent({
        probeId: 'foo', version: 0, status: 'BUDGET_EXCEEDED', exception: undefined,
      }),
      message: 'Probe foo has exceeded its budget of 5 events (TOTAL).',
    }

    it('should report an exceeded budget with its limit and unit', function () {
      statusproxy.ackEmitting(probe)
      assert.strictEqual(statusproxy.ackBudgetExceeded(probe), true)
      clock.tick(1000)

      assert.deepStrictEqual(getFormPayload(request), [emitting, budgetExceeded])
    })

    it('should report that the probe is emitting before its budget is exceeded, if it has not yet', function () {
      statusproxy.ackBudgetExceeded(probe)
      clock.tick(1000)

      assert.deepStrictEqual(getFormPayload(request), [emitting, budgetExceeded])
    })

    it('should not report that a probe whose budget was reported as exceeded is emitting', function () {
      statusproxy.ackBudgetExceeded(probe)
      jsonBuffer.write.resetHistory()

      statusproxy.ackEmitting(probe)
      // Past the deduplication of statuses
      clock.tick(60 * 60 * 1000 + 1)
      statusproxy.ackEmitting(probe)

      sinon.assert.notCalled(jsonBuffer.write)
    })

    it('should report that the probe emits again, and that its budget is exceeded again', function () {
      statusproxy.ackBudgetExceeded(probe)
      assert.strictEqual(statusproxy.ackBudgetEmitting(probe), true)
      statusproxy.ackBudgetExceeded(probe)
      clock.tick(1000)

      assert.deepStrictEqual(getFormPayload(request), [emitting, budgetExceeded, emitting, budgetExceeded])
    })

    it('should report that a probe is emitting once it emits again after its budget was exceeded', function () {
      statusproxy.ackBudgetExceeded(probe)
      statusproxy.ackBudgetEmitting(probe)
      jsonBuffer.write.resetHistory()

      // Past the deduplication of statuses
      clock.tick(60 * 60 * 1000 + 1)
      statusproxy.ackEmitting(probe)

      sinon.assert.calledOnceWithExactly(jsonBuffer.write, JSON.stringify(formatAsDiagnosticsEvent({
        probeId: 'foo', version: 0, status: 'EMITTING', exception: undefined, timestamp: now + 60 * 60 * 1000 + 1,
      })))
    })

    it('should not let a probe that emits again report that it is emitting twice', function () {
      statusproxy.ackBudgetExceeded(probe)
      // Past the deduplication of statuses
      clock.tick(60 * 60 * 1000 + 1)
      jsonBuffer.write.resetHistory()

      statusproxy.ackBudgetEmitting(probe)
      statusproxy.ackEmitting(probe)

      sinon.assert.calledOnce(jsonBuffer.write)
    })

    it('should not let an exceeded budget affect another version of the probe', function () {
      statusproxy.ackBudgetExceeded(probe)
      jsonBuffer.write.resetHistory()

      statusproxy.ackEmitting({ ...probe, version: 1 })

      sinon.assert.calledOnceWithExactly(jsonBuffer.write, JSON.stringify(formatAsDiagnosticsEvent({
        probeId: 'foo', version: 1, status: 'EMITTING', exception: undefined,
      })))
    })

    it('should not consider a budget status reported if the diagnostics queue is full', function () {
      statusproxy.ackEmitting(probe)
      jsonBuffer.write.restore()
      const write = sinon.stub(jsonBuffer, 'write').returns(false)

      assert.strictEqual(statusproxy.ackBudgetExceeded(probe), false)
      assert.strictEqual(statusproxy.ackBudgetEmitting(probe), false)

      write.restore()
      sinon.spy(jsonBuffer, 'write')
      // Past the deduplication of statuses
      clock.tick(60 * 60 * 1000 + 1)
      statusproxy.ackEmitting(probe)
      sinon.assert.calledOnce(jsonBuffer.write)
    })
  })

  describe('diagnostics queue', function () {
    it('should bound the queue, release completed uploads, and retry a dropped status', function () {
      let accepted = 0

      assert.strictEqual(jsonBufferOptions.maxQueueBytes, DIAGNOSTICS_QUEUE_MAX_BYTES)

      // Flush a status per upload interval, without ever completing the uploads, until the queue is full
      while (!guardrailMetrics.eventDropped.called) {
        assert.ok(accepted < 10_000, 'the queue should have filled up by now')
        statusproxy.ackReceived({ id: 'foo', version: accepted++ })
        clock.tick(1000)
      }

      sinon.assert.calledOnceWithExactly(
        guardrailMetrics.eventDropped, DROPPED_REASON.QUEUE_FULL, EVENT_TYPE.DIAGNOSTIC
      )
      sinon.assert.callCount(request, accepted - 1)

      const requestsBeforeRelease = request.callCount
      request.firstCall.args[2](new Error('boom'))
      statusproxy.ackReceived({ id: 'foo', version: accepted - 1 })
      clock.tick(1000)

      sinon.assert.callCount(request, requestsBeforeRelease + 1)
    })
  })

  it('should send directly to the debugger intake in agentless mode', function () {
    const requestAgentless = sinon.spy()
    requestAgentless['@noCallThru'] = true
    const statusAgentless = proxyquire('../../../src/debugger/devtools_client/status', {
      './config': {
        agentless: true,
        apiKey: 'test-api-key',
        inputPath: '/api/v2/debugger',
        service,
        runtimeId,
        url: new URL('https://debugger-intake.us3.datadoghq.com'),
        maxTotalPayloadSize: 5 * 1024 * 1024,
        dynamicInstrumentation: {
          DD_DYNAMIC_INSTRUMENTATION_UPLOAD_INTERVAL_SECONDS: 1,
        },
        '@noCallThru': true,
      },
      '../../exporters/common/request': requestAgentless,
    })

    statusAgentless.ackReceived({ id: 'agentless-probe', version: 0 })
    clock.tick(1000)

    sinon.assert.calledOnce(requestAgentless)
    const options = getRequestOptions(requestAgentless)
    assert.match(options.path, /^\/api\/v2\/debugger\?ddtags=/)
    assert.match(options.path, /runtime_id%3Amy-runtime-id/)
    assert.strictEqual(/** @type {URL} */ (options.url).href, 'https://debugger-intake.us3.datadoghq.com/')
    assert.strictEqual(options.headers['DD-API-KEY'], 'test-api-key')
    assert.strictEqual(options.headers['DD-EVP-ORIGIN'], 'agent-debugger')
    assert.strictEqual(Object.hasOwn(options, 'agent'), false)
  })
})

function formatAsDiagnosticsEvent ({ probeId, version, status, exception, timestamp = now }) {
  const diagnostics = { probeId, runtimeId, probeVersion: version, status }

  // Error requests will also contain an `exception` property
  if (exception) diagnostics.exception = exception

  return { ddsource, service, timestamp, debugger: { diagnostics } }
}

function getFormPayload (request) {
  const form = request.lastCall.args[0]
  const payload = form._data[form._data.length - 2] // the last element is an empty line
  return JSON.parse(payload)
}
