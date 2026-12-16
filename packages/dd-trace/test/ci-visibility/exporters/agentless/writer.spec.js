'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach } = require('mocha')
const msgpack = require('@msgpack/msgpack')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../../../../dd-trace/test/setup/core')
const id = require('../../../../src/id')
const { INTAKE_MAX_PAYLOAD_SIZE } = require('../../../../src/encode/agentless-ci-visibility')
const { MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION } = require('../../../../src/encode/tags-processors')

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

  describe('payload size enforcement with real encoder', () => {
    function createRealWriter () {
      const sentPayloads = []
      const realRequest = sinon.stub().callsFake((data, _options, callback) => {
        sentPayloads.push(data)
        callback(null, 'OK', 200)
        return false
      })
      const realLog = { debug: sinon.stub(), error: sinon.stub() }
      const RealWriter = proxyquire('../../../../src/ci-visibility/exporters/agentless/writer', {
        '../agents': { getAgent },
        '../request': realRequest,
        '../../../ci-visibility/telemetry': { incrementCountMetric, distributionMetric },
        '../../../log': realLog,
      })
      return {
        realWriter: new RealWriter({ url, tags }),
        sentPayloads,
        realRequest,
        realLog,
      }
    }

    function createSpan (name, metaChunkCount) {
      const value = 'x'.repeat(MAX_META_VALUE_LENGTH_TEST_OPTIMIZATION)
      const meta = {}
      for (let i = 0; i < metaChunkCount; i++) {
        meta[`k${i}`] = value
      }
      return {
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('1234abcd1234abcd'),
        name,
        resource: name,
        service: 'test-service',
        type: 'test',
        error: 0,
        meta,
        metrics: {},
        start: 123,
        duration: 456,
      }
    }

    it('splits oversized traces across requests so no payload sent to /api/v2/citestcycle exceeds 5 MiB', done => {
      const { realWriter, sentPayloads } = createRealWriter()

      assert.strictEqual(realWriter.append([createSpan('buffered-1.8m', 360)]), true)
      assert.strictEqual(realWriter.append([createSpan('incoming-3.5m', 710)]), true)
      assert.strictEqual(realWriter.append([createSpan('trailing-small', 1)]), true)

      realWriter.flush(() => {
        assert.strictEqual(sentPayloads.length, 3)
        for (const payload of sentPayloads) {
          assert.ok(Buffer.byteLength(payload) <= INTAKE_MAX_PAYLOAD_SIZE)
        }
        const names = sentPayloads.flatMap(payload =>
          msgpack.decode(payload, { useBigInt64: true }).events.map(event => event.content.name)
        )
        assert.deepStrictEqual(names, ['buffered-1.8m', 'incoming-3.5m', 'trailing-small'])
        done()
      })
    })

    it('drops payloads cleanly without throwing if late metadata pushes makePayload past 5 MiB', done => {
      const { realWriter, sentPayloads } = createRealWriter()

      realWriter.append([createSpan('buffered', 360)])
      realWriter.addMetadataTags({ '*': { late_meta: 'm'.repeat(3_600_000) } })

      realWriter.flush(() => {
        assert.strictEqual(sentPayloads.length, 0)
        assert.strictEqual(realWriter._encoder.count(), 0)
        done()
      })
    })
  })
})
