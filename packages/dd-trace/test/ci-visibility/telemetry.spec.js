'use strict'

const assert = require('node:assert/strict')

const { beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../setup/core')

describe('Test Optimization telemetry', () => {
  let count
  let distribution
  let distributionMetric
  let incrementCountMetric
  let namespace

  beforeEach(() => {
    count = { inc: sinon.stub() }
    distribution = { track: sinon.stub() }
    namespace = {
      count: sinon.stub().returns(count),
      distribution: sinon.stub().returns(distribution),
    }
    const telemetry = proxyquire('../../src/ci-visibility/telemetry', {
      '../telemetry/metrics': { manager: { namespace: sinon.stub().returns(namespace) } },
    })
    incrementCountMetric = telemetry.incrementCountMetric
    distributionMetric = telemetry.distributionMetric
  })

  it('reports the HTTP status and status class for endpoint failures', () => {
    incrementCountMetric('endpoint_payload.requests_errors', {
      endpoint: 'test_cycle',
      statusCode: 503,
      errorType: undefined,
    })

    sinon.assert.calledOnceWithExactly(namespace.count, 'endpoint_payload.requests_errors', [
      'endpoint:test_cycle',
      'status_code:503',
      'error_type:status_code_5xx_response',
    ])
  })

  it('reports the underlying network error type when there is no HTTP response', () => {
    incrementCountMetric('endpoint_payload.requests_errors', {
      endpoint: 'test_cycle',
      statusCode: undefined,
      errorType: 'ECONNRESET',
    })

    sinon.assert.calledOnceWithExactly(namespace.count, 'endpoint_payload.requests_errors', [
      'endpoint:test_cycle',
      'error_type:ECONNRESET',
    ])
  })

  it('falls back to the generic network classification without a specific error type', () => {
    incrementCountMetric('endpoint_payload.requests_errors', {
      endpoint: 'test_cycle',
      statusCode: undefined,
      errorType: undefined,
    })

    sinon.assert.calledOnceWithExactly(namespace.count, 'endpoint_payload.requests_errors', [
      'endpoint:test_cycle',
      'error_type:network',
    ])
  })

  it('formats boolean, nullish, known, custom, and prototype-named metric tags', () => {
    incrementCountMetric('event_finished', {
      testLevel: 'test',
      testFramework: 'jest',
      hasCodeOwners: true,
      isNew: false,
      isRum: undefined,
      browserDriver: null,
      customEnabled: true,
      customDisabled: false,
      constructor: 'value',
    })

    sinon.assert.calledOnceWithExactly(namespace.count, 'event_finished', [
      'event_type:test',
      'test_framework:jest',
      'has_code_owners',
      'is_new:false',
      'customEnabled',
      'customDisabled:false',
      'constructor:value',
    ])
    sinon.assert.calledOnceWithExactly(count.inc, 1)

    distributionMetric('code_coverage.files', {}, 7)
    sinon.assert.calledOnceWithExactly(namespace.distribution, 'code_coverage.files', [])
    sinon.assert.calledOnceWithExactly(distribution.track, 7)
  })

  it('ignores fake timers when measuring elapsed durations with monotonicNow', () => {
    const originalHrtimeBigint = process.hrtime.bigint
    let nativeTimeNs = 10_000_000n
    let clock

    try {
      process.hrtime.bigint = () => nativeTimeNs
      const { monotonicNow } = proxyquire('../../src/ci-visibility/telemetry', {
        '../telemetry/metrics': { manager: { namespace: sinon.stub().returns(namespace) } },
      })
      process.hrtime.bigint = originalHrtimeBigint

      clock = sinon.useFakeTimers({
        now: 0,
        toFake: ['Date', 'performance', 'hrtime'],
      })

      nativeTimeNs = 25_000_000n
      const start = monotonicNow()
      const fakeDateStart = Date.now()
      const fakePerfStart = globalThis.performance.now()
      const fakeHrtimeStart = process.hrtime.bigint()

      clock.tick(1_000_000_000)
      nativeTimeNs = 67_500_000n

      const elapsedWhileFaked = monotonicNow() - start

      assert.strictEqual(Date.now() - fakeDateStart, 1_000_000_000)
      assert.strictEqual(globalThis.performance.now() - fakePerfStart, 1_000_000_000)
      assert.strictEqual(process.hrtime.bigint() - fakeHrtimeStart, 1_000_000_000_000_000n)
      assert.strictEqual(start, 15)
      assert.strictEqual(elapsedWhileFaked, 42.5)

      clock.restore()
      nativeTimeNs = 80_000_000n

      assert.strictEqual(monotonicNow() - start, 55)
    } finally {
      clock?.restore()
      process.hrtime.bigint = originalHrtimeBigint
    }
  })
})
