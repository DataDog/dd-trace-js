'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { describe, it, beforeEach } = require('mocha')
const msgpack = require('@msgpack/msgpack')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../../integration-tests/helpers')
require('../setup/core')
const id = require('../../src/id')
const { MAX_SIZE, OverflowError } = require('../../src/msgpack')

function randString (length) {
  return Array.from({ length }, () => {
    return String.fromCharCode(Math.floor(Math.random() * 256))
  }).join('')
}

/**
 * @param {string[]} keys
 * @returns {Record<string, number>}
 */
function metaFromKeys (keys) {
  const meta = Object.create(null)
  for (const key of keys) {
    meta[key] = 1
  }
  return meta
}

describe('encode', () => {
  let encoder
  let writer
  let logger
  let data
  let encodePayload
  let cacheStringPayloads
  let cacheLowReusePayload
  let disableCrossPayloadCache

  describe('without configuration', () => {
    beforeEach(() => {
      logger = {
        debug: sinon.stub(),
      }
      const getConfig = () => ({ DD_TRACE_NATIVE_SPAN_EVENTS: false })
      const { createAgentEncoder } = proxyquire('../../src/encode/0.4-cross-payload', {
        '../log': logger,
        '../config': getConfig,
        './0.4': proxyquire('../../src/encode/0.4', {
          '../log': logger,
          '../config': getConfig,
        }),
      })
      writer = { flush: sinon.spy() }
      disableCrossPayloadCache = sinon.spy()
      encoder = createAgentEncoder(writer, disableCrossPayloadCache)
      data = [{
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('1234abcd1234abcd'),
        name: 'test',
        resource: 'test-r',
        service: 'test-s',
        type: 'foo',
        error: 0,
        meta: {
          bar: 'baz',
        },
        metrics: {
          example: 1,
        },
        start: 123,
        duration: 456,
        links: [],
      }]
      encodePayload = () => {
        encoder.encode(data)
        return encoder.makePayload()
      }
      /**
       * @param {string[]} values
       * @param {number} payloadCount
       */
      cacheStringPayloads = (values, payloadCount) => {
        data[0].meta = metaFromKeys(values)
        data[0].metrics = Object.create(null)
        for (let payload = 0; payload < payloadCount; payload++) {
          encodePayload()
        }
      }
      /**
       * @param {string[]} retained
       * @param {string} missPrefix
       */
      cacheLowReusePayload = (retained, missPrefix) => {
        const keys = retained.slice()
        for (let miss = 0; miss < 32; miss++) {
          keys.push(`${missPrefix}-${miss}`)
        }
        data[0].meta = metaFromKeys(keys)
        data[0].metrics = Object.create(null)
        encodePayload()
      }
    })

    it('should encode to msgpack', () => {
      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]

      assert.ok(Array.isArray(trace), `Expected array, got ${inspect(trace)}`)
      assert.ok(trace[0] instanceof Object)
      assert.strictEqual(trace[0].trace_id.toString(16), data[0].trace_id.toString())
      assert.strictEqual(trace[0].span_id.toString(16), data[0].span_id.toString())
      assert.strictEqual(trace[0].parent_id.toString(16), data[0].parent_id.toString())
      assert.strictEqual(trace[0].start, 123)
      assert.strictEqual(trace[0].duration, 456)
      assert.strictEqual(trace[0].name, data[0].name)
      assert.deepStrictEqual(trace[0].meta, { bar: 'baz' })
      assert.deepStrictEqual(trace[0].metrics, { example: 1 })
    })

    it('should truncate long IDs', () => {
      data[0].trace_id = id('ffffffffffffffff1234abcd1234abcd')
      data[0].span_id = id('ffffffffffffffff1234abcd1234abcd')
      data[0].arent_id = id('ffffffffffffffff1234abcd1234abcd')

      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]

      assert.strictEqual(trace[0].trace_id.toString(16), '1234abcd1234abcd')
      assert.strictEqual(trace[0].span_id.toString(16), '1234abcd1234abcd')
      assert.strictEqual(trace[0].parent_id.toString(16), '1234abcd1234abcd')
    })

    it('should report its count', () => {
      assert.strictEqual(encoder.count(), 0)

      encoder.encode(data)

      assert.strictEqual(encoder.count(), 1)

      encoder.encode(data)

      assert.strictEqual(encoder.count(), 2)
    })

    it('should flush when the payload size limit is reached', function () {
      // Make 8mb of data
      for (let i = 0; i < 8 * 1024; i++) {
        data[0].meta[`foo${i}`] = randString(1024)
      }

      encoder.encode(data)

      sinon.assert.called(writer.flush)
    })

    it('should reset and log on ERR_MSGPACK_CHUNK_OVERFLOW instead of throwing', () => {
      logger.error = sinon.stub()
      // Queue a fine-shaped trace, then make the next encode hit the cap.
      // The cap path has to drop the queued payload too — emitting a partial
      // buffer afterwards would corrupt the wire because the per-trace
      // string-cache entries point at offsets in `_stringBytes` we just
      // discarded. The catch path routes through the virtual `reset()` so
      // subclasses (e.g. `AgentlessCiVisibilityEncoder`) can clear their
      // own per-payload counters; spying on `encoder.reset` pins that hook.
      encoder.encode(data)
      assert.strictEqual(encoder.count(), 1)

      const resetSpy = sinon.spy(encoder, 'reset')
      const originalReserve = encoder._traceBytes.reserve.bind(encoder._traceBytes)
      let triggered = false
      sinon.stub(encoder._traceBytes, 'reserve').callsFake(function (size) {
        if (triggered) return originalReserve(size)
        triggered = true
        throw new OverflowError(MAX_SIZE + 1)
      })

      encoder.encode(data)
      assert.strictEqual(encoder.count(), 0, 'encoder must reset, dropping the queued + in-flight traces')
      sinon.assert.calledOnce(resetSpy)
      sinon.assert.calledOnce(logger.error)
      const [message] = logger.error.firstCall.args
      assert.match(message, /chunk cap/)
    })

    it('should rethrow non-overflow encoder errors', () => {
      sinon.stub(encoder._traceBytes, 'reserve').throws(new Error('something else'))

      assert.throws(() => encoder.encode(data), /something else/)
    })

    it('should reset after making a payload', () => {
      encoder.encode(data)
      encoder.makePayload()

      const payload = encoder.makePayload()

      assert.strictEqual(encoder.count(), 0)
      assert.strictEqual(payload.length, 5)
      assert.strictEqual(payload[0], 0xdd)
      assert.strictEqual(payload[1], 0)
      assert.strictEqual(payload[2], 0)
      assert.strictEqual(payload[3], 0)
      assert.strictEqual(payload[4], 0)
    })

    it('should reuse encoded short strings across payloads without changing the wire', () => {
      const identity = 'stable-resource-across-payloads'
      const value = 'stable-value-across-payloads'
      data[0].resource = identity
      data[0].meta = { stable: value }
      const write = sinon.spy(encoder._stringBytes, 'write')
      const cacheString = sinon.spy(encoder, '_cacheString')
      const trace = new Array(50).fill(data[0])

      encoder.encode(trace)
      const first = encoder.makePayload()
      encoder.encode(trace)
      const second = encoder.makePayload()
      encoder.encode(trace)
      const third = encoder.makePayload()

      assert.deepStrictEqual(second, first)
      assert.deepStrictEqual(third, first)
      assert.strictEqual(write.withArgs(identity).callCount, 2)
      assert.strictEqual(write.withArgs(value).callCount, 3)
      assert.strictEqual(cacheString.withArgs(identity).callCount, 3)
    })

    it('should not probe retained strings for dynamic values', () => {
      const identity = 'stable-resource-used-as-dynamic-value'
      const write = sinon.spy(encoder._stringBytes, 'write')
      data[0].resource = identity

      encodePayload()
      encodePayload()
      encodePayload()
      data[0].resource = 'different-resource'
      data[0].meta = { dynamic: identity }
      encodePayload()

      assert.strictEqual(write.withArgs(identity).callCount, 3)
    })

    it('should not retain encoded strings across buffered payloads', () => {
      const getConfig = () => ({ DD_TRACE_NATIVE_SPAN_EVENTS: false })
      const { AgentEncoder } = proxyquire('../../src/encode/0.4', {
        '../log': logger,
        '../config': getConfig,
      })
      const bufferedEncoder = new AgentEncoder(writer)
      const value = 'stable-resource-across-buffered-payloads'
      data[0].resource = value
      const write = sinon.spy(bufferedEncoder._stringBytes, 'write')

      bufferedEncoder.encode(data)
      const first = bufferedEncoder.makePayload()
      bufferedEncoder.encode(data)
      const second = bufferedEncoder.makePayload()
      bufferedEncoder.encode(data)
      const third = bufferedEncoder.makePayload()

      assert.deepStrictEqual(second, first)
      assert.deepStrictEqual(third, first)
      assert.strictEqual(write.withArgs(value).callCount, 3)
    })

    it('should only promote strings repeated in consecutive payloads', () => {
      const value = 'non-consecutive-value'
      const write = sinon.spy(encoder._stringBytes, 'write')

      data[0].resource = value
      encodePayload()
      data[0].resource = 'intervening-value'
      encodePayload()
      data[0].resource = value
      encodePayload()
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(value).callCount, 3)
    })

    it('should bound cross-payload entries by their encoded UTF-8 byte length', () => {
      const accepted = 'a'.repeat(251)
      const rejected = 'é'.repeat(126)
      const write = sinon.spy(encoder._stringBytes, 'write')

      for (let payload = 0; payload < 3; payload++) {
        data[0].meta = metaFromKeys([accepted, rejected])
        encodePayload()
      }

      assert.strictEqual(write.withArgs(accepted).callCount, 2)
      assert.strictEqual(write.withArgs(rejected).callCount, 3)
    })

    it('should retain at most 256 encoded strings across payloads', () => {
      const accepted = []
      for (let i = 0; i < 252; i++) {
        accepted.push(`retained-${i}`)
      }
      const rejected = 'retained-253'
      const write = sinon.spy(encoder._stringBytes, 'write')

      data[0].meta = metaFromKeys([...accepted, rejected])
      encodePayload()
      encodePayload()
      data[0].meta = metaFromKeys([accepted[251], rejected])
      encodePayload()

      assert.strictEqual(write.withArgs(accepted[251]).callCount, 2)
      assert.strictEqual(write.withArgs(rejected).callCount, 3)
    })

    it('should track at most 512 cross-payload candidates', () => {
      const candidates = []
      for (let i = 0; i < 509; i++) {
        candidates.push(`candidate-${i}`)
      }
      const write = sinon.spy(encoder._stringBytes, 'write')

      data[0].meta = metaFromKeys(candidates)
      encodePayload()
      data[0].meta = metaFromKeys([candidates[507], candidates[508]])
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(candidates[507]).callCount, 2)
      assert.strictEqual(write.withArgs(candidates[508]).callCount, 3)
    })

    it('should not let long strings consume cross-payload candidate entries', () => {
      const candidates = []
      for (let index = 0; index < 509; index++) {
        candidates.push(`${index}-${'a'.repeat(257)}`)
      }
      const accepted = 'candidate-after-long-strings'
      const write = sinon.spy(encoder._stringBytes, 'write')

      data[0].meta = metaFromKeys([...candidates, accepted])
      encodePayload()
      data[0].meta = metaFromKeys([accepted])
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(accepted).callCount, 2)
    })

    it('should stop learning cross-payload strings after 8 payloads', () => {
      const accepted = 'learned-in-payload-8'
      const rejected = 'first-seen-in-payload-8'
      const write = sinon.spy(encoder._stringBytes, 'write')

      for (let payload = 1; payload < 7; payload++) {
        data[0].resource = `filler-${payload}`
        encodePayload()
      }
      data[0].resource = accepted
      encodePayload()
      data[0].name = rejected
      encodePayload()
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(accepted).callCount, 2)
      assert.strictEqual(write.withArgs(rejected).callCount, 3)
    })

    it('should relearn after 32 misses with fewer than 32 hits', () => {
      const retained = []
      for (let index = 0; index < 27; index++) {
        retained.push(`insufficient-retained-${index}`)
      }
      const write = sinon.spy(encoder._stringBytes, 'write')

      cacheStringPayloads(retained, 10)

      const keys = retained.slice()
      for (let miss = 0; miss < 31; miss++) {
        keys.push(`first-miss-${miss}`)
      }
      data[0].meta = metaFromKeys(keys)
      encodePayload()

      cacheLowReusePayload(retained, 'second-miss')
      data[0].meta = metaFromKeys([retained[26]])
      encodePayload()

      assert.strictEqual(write.withArgs(retained[26]).callCount, 3)
    })

    it('should relearn after a low-cardinality payload stops using the cache', () => {
      const retained = 'retained-before-low-cardinality-payload'
      const write = sinon.spy(encoder._stringBytes, 'write')

      cacheStringPayloads([retained], 8)
      data[0].type = 'new-type'
      data[0].name = 'new-name'
      data[0].resource = 'new-resource'
      data[0].service = 'new-service'
      data[0].meta = metaFromKeys(['new-key'])
      encodePayload()
      data[0].meta = metaFromKeys([retained])
      encodePayload()

      assert.strictEqual(write.withArgs(retained).callCount, 3)
    })

    it('should disable cross-payload caching after two low-reuse payloads', () => {
      const retained = []
      for (let index = 0; index < 27; index++) {
        retained.push(`disabled-retained-${index}`)
      }
      const value = 'stable-after-two-low-reuse-payloads'
      const write = sinon.spy(encoder._stringBytes, 'write')

      cacheStringPayloads(retained, 8)
      cacheLowReusePayload(retained, 'first-low-reuse-miss')
      cacheStringPayloads(retained, 8)
      cacheLowReusePayload(retained, 'second-low-reuse-miss')

      data[0].meta = metaFromKeys([value])
      encodePayload()
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(value).callCount, 3)
      sinon.assert.calledOnce(disableCrossPayloadCache)
    })

    it('should disable cross-payload caching when no strings repeat during learning', () => {
      const value = 'stable-after-fully-unique-learning'
      const write = sinon.spy(encoder._stringBytes, 'write')
      let sequence = 0
      const encodeUniquePayload = () => {
        const keys = []
        for (let key = 0; key < 32; key++) {
          keys.push(`unique-key-${sequence}-${key}`)
        }
        data[0].type = `unique-type-${sequence}`
        data[0].name = `unique-name-${sequence}`
        data[0].resource = `unique-resource-${sequence}`
        data[0].service = `unique-service-${sequence}`
        data[0].meta = metaFromKeys(keys)
        data[0].metrics = Object.create(null)
        sequence++
        encodePayload()
      }

      for (let payload = 0; payload < 9; payload++) {
        encodeUniquePayload()
      }
      for (let payload = 0; payload < 8; payload++) {
        encodeUniquePayload()
      }

      data[0].resource = value
      encodePayload()
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(value).callCount, 3)
      sinon.assert.calledOnce(disableCrossPayloadCache)
    })

    it('should keep cross-payload caching after 32 misses with 32 hits', () => {
      const retained = []
      for (let index = 0; index < 28; index++) {
        retained.push(`useful-retained-${index}`)
      }
      const write = sinon.spy(encoder._stringBytes, 'write')

      cacheStringPayloads(retained, 8)

      cacheLowReusePayload(retained, 'useful-miss')
      data[0].meta = metaFromKeys([retained[27]])
      encodePayload()

      assert.strictEqual(write.withArgs(retained[27]).callCount, 2)
    })

    it('should clear a low-reuse strike after a useful payload', () => {
      const retained = []
      for (let index = 0; index < 27; index++) {
        retained.push(`recovered-retained-${index}`)
      }
      const value = 'stable-after-low-reuse-recovery'
      const write = sinon.spy(encoder._stringBytes, 'write')

      cacheStringPayloads(retained, 8)
      cacheLowReusePayload(retained, 'first-recovery-miss')
      cacheStringPayloads(retained, 8)
      data[0].meta = metaFromKeys([retained[0]])
      encodePayload()
      cacheLowReusePayload(retained, 'second-recovery-miss')

      data[0].meta = metaFromKeys([value])
      encodePayload()
      encodePayload()
      encodePayload()

      assert.strictEqual(write.withArgs(value).callCount, 2)
    })

    it('should cache special object keys safely across payloads', () => {
      const write = sinon.spy(encoder._stringBytes, 'write')

      for (let payload = 0; payload < 3; payload++) {
        data[0].meta = metaFromKeys(['__proto__', 'constructor'])
        encodePayload()
      }

      assert.strictEqual(write.withArgs('__proto__').callCount, 2)
      assert.strictEqual(write.withArgs('constructor').callCount, 2)
    })

    it('should log adding an encoded trace to the buffer if enabled', () => {
      const debugConfig = () => ({ DD_TRACE_NATIVE_SPAN_EVENTS: false, DD_TRACE_ENCODING_DEBUG: true })
      const { AgentEncoder } = proxyquire('../../src/encode/0.4', {
        '../log': logger,
        '../config': debugConfig,
      })
      const debugEncoder = new AgentEncoder(writer)
      debugEncoder.encode(data)

      const [formatter, ...args] = logger.debug.firstCall.args
      const message = formatter(...args)

      assert.match(message, /^Adding encoded trace to buffer:(\s[a-f\d]{2})+$/)
    })

    it('should not log adding an encoded trace to the buffer by default', () => {
      encoder.encode(data)

      sinon.assert.notCalled(logger.debug)
    })

    it('should work when the buffer is resized', function () {
      // big enough to trigger a resize
      const dataToEncode = Array(15000).fill({
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('1234abcd1234abcd'),
        name: 'bigger name than expected',
        resource: 'test-r',
        service: 'test-s',
        type: 'foo',
        error: 0,
        meta: {
          bar: 'baz',
        },
        metrics: {
          example: 1,
          moreExample: 2,
        },
        start: 123,
        duration: 456,
      })
      encoder.encode(dataToEncode)

      const buffer = encoder.makePayload()
      const [decodedPayload] = msgpack.decode(buffer, { useBigInt64: true })
      decodedPayload.forEach(decodedData => {
        assertObjectContains(decodedData, {
          name: 'bigger name than expected',
          resource: 'test-r',
          service: 'test-s',
          type: 'foo',
          error: 0,
        })
        assert.strictEqual(decodedData.start, 123)
        assert.strictEqual(decodedData.duration, 456)
        assert.deepStrictEqual(decodedData.meta, {
          bar: 'baz',
        })
        assert.deepStrictEqual(decodedData.metrics, {
          example: 1,
          moreExample: 2,
        })
        assert.strictEqual(decodedData.trace_id.toString(16), '1234abcd1234abcd')
        assert.strictEqual(decodedData.span_id.toString(16), '1234abcd1234abcd')
        assert.strictEqual(decodedData.parent_id.toString(16), '1234abcd1234abcd')
      })
    })

    it('should not pin previous _stringBytes buffers in the cache after a resize', () => {
      // Force enough unique strings to overflow the 1 MiB initial chunk so
      // _stringBytes resizes mid-encode. Probes _stringMap to make sure no
      // entry is left pointing at a now-orphaned ArrayBuffer; the public
      // surface does not expose this retention directly.
      const longSuffix = 'x'.repeat(80)
      const retainedStrings = new Set([
        '',
        'name',
        'resource',
        'service',
        'foo',
        `k_0_${longSuffix}`,
        `v_0_${longSuffix}`,
      ])
      const dataToEncode = []
      for (let i = 0; i < 30000; i++) {
        dataToEncode.push({
          trace_id: id('1234abcd1234abcd'),
          span_id: id('1234abcd1234abcd'),
          parent_id: id('1234abcd1234abcd'),
          name: 'name',
          resource: 'resource',
          service: 'service',
          type: 'foo',
          error: 0,
          meta: { [`k_${i}_${longSuffix}`]: `v_${i}_${longSuffix}` },
          metrics: {},
          start: 0,
          duration: 1,
        })
      }
      encoder.encode([dataToEncode[0]])
      encoder.makePayload()
      encoder.encode([dataToEncode[0]])
      encoder.makePayload()
      const initialBuffer = encoder._stringBytes.buffer

      encoder.encode(dataToEncode)

      const finalBuffer = encoder._stringBytes.buffer
      assert.notStrictEqual(initialBuffer, finalBuffer, '_stringBytes must have resized for this test to be meaningful')
      let staleEntries = 0
      for (const key of Object.keys(encoder._stringMap)) {
        const buffer = encoder._stringMap[key].buffer
        if (retainedStrings.has(key)) {
          if (buffer === initialBuffer.buffer) staleEntries++
        } else if (buffer !== finalBuffer.buffer) {
          staleEntries++
        }
      }
      assert.strictEqual(staleEntries, 0)
    })

    it('should encode span events within tags as a fallback to encoding as a top level field', () => {
      // Events arrive raw: the encoder derives time_unix_nano = round(startTime * 1e6).
      const topLevelEvents = [
        { name: 'Something went so wrong', startTime: 1 },
        {
          name: 'I can sing!!! acbdefggnmdfsdv k 2e2ev;!|=xxx',
          startTime: 1633023102,
          attributes: { emotion: 'happy', rating: 9.8, other: [1, 9.5, 1], idol: false },
        },
      ]

      const encodedLink = '[{"name":"Something went so wrong","time_unix_nano":1000000},' +
      '{"name":"I can sing!!! acbdefggnmdfsdv k 2e2ev;!|=xxx","time_unix_nano":1633023102000000,' +
      '"attributes":{"emotion":"happy","rating":9.8,"other":[1,9.5,1],"idol":false}}]'

      data[0].span_events = topLevelEvents

      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]
      assert.deepStrictEqual(trace[0].meta.events, encodedLink)
    })

    it('should serialize epoch millisecond timestamps in meta.events fallback', () => {
      data[0].span_events = [
        { name: 'epoch-ms', startTime: 1797969181280 },
        { name: 'epoch-ms-odd', startTime: 1797969181281 },
        { name: 'epoch-sub-ms', startTime: 1797969181280.5 },
      ]

      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const expected =
        '[{"name":"epoch-ms","time_unix_nano":1797969181280000000},' +
        '{"name":"epoch-ms-odd","time_unix_nano":1797969181281000000},' +
        '{"name":"epoch-sub-ms","time_unix_nano":1797969181280500000}]'
      assert.strictEqual(decoded[0][0].meta.events, expected)
    })

    it('should encode span events whose name is not a string without throwing', () => {
      // `addEvent` does not type-check `name`. The legacy stringifier must
      // tolerate the same inputs `JSON.stringify` did before the rewrite.
      const events = [
        { name: undefined, startTime: 1 },
        { name: null, startTime: 2, attributes: { ok: true } },
        { name: 42, startTime: 3 },
        { name: true, startTime: 4 },
        { name: ['array', 'name'], startTime: 5 },
        { name: { nested: 'object' }, startTime: 6 },
        { name: Symbol('event'), startTime: 7 },
        { name: 'plain', startTime: 8 },
      ]

      // The wire shape uses time_unix_nano = round(startTime * 1e6) and drops
      // undefined attributes, matching the old formatter output.
      const expected = JSON.stringify([
        { name: undefined, time_unix_nano: 1000000 },
        { name: null, time_unix_nano: 2000000, attributes: { ok: true } },
        { name: 42, time_unix_nano: 3000000 },
        { name: true, time_unix_nano: 4000000 },
        { name: ['array', 'name'], time_unix_nano: 5000000 },
        { name: { nested: 'object' }, time_unix_nano: 6000000 },
        { name: Symbol('event'), time_unix_nano: 7000000 },
        { name: 'plain', time_unix_nano: 8000000 },
      ])

      data[0].span_events = events

      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      assert.strictEqual(decoded[0][0].meta.events, expected)
    })

    it('should encode spanLinks', () => {
      const traceIdHigh = id('10')
      const traceId = id('1234abcd1234abcd')
      const rootTid = traceIdHigh.toString(16).padStart(16, '0')
      const rootT64 = traceId.toString(16).padStart(16, '0')
      const traceIdVal = `${rootTid}${rootT64}`

      const encodedLink = `[{"trace_id":"${traceIdVal}","span_id":"1234abcd1234abcd",` +
      '"attributes":{"foo":"bar"},"tracestate":"dd=s:-1;o:foo;t.dm:-4;t.usr.id:bar","flags":1}]'

      data[0].meta['_dd.span_links'] = encodedLink

      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]
      assert.ok(Array.isArray(trace), `Expected array, got ${inspect(trace)}`)
      assert.ok(trace[0] instanceof Object)
      assert.strictEqual(trace[0].trace_id.toString(16), data[0].trace_id.toString())
      assert.strictEqual(trace[0].span_id.toString(16), data[0].span_id.toString())
      assert.strictEqual(trace[0].parent_id.toString(16), data[0].parent_id.toString())
      assert.strictEqual(trace[0].start, 123)
      assert.strictEqual(trace[0].duration, 456)
      assert.strictEqual(trace[0].name, data[0].name)
      assert.deepStrictEqual(trace[0].meta, { bar: 'baz', '_dd.span_links': encodedLink })
      assert.deepStrictEqual(trace[0].metrics, { example: 1 })
    })

    it('should encode spanLinks with just span and trace id', () => {
      const traceId = '00000000000000001234abcd1234abcd'
      const spanId = '1234abcd1234abcd'
      const encodedLink = `[{"trace_id":"${traceId}","span_id":"${spanId}"}]`
      data[0].meta['_dd.span_links'] = encodedLink
      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]
      assert.ok(Array.isArray(trace), `Expected array, got ${inspect(trace)}`)
      assert.ok(trace[0] instanceof Object)
      assert.strictEqual(trace[0].trace_id.toString(16), data[0].trace_id.toString())
      assert.strictEqual(trace[0].span_id.toString(16), data[0].span_id.toString())
      assert.strictEqual(trace[0].parent_id.toString(16), data[0].parent_id.toString())
      assert.strictEqual(trace[0].start, 123)
      assert.strictEqual(trace[0].duration, 456)
      assert.strictEqual(trace[0].name, data[0].name)
      assert.deepStrictEqual(trace[0].meta, { bar: 'baz', '_dd.span_links': encodedLink })
      assert.deepStrictEqual(trace[0].metrics, { example: 1 })
    })

    it('emits error: 1 via the fallback when start does not fit u64', () => {
      // The fused per-span block only fires for the steady-state shape
      // (`error: 0/1` AND a nanosecond `start` ≥ 2³²). Synthetic test
      // inputs with small starts fall back to the per-field emit chain;
      // pin both the `error === 1` arm and the `error: 0` arm in one
      // place so a future refactor can't drop either silently.
      data[0].error = 1

      encoder.encode(data)

      const trace = msgpack.decode(encoder.makePayload(), { useBigInt64: true })[0]
      assert.strictEqual(trace[0].error, 1)
      assert.strictEqual(trace[0].start, 123)
      assert.strictEqual(trace[0].duration, 456)
    })

    it('emits unusual error flags via writeIntOrFloat in the fallback', () => {
      // OTel-bridge spans and a handful of plugins push non-binary error
      // values. The pre-fused `[KEY_ERROR, 0x00/0x01]` constants would
      // miscode them; the fallback routes through `writeIntOrFloat` so
      // each value picks the shortest msgpack encoding.
      data[0].error = 42

      encoder.encode(data)

      const trace = msgpack.decode(encoder.makePayload(), { useBigInt64: true })[0]
      assert.strictEqual(trace[0].error, 42)
    })

    describe('meta_struct', () => {
      it('preserves booleans in scalar values, objects, and nested mixed arrays', () => {
        const metaStruct = {
          enabled: true,
          disabled: false,
          flags: [true, false, true, false],
          nested: {
            enabled: true,
            disabled: false,
            values: ['before', true, 0, false, [false, true], { flags: [true, false] }, 'after'],
          },
        }
        data[0].meta_struct = metaStruct

        encoder.encode(data)

        const [[span]] = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
        for (const [key, value] of Object.entries(metaStruct)) {
          assert.deepStrictEqual(msgpack.decode(span.meta_struct[key]), value)
        }
      })

      it('continues to omit null and undefined entries while preserving array booleans', () => {
        data[0].meta_struct = {
          nested: { optional: null, missing: undefined, flags: [true, null, false, undefined] },
        }

        encoder.encode(data)

        const [[span]] = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
        assert.deepStrictEqual(msgpack.decode(span.meta_struct.nested), { flags: [true, false] })
      })

      it('should encode meta_struct with simple key value object', () => {
        const metaStruct = {
          foo: 'bar',
          baz: 123,
        }
        data[0].meta_struct = metaStruct
        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]

        assert.strictEqual(msgpack.decode(trace[0].meta_struct.foo), metaStruct.foo)
        assert.strictEqual(msgpack.decode(trace[0].meta_struct.baz), metaStruct.baz)
      })

      it('should ignore array in meta_struct', () => {
        const metaStruct = ['one', 2, 'three', 4, 5, 'six']
        data[0].meta_struct = metaStruct
        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]
        assert.deepStrictEqual(trace[0].meta_struct, {})
      })

      it('should encode meta_struct with empty object and array', () => {
        const metaStruct = {
          foo: {},
          bar: [],
        }
        data[0].meta_struct = metaStruct
        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct.foo), metaStruct.foo)
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct.bar), metaStruct.bar)
      })

      it('should encode meta_struct with possible real use case', () => {
        const metaStruct = {
          '_dd.stack': {
            exploit: [
              {
                type: 'test',
                language: 'nodejs',
                id: 'someuuid',
                message: 'Threat detected',
                frames: [
                  {
                    id: 0,
                    file: 'test.js',
                    line: 1,
                    column: 31,
                    function: 'test',
                  },
                  {
                    id: 1,
                    file: 'test2.js',
                    line: 54,
                    column: 77,
                    function: 'test',
                  },
                  {
                    id: 2,
                    file: 'test.js',
                    line: 1245,
                    column: 41,
                    function: 'test',
                  },
                  {
                    id: 3,
                    file: 'test3.js',
                    line: 2024,
                    column: 32,
                    function: 'test',
                  },
                ],
              },
            ],
          },
        }
        data[0].meta_struct = metaStruct

        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct['_dd.stack']), metaStruct['_dd.stack'])
      })

      it('should encode meta_struct ignoring circular references in objects', () => {
        const circular = {
          bar: 'baz',
          deeper: {
            foo: 'bar',
          },
        }
        circular.deeper.circular = circular
        const metaStruct = {
          foo: circular,
        }
        data[0].meta_struct = metaStruct

        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]

        const expectedMetaStruct = {
          foo: {
            bar: 'baz',
            deeper: {
              foo: 'bar',
            },
          },
        }
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct.foo), expectedMetaStruct.foo)
      })

      it('should encode meta_struct ignoring circular references in arrays', () => {
        const circular = [{
          bar: 'baz',
        }]
        circular.push(circular)
        const metaStruct = {
          foo: circular,
        }
        data[0].meta_struct = metaStruct

        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]

        const expectedMetaStruct = {
          foo: [{
            bar: 'baz',
          }],
        }
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct.foo), expectedMetaStruct.foo)
      })

      it('should encode meta_struct ignoring undefined properties', () => {
        const metaStruct = {
          foo: 'bar',
          undefinedProperty: undefined,
        }
        data[0].meta_struct = metaStruct

        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]

        const expectedMetaStruct = {
          foo: 'bar',
        }
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct.foo), expectedMetaStruct.foo)
        assert.strictEqual(trace[0].meta_struct.undefinedProperty, undefined)
      })

      it('should encode meta_struct ignoring null properties', () => {
        const metaStruct = {
          foo: 'bar',
          nullProperty: null,
        }
        data[0].meta_struct = metaStruct

        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]

        const expectedMetaStruct = {
          foo: 'bar',
        }
        assert.deepStrictEqual(msgpack.decode(trace[0].meta_struct.foo), expectedMetaStruct.foo)
        assert.strictEqual(trace[0].meta_struct.nullProperty, undefined)
      })

      it('should not encode null meta_struct', () => {
        data[0].meta_struct = null

        encoder.encode(data)

        const buffer = encoder.makePayload()

        const decoded = msgpack.decode(buffer, { useBigInt64: true })
        const trace = decoded[0]

        assert.strictEqual(trace[0].meta_struct, undefined)
      })
    })
  })

  describe('with configuration', () => {
    let logger

    beforeEach(() => {
      // Create a sinon spy for log.debug
      logger = {
        debug: sinon.spy(),
      }

      const getConfig = () => ({ DD_TRACE_NATIVE_SPAN_EVENTS: true })
      const { AgentEncoder } = proxyquire('../../src/encode/0.4', {
        '../log': logger,
        '../config': getConfig,
      })
      writer = { flush: sinon.spy() }
      encoder = new AgentEncoder(writer)
    })

    it('should encode span events as a top-level field when the agent version supports this', () => {
      // Raw events carry startTime; the encoder derives time_unix_nano = round(startTime * 1e6).
      const topLevelEvents = [
        { name: 'Something went so wrong', startTime: 1 },
        {
          name: 'I can sing!!! acbdefggnmdfsdv k 2e2ev;!|=xxx',
          startTime: 1633023102,
          attributes: { emotion: 'happy', happiness: 10, rating: 9.8, other: ['hi', false, 1, 1.2], idol: false },
        },
      ]

      data[0].span_events = topLevelEvents

      encoder.encode(data)

      const buffer = encoder.makePayload()

      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]

      const formattedTopLevelEvent = [
        { name: 'Something went so wrong', time_unix_nano: 1000000 },
        {
          name: 'I can sing!!! acbdefggnmdfsdv k 2e2ev;!|=xxx',
          time_unix_nano: 1633023102000000n,
          attributes: {
            emotion: { type: 0, string_value: 'happy' },
            idol: { type: 1, bool_value: false },
            happiness: { type: 2, int_value: 10 },
            rating: { type: 3, double_value: 9.8 },
            other: {
              type: 4,
              array_value: {
                values: [
                  { type: 0, string_value: 'hi' },
                  { type: 1, bool_value: false },
                  { type: 2, int_value: 1 },
                  { type: 3, double_value: 1.2 },
                ],
              },
            },
          },
        },
      ]

      assert.deepStrictEqual(trace[0].span_events, formattedTopLevelEvent)
    })

    it('should encode span events as a top-level field when agent supports it ' +
      'but skips encoding unsupported field types', () => {
      const topLevelEvents = [
        {
          name: 'I can sing!!! acbdefggnmdfsdv k 2e2ev;!|=xxx',
          startTime: 1633023102,
          attributes: { emotion: { unsupportedNestedObject: 'happiness' }, array: [['nested_array']] },
        },
        {
          name: 'I can sing!!!',
          startTime: 1633023102,
          attributes: { emotion: { unsupportedNestedObject: 'happiness' }, array: [['nested_array'], 'valid_value'] },
        },
      ]

      data[0].span_events = topLevelEvents

      encoder.encode(data)

      const buffer = encoder.makePayload()

      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]

      const formattedTopLevelEvent = [
        {
          name: 'I can sing!!! acbdefggnmdfsdv k 2e2ev;!|=xxx',
          time_unix_nano: 1633023102000000n,
        },
        {
          name: 'I can sing!!!',
          time_unix_nano: 1633023102000000n,
          attributes: { array: { type: 4, array_value: { values: [{ type: 0, string_value: 'valid_value' }] } } },
        },
      ]

      assert.deepStrictEqual(trace[0].span_events, formattedTopLevelEvent)
    })

    it('should call log.debug only once for the same unsupported key', () => {
      const topLevelEvents = [
        {
          name: 'Event 1',
          startTime: 1,
          attributes: { unsupported_key: { some: 'object' }, other_key: 'valid' },
        },
        {
          name: 'Event 2',
          startTime: 2,
          attributes: { unsupported_key: { another: 'object' } },
        },
        {
          name: 'Event 3',
          startTime: 3,
          attributes: { unsupported_key: { yet: 'another object' } },
        },
        {
          name: 'Event 4',
          startTime: 4,
          attributes: { unsupported_key: { different: 'structure' } },
        },
      ]

      data[0].span_events = topLevelEvents

      encoder.encode(data)

      sinon.assert.calledOnce(logger.debug)
      sinon.assert.calledWith(
        logger.debug,
        sinon.match(/Encountered unsupported data type for span event v0\.4 encoding, key: %s/),
        'unsupported_key'
      )
    })

    it('should call log.debug once per unique unsupported key', () => {
      const topLevelEvents = [
        {
          name: 'Event 1',
          startTime: 1,
          attributes: { unsupported_key1: { some: 'object' }, unsupported_key2: { another: 'object' } },
        },
        {
          name: 'Event 2',
          startTime: 2,
          attributes: { unsupported_key1: { different: 'structure' }, unsupported_key3: { more: 'objects' } },
        },
        {
          name: 'Event 3',
          startTime: 3,
          attributes: { unsupported_key2: { yet: 'another object' }, unsupported_key3: { extra: 'data' } },
        },
      ]

      data[0].span_events = topLevelEvents

      encoder.encode(data)

      assert.strictEqual(logger.debug.callCount, 3)
      assert.strictEqual(logger.debug.getCall(0).args[1], 'unsupported_key1')
      assert.strictEqual(logger.debug.getCall(1).args[1], 'unsupported_key2')
      assert.strictEqual(logger.debug.getCall(2).args[1], 'unsupported_key3')
    })

    it('should skip events whose name is not a string without throwing', () => {
      // `addEvent` and the OTel bridge do not type-check `name`. The native
      // path used to hand `name` straight to `_encodeString`, which throws
      // for `Symbol` / `null` / non-coercible values via `Buffer.byteLength`
      // and would have aborted the entire trace. Bad entries are dropped
      // silently; the rest of the trace must still encode.
      const topLevelEvents = [
        { name: null, startTime: 1, attributes: { ok: true } },
        { name: 42, startTime: 2 },
        { name: Symbol('event'), startTime: 3 },
        { name: undefined, startTime: 4 },
        { name: 'kept', startTime: 5, attributes: { mood: 'happy' } },
      ]

      data[0].span_events = topLevelEvents

      encoder.encode(data)

      const buffer = encoder.makePayload()
      const decoded = msgpack.decode(buffer, { useBigInt64: true })
      const trace = decoded[0]

      assert.deepStrictEqual(trace[0].span_events, [
        {
          name: 'kept',
          time_unix_nano: 5000000,
          attributes: { mood: { type: 0, string_value: 'happy' } },
        },
      ])
    })

    describe('time_unix_nano msgpack wire encoding', () => {
      // fixstr(14) + 'time_unix_nano' — unique in the encoded span payload so
      // the byte immediately following it is the value's msgpack type prefix.
      const EVENT_TIME_KEY_BYTES = Buffer.concat([
        Buffer.from([0xA0 | Buffer.byteLength('time_unix_nano')]),
        Buffer.from('time_unix_nano', 'utf8'),
      ])

      /**
       * @param {unknown} startTime
       */
      function encodeEventTime (startTime) {
        data[0].span_events = [{ name: 'span.event', startTime }]
        encoder.encode(data)
        const buffer = encoder.makePayload()
        const keyOffset = buffer.indexOf(EVENT_TIME_KEY_BYTES)
        assert.notStrictEqual(keyOffset, -1, 'time_unix_nano key not found in payload')
        const prefix = buffer[keyOffset + EVENT_TIME_KEY_BYTES.length]
        const decoded = msgpack.decode(buffer, { useBigInt64: true })[0][0].span_events[0].time_unix_nano
        return { prefix, decoded }
      }

      const wireCases = [
        // Real-world Date.now() timestamps (> Number.MAX_SAFE_INTEGER in ns):
        // must encode as msgpack uint64 (0xCF), never float64 (0xCB), and avoid
        // float64 * 1e6 rounding loss (1797969181281 * 1e6 rounds to ...999936).
        {
          label: 'Date.now() epoch ms as exact uint64',
          startTime: 1797969181280,
          prefix: 0xCF,
          expected: 1797969181280000000n,
        },
        {
          label: 'Date.now() epoch ms without float64 rounding loss',
          startTime: 1797969181281,
          prefix: 0xCF,
          expected: 1797969181281000000n,
        },
        {
          label: 'sub-millisecond epoch timestamp as exact uint64',
          startTime: 1797969181280.5,
          prefix: 0xCF,
          expected: 1797969181280500000n,
        },
        {
          label: 'OTel hrTime-derived ms timestamp without float64 rounding loss',
          startTime: 1700000000 * 1e3 + 10_000_000 / 1e6,
          prefix: 0xCF,
          expected: 1700000000010000000n,
        },
        // Compact unsigned integer boundaries:
        { label: '0 as positive fixint', startTime: 0, prefix: 0x00, expected: 0 },
        { label: '127 ns (last positive fixint)', startTime: 0.000127, prefix: 0x7F, expected: 127 },
        { label: '128 ns (first uint8)', startTime: 0.000128, prefix: 0xCC, expected: 128 },
        { label: '0xFFFFFFFF ns (last uint32)', startTime: 4294.967295, prefix: 0xCE, expected: 0xFF_FF_FF_FF },
        { label: '0x100000000 ns (first uint64)', startTime: 4294.967296, prefix: 0xCF, expected: 0x1_00_00_00_00n },
        {
          label: 'max representable ms before 2^64 ns',
          startTime: 18446744073709,
          prefix: 0xCF,
          expected: 18446744073709000000n,
        },
        {
          label: 'overflow above 2^64 ns clamped to max uint64',
          startTime: 18446744073710,
          prefix: 0xCF,
          expected: 0xFF_FF_FF_FF_FF_FF_FF_FFn,
        },
        // Defensive non-positive / non-finite timestamps: never emit float64 or signed int.
        { label: 'negative startTime clamped to 0', startTime: -5, prefix: 0x00, expected: 0 },
        { label: 'NaN startTime clamped to 0', startTime: Number.NaN, prefix: 0x00, expected: 0 },
        { label: 'Infinity startTime clamped to 0', startTime: Number.POSITIVE_INFINITY, prefix: 0x00, expected: 0 },
        { label: '-Infinity startTime clamped to 0', startTime: Number.NEGATIVE_INFINITY, prefix: 0x00, expected: 0 },
        { label: 'undefined startTime clamped to 0', startTime: undefined, prefix: 0x00, expected: 0 },
      ]

      for (const testCase of wireCases) {
        it(`encodes ${testCase.label}`, () => {
          const { prefix, decoded } = encodeEventTime(testCase.startTime)
          assert.strictEqual(prefix, testCase.prefix)
          assert.strictEqual(decoded, testCase.expected)
        })
      }
    })
  })
})
