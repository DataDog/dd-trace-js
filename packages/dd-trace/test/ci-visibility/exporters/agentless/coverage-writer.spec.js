'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../../../../dd-trace/test/setup/core')
const id = require('../../../../src/id')

let CoverageWriter
let coverageWriter
let loadCoverageWriter
let request
let encoder
let url
let log
let incrementCountMetric
let distributionMetric
let agent
let getAgent

describe('CI Visibility Coverage Writer', () => {
  beforeEach(() => {
    request = sinon.stub().yieldsAsync(null, 'OK', 200)

    encoder = {
      encode: sinon.stub(),
      count: sinon.stub().returns(0),
      makePayload: sinon.stub().returns({
        getHeaders: () => ({}),
        pipe: () => {},
        size: () => 1,
      }),
    }

    url = {
      protocol: 'https:',
      hostname: 'citestcov-intake.datadog.com',
    }

    log = {
      error: sinon.spy(),
    }
    incrementCountMetric = sinon.stub()
    distributionMetric = sinon.stub()
    agent = {}
    getAgent = sinon.stub().returns(agent)

    const CoverageCIVisibilityEncoder = function () {
      return encoder
    }

    loadCoverageWriter = (telemetryOverrides = {}) => proxyquire(
      '../../../../src/ci-visibility/exporters/agentless/coverage-writer.js',
      {
        '../agents': { getAgent },
        '../request': request,
        '../../../encode/coverage-ci-visibility': { CoverageCIVisibilityEncoder },
        '../../../ci-visibility/telemetry': { incrementCountMetric, distributionMetric, ...telemetryOverrides },
        '../../../log': log,
      }
    )
    CoverageWriter = loadCoverageWriter()
    coverageWriter = new CoverageWriter({ url })
  })

  describe('append', () => {
    it('should encode a coverage payload', () => {
      const input = { sessionId: id('1'), suiteId: id('2'), files: ['file.js'] }
      coverageWriter.append(input)

      sinon.assert.calledWith(encoder.encode, input)
    })
  })

  describe('flush', () => {
    it('should skip flushing if empty', () => {
      coverageWriter.flush()

      sinon.assert.notCalled(encoder.makePayload)
    })

    it('should empty the internal queue', () => {
      encoder.count.returns(1)

      coverageWriter.flush()

      sinon.assert.called(encoder.makePayload)
    })

    it('should call callback when empty', (done) => {
      coverageWriter.flush(done)
    })

    it('should flush its traces to the intake and call done', (done) => {
      encoder.count.returns(2)
      const payload = {
        getHeaders: () => ({}),
        pipe: () => {},
        size: () => 1,
      }

      encoder.makePayload.returns(payload)
      coverageWriter.flush(() => {
        sinon.assert.calledWithMatch(request, payload, {
          url,
          path: '/api/v2/citestcov',
          method: 'POST',
          agent,
        })
        done()
      })
    })

    it('should log request errors', done => {
      const error = Object.assign(new Error('boom'), { code: 'ETIMEDOUT' })

      request.yields(error)

      const payload = {
        getHeaders: () => ({}),
        pipe: () => {},
        size: () => 1,
      }

      encoder.count.returns(1)
      encoder.makePayload.returns(payload)

      coverageWriter.flush(() => {
        sinon.assert.calledWith(log.error, 'Error sending CI coverage payload', error)
        sinon.assert.calledWithExactly(
          incrementCountMetric,
          'endpoint_payload.requests_errors',
          { endpoint: 'code_coverage', statusCode: undefined, errorType: 'ETIMEDOUT' }
        )
        sinon.assert.calledWithExactly(
          incrementCountMetric,
          'endpoint_payload.dropped',
          { endpoint: 'code_coverage', statusCode: undefined, errorType: 'ETIMEDOUT' }
        )
        done()
      })
    })

    it('should not skew request duration telemetry when fake timers shift Date.now mid-request', () => {
      const originalHrtimeBigint = process.hrtime.bigint
      let nativeTimeNs = 10_000_000n
      let clock

      try {
        process.hrtime.bigint = () => nativeTimeNs
        const { monotonicNow } = proxyquire('../../../../src/ci-visibility/telemetry', {
          '../telemetry/metrics': {
            manager: { namespace: sinon.stub().returns({ count: sinon.stub(), distribution: sinon.stub() }) },
          },
        })
        process.hrtime.bigint = originalHrtimeBigint

        const IsolatedCoverageWriter = loadCoverageWriter({ monotonicNow })
        const isolatedCoverageWriter = new IsolatedCoverageWriter({ url })

        clock = sinon.useFakeTimers({
          now: 0,
          toFake: ['Date', 'performance', 'hrtime'],
        })

        request.callsFake((_data, _options, callback) => {
          clock.tick(60_000)
          clock.restore()
          nativeTimeNs += 37_500_000n
          callback(null, 'OK', 200)
        })
        encoder.count.returns(1)

        isolatedCoverageWriter.flush()

        const durationCall = distributionMetric.getCalls()
          .find(call => call.args[0] === 'endpoint_payload.requests_ms')

        assert.ok(durationCall)
        assert.deepStrictEqual(durationCall.args[1], { endpoint: 'code_coverage' })
        assert.strictEqual(durationCall.args[2], 37.5)
      } finally {
        clock?.restore()
        process.hrtime.bigint = originalHrtimeBigint
      }
    })
  })
})
