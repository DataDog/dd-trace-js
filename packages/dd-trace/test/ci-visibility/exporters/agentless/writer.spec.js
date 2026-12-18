'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const msgpack = require('@msgpack/msgpack')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../../../../dd-trace/test/setup/core')
const id = require('../../../../src/id')

// The intake answers a larger body with a 413.
const INTAKE_MAX_PAYLOAD_SIZE = 5 * 1024 * 1024

let Writer
let writer
let loadWriter
let span
let request
let encoder
let encoderArgs
let coverageEncoder
let url
let log
let incrementCountMetric
let distributionMetric
let agent
let getAgent
let tags

describe('CI Visibility Writer', () => {
  beforeEach(() => {
    span = 'formatted'

    request = sinon.stub().yieldsAsync(null, 'OK', 200)

    encoder = {
      encode: sinon.stub(),
      count: sinon.stub().returns(0),
      makePayload: sinon.stub().returns(Buffer.from('')),
    }

    url = {
      protocol: 'https:',
      hostname: 'citestcycle-intake.datadog.com',
    }

    log = {
      error: sinon.spy(),
    }
    incrementCountMetric = sinon.stub()
    distributionMetric = sinon.stub()
    agent = {}
    getAgent = sinon.stub().returns(agent)

    const AgentlessCiVisibilityEncoder = function (...args) {
      encoderArgs = args
      return encoder
    }

    coverageEncoder = {
      encode: sinon.stub(),
      count: sinon.stub().returns(0),
      makePayload: sinon.stub().returns([]),
    }

    const CoverageCIVisibilityEncoder = function () {
      return coverageEncoder
    }

    loadWriter = (telemetryOverrides = {}) => proxyquire('../../../../src/ci-visibility/exporters/agentless/writer', {
      '../agents': { getAgent },
      '../request': request,
      '../../../encode/agentless-ci-visibility': { AgentlessCiVisibilityEncoder },
      '../../../encode/coverage-ci-visibility': { CoverageCIVisibilityEncoder },
      '../../../ci-visibility/telemetry': { incrementCountMetric, distributionMetric, ...telemetryOverrides },
      '../../../log': log,
    })
    Writer = loadWriter()
    tags = { 'runtime-id': 'runtime-id' }
    writer = new Writer({ url, tags, coverageUrl: url })
  })

  describe('constructor', () => {
    it('should pass the live tags object (not a copied runtime-id) to the encoder', () => {
      assert.strictEqual(encoderArgs[1].tags, tags)
    })
  })

  describe('append', () => {
    it('should encode a trace', () => {
      writer.append([span])

      sinon.assert.calledWith(encoder.encode, [span])
    })
  })

  describe('flush', () => {
    it('should skip flushing if empty', () => {
      writer.flush()

      sinon.assert.notCalled(encoder.makePayload)
    })

    it('should empty the internal queue', () => {
      encoder.count.returns(1)

      writer.flush()

      sinon.assert.called(encoder.makePayload)
    })

    it('should call callback when empty', (done) => {
      writer.flush(done)
    })

    it('should flush its traces to the intake, and call callback', (done) => {
      const expectedData = Buffer.from('prefixed')

      encoder.count.returns(2)
      encoder.makePayload.returns(expectedData)

      writer.flush(() => {
        sinon.assert.calledWithMatch(request, expectedData, {
          url,
          path: '/api/v2/citestcycle',
          method: 'POST',
          headers: {
            'Content-Type': 'application/msgpack',
          },
          agent,
          gzip: true,
        })
        done()
      })
    })

    for (const [label, options, expectedGzip] of [
      ['EVP proxy without gzip support', { evpProxyPrefix: '/evp_proxy/v2' }, false],
      ['EVP proxy with gzip support', { evpProxyPrefix: '/evp_proxy/v4', isGzipCompatible: true }, true],
    ]) {
      it(`passes gzip=${expectedGzip} for ${label}`, done => {
        const evpWriter = new Writer({ url, tags, ...options })
        encoder.count.returns(1)

        evpWriter.flush(() => {
          sinon.assert.calledWithMatch(request, sinon.match.any, { gzip: expectedGzip })
          done()
        })
      })
    }

    for (const compressed of [false, true]) {
      it(`counts ${compressed ? 'a compressed' : 'an uncompressed'} request with its compression tag`, done => {
        request.returns(compressed)
        encoder.count.returns(1)

        writer.flush(() => {
          sinon.assert.calledOnceWithExactly(
            incrementCountMetric.withArgs('endpoint_payload.requests'),
            'endpoint_payload.requests',
            compressed ? { endpoint: 'test_cycle', rq_compressed: 'true' } : { endpoint: 'test_cycle' }
          )
          done()
        })
      })
    }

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

        const IsolatedWriter = loadWriter({ monotonicNow })
        const isolatedWriter = new IsolatedWriter({ url, tags, coverageUrl: url })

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

        isolatedWriter.flush()

        const durationCall = distributionMetric.getCalls()
          .find(call => call.args[0] === 'endpoint_payload.requests_ms')

        assert.ok(durationCall)
        assert.deepStrictEqual(durationCall.args[1], { endpoint: 'test_cycle' })
        assert.strictEqual(durationCall.args[2], 37.5)
      } finally {
        clock?.restore()
        process.hrtime.bigint = originalHrtimeBigint
      }
    })

    it('sends a trace too big for the intake as several payloads it accepts', (done) => {
      const RealEncoderWriter = proxyquire('../../../../src/ci-visibility/exporters/agentless/writer', {
        '../agents': { getAgent },
        '../request': request,
        '../../../ci-visibility/telemetry': { incrementCountMetric, distributionMetric },
        '../../../log': log,
      })
      const realWriter = new RealEncoderWriter({ url, tags })
      // About 4 KB per event, so the whole trace would make a single payload of about 6 MB.
      const spans = Array.from({ length: 1500 }, (_, i) => ({
        trace_id: id('1', 10),
        span_id: id(String(i + 1), 10),
        parent_id: id('1', 10),
        name: 'http.request',
        resource: 'GET',
        service: 'test-s',
        type: 'http',
        error: 0,
        meta: { 'http.url': 'a'.repeat(4000) },
        metrics: {},
        start: 1,
        duration: 1,
      }))

      realWriter.append(spans)
      realWriter.flush(() => {
        const bodies = request.getCalls().map(call => call.args[0])
        assert.ok(bodies.length > 1, `expected several payloads, got ${bodies.length}`)
        for (const body of bodies) {
          assert.ok(body.length < INTAKE_MAX_PAYLOAD_SIZE, `payload of ${body.length} bytes is over the intake limit`)
        }
        assert.deepStrictEqual(
          bodies.flatMap(body => msgpack.decode(body, { useBigInt64: true }).events
            .map(event => event.content.span_id.toString())),
          spans.map(span => span.span_id.toString(10))
        )
        done()
      })
    })

    describe('when request fails', function () {
      it('should log request errors', done => {
        const error = Object.assign(new Error('boom'), { code: 'ECONNRESET' })

        request.yields(error)

        encoder.count.returns(1)

        writer.flush(() => {
          sinon.assert.calledWith(log.error, 'Error sending CI agentless payload', error)
          sinon.assert.calledWithExactly(
            incrementCountMetric,
            'endpoint_payload.requests_errors',
            { endpoint: 'test_cycle', statusCode: undefined, errorType: 'ECONNRESET' }
          )
          sinon.assert.calledWithExactly(
            incrementCountMetric,
            'endpoint_payload.dropped',
            { endpoint: 'test_cycle', statusCode: undefined, errorType: 'ECONNRESET' }
          )
          done()
        })
      })
    })
  })
})
