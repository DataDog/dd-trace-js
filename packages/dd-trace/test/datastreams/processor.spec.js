'use strict'

const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { hostname } = require('node:os')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../setup/core')
const { setHttpServerCheckpoint } = require('../../src/datastreams/http')
const { DsmPathwayCodec } = require('../../src/datastreams/pathway')
const { PATHWAY_FIELD_BYTES } = require('../../src/datastreams/size')
const { LogCollapsingLowestDenseDDSketch } = require('../../../../vendor/dist/@datadog/sketches-js')
const propagationHash = require('../../src/propagation-hash')
const telemetryMetrics = require('../../src/telemetry/metrics')

const HIGH_ACCURACY_DISTRIBUTION = 0.0075

const pkg = require('../../../../package.json')
const DEFAULT_TIMESTAMP = Number(new Date('2023-04-20T16:20:00.000Z'))
const DEFAULT_LATENCY = 100000000
const DEFAULT_PARENT_HASH = Buffer.from('e858292fd15a41e4', 'hex')
const ANOTHER_PARENT_HASH = Buffer.from('e858292fd15a4100', 'hex')
const DEFAULT_CURRENT_HASH = Buffer.from('e858212fd11a41e5', 'hex')
const ANOTHER_CURRENT_HASH = Buffer.from('e851212fd11a21e9', 'hex')

const writer = {
  flush: sinon.stub(),
}
const DataStreamsWriter = sinon.stub().returns(writer)
const {
  CheckpointRegistry,
  StatsPoint,
  Backlog,
  StatsBucket,
  TimeBuckets,
  DataStreamsProcessor,
  getHeadersSize,
  getMessageSize,
  getSizeOrZero,
} = proxyquire('../../src/datastreams/processor', {
  './writer': { DataStreamsWriter },
})

const mockCheckpoint = {
  currentTimestamp: DEFAULT_TIMESTAMP,
  hash: DEFAULT_CURRENT_HASH,
  parentHash: DEFAULT_PARENT_HASH,
  edgeTags: ['service:service-name', 'env:env-name', 'topic:test-topic'],
  edgeLatencyNs: DEFAULT_LATENCY,
  pathwayLatencyNs: DEFAULT_LATENCY,
  payloadSize: 100,
}

const anotherMockCheckpoint = {
  currentTimestamp: DEFAULT_TIMESTAMP,
  hash: ANOTHER_CURRENT_HASH, // todo: different hash
  parentHash: ANOTHER_PARENT_HASH,
  edgeTags: ['service:service-name', 'env:env-name', 'topic:test-topic'],
  edgeLatencyNs: DEFAULT_LATENCY,
  pathwayLatencyNs: DEFAULT_LATENCY,
  payloadSize: 100,
}

describe('StatsPoint', () => {
  it('should add latencies', () => {
    const aggStats = new StatsPoint(mockCheckpoint.hash, mockCheckpoint.parentHash, mockCheckpoint.edgeTags)
    aggStats.addLatencies(mockCheckpoint)
    const edgeLatency = new LogCollapsingLowestDenseDDSketch(HIGH_ACCURACY_DISTRIBUTION)
    const pathwayLatency = new LogCollapsingLowestDenseDDSketch(HIGH_ACCURACY_DISTRIBUTION)
    const payloadSize = new LogCollapsingLowestDenseDDSketch(HIGH_ACCURACY_DISTRIBUTION)
    edgeLatency.accept(DEFAULT_LATENCY / 1e9)
    pathwayLatency.accept(DEFAULT_LATENCY / 1e9)
    payloadSize.accept(100)

    const encoded = aggStats.encode()
    assert.strictEqual(encoded.Hash, DEFAULT_CURRENT_HASH.readBigUInt64LE())
    assert.strictEqual(encoded.ParentHash, DEFAULT_PARENT_HASH.readBigUInt64LE())
    assert.deepStrictEqual(encoded.EdgeTags, aggStats.edgeTags)
    assert.deepStrictEqual(encoded.EdgeLatency, edgeLatency.toProto())
    assert.deepStrictEqual(encoded.PathwayLatency, pathwayLatency.toProto())
    assert.deepStrictEqual(encoded.PayloadSize, payloadSize.toProto())
  })
})

describe('StatsBucket', () => {
  describe('Checkpoints', () => {
    let buckets

    beforeEach(() => { buckets = new StatsBucket() })

    it('should start empty', () => {
      assert.strictEqual(buckets.checkpoints.size, 0)
    })

    it('should add a new entry when no matching key is found', () => {
      const bucket = buckets.forCheckpoint(mockCheckpoint)
      const checkpoints = buckets.checkpoints
      assert.ok(bucket instanceof StatsPoint)
      assert.strictEqual(checkpoints.size, 1)
      const [value] = checkpoints.values()
      assert.ok(value instanceof StatsPoint)
      assert.strictEqual(value.hash, mockCheckpoint.hash.readBigUInt64LE())
    })

    it('should not add a new entry if matching key is found', () => {
      buckets.forCheckpoint(mockCheckpoint)
      buckets.forCheckpoint(mockCheckpoint)
      assert.strictEqual(buckets.checkpoints.size, 1)
    })

    it('should add a new entry when new checkpoint does not match existing agg keys', () => {
      buckets.forCheckpoint(mockCheckpoint)
      buckets.forCheckpoint(anotherMockCheckpoint)
      assert.strictEqual(buckets.checkpoints.size, 2)
    })

    it('stops adding entries at 2000 checkpoints but keeps aggregating existing ones', () => {
      const checkpointFor = index => {
        const hash = Buffer.alloc(8)
        hash.writeUInt32LE(index)
        return { ...mockCheckpoint, hash }
      }
      const first = checkpointFor(0)
      const firstPoint = buckets.forCheckpoint(first)
      for (let index = 1; index < 2000; index++) {
        assert.ok(buckets.forCheckpoint(checkpointFor(index)) instanceof StatsPoint)
      }

      assert.strictEqual(buckets.forCheckpoint(checkpointFor(2000)), undefined)
      assert.strictEqual(buckets.forCheckpoint(first), firstPoint)
      assert.strictEqual(buckets.checkpoints.size, 2000)
    })
  })

  describe('Backlogs', () => {
    let backlogBuckets
    const mockBacklog = {
      offset: 12,
      type: 'kafka_consume',
      consumer_group: 'test-consumer',
      partition: 0,
      topic: 'test-topic',
    }

    beforeEach(() => {
      backlogBuckets = new StatsBucket()
    })

    it('should start empty', () => {
      assert.strictEqual(backlogBuckets.backlogs.size, 0)
    })

    it('should add a new entry when empty', () => {
      const bucket = backlogBuckets.forBacklog(mockBacklog)
      const backlogs = backlogBuckets.backlogs
      assert.ok(bucket instanceof Backlog)
      const [, value] = Array.from(backlogs.entries())[0]
      assert.ok(value instanceof Backlog)
    })

    it('should add a new entry when given different tags', () => {
      const otherMockBacklog = {
        offset: 1,
        type: 'kafka_consume',
        consumer_group: 'test-consumer',
        partition: 1,
        topic: 'test-topic',
      }

      backlogBuckets.forBacklog(mockBacklog)
      backlogBuckets.forBacklog(otherMockBacklog)
      assert.strictEqual(backlogBuckets.backlogs.size, 2)
    })

    it('should update the existing entry if offset is higher', () => {
      const higherMockBacklog = {
        offset: 16,
        type: 'kafka_consume',
        consumer_group: 'test-consumer',
        partition: 0,
        topic: 'test-topic',
      }

      backlogBuckets.forBacklog(mockBacklog)
      const backlog = backlogBuckets.forBacklog(higherMockBacklog)
      assert.strictEqual(backlog.offset, higherMockBacklog.offset)
      assert.strictEqual(backlogBuckets.backlogs.size, 1)
    })

    it('should discard the passed backlog if offset is lower', () => {
      const lowerMockBacklog = {
        offset: 2,
        type: 'kafka_consume',
        consumer_group: 'test-consumer',
        partition: 0,
        topic: 'test-topic',
      }

      backlogBuckets.forBacklog(mockBacklog)
      const backlog = backlogBuckets.forBacklog(lowerMockBacklog)
      assert.strictEqual(backlog.offset, mockBacklog.offset)
      assert.strictEqual(backlogBuckets.backlogs.size, 1)
    })
  })
})

describe('TimeBuckets', () => {
  it('should acquire a span agg bucket for the given time', () => {
    const buckets = new TimeBuckets()
    assert.strictEqual(buckets.size, 0)
    const bucket = buckets.forTime(12345)
    assert.strictEqual(buckets.size, 1)
    assert.ok(bucket instanceof StatsBucket)
  })
})

describe('DataStreamsProcessor', () => {
  let edgeLatency
  let pathwayLatency
  let processor
  let payloadSize

  const config = {
    dataStreams: { DD_DATA_STREAMS_ENABLED: true },
    hostname: '127.0.0.1',
    port: 8126,
    url: new URL('http://127.0.0.1:8126'),
    env: 'test',
    version: 'v1',
    service: 'service1',
    tags: { foo: 'foovalue', bar: 'barvalue' },
  }

  beforeEach(() => {
    processor = new DataStreamsProcessor(config)
    clearTimeout(processor.timer)
  })

  afterEach(() => {
    propagationHash.configure(null)
  })

  it('should construct', () => {
    processor = new DataStreamsProcessor(config)
    clearTimeout(processor.timer)

    sinon.assert.calledWith(DataStreamsWriter, {
      hostname: config.hostname,
      port: config.port,
      url: config.url,
    })
    assert.ok(processor.buckets instanceof TimeBuckets)
    assert.strictEqual(processor.hostname, hostname())
    assert.strictEqual(processor.enabled, config.dataStreams.DD_DATA_STREAMS_ENABLED)
    assert.strictEqual(processor.env, config.env)
    assert.deepStrictEqual(processor.tags, config.tags)
  })

  it('should track backlogs', () => {
    const mockBacklog = {
      offset: 12,
      type: 'kafka_consume',
      consumer_group: 'test-consumer',
      partition: 0,
      topic: 'test-topic',
    }
    assert.strictEqual(processor.buckets.size, 0)
    processor.recordOffset({ timestamp: DEFAULT_TIMESTAMP, ...mockBacklog })
    assert.strictEqual(processor.buckets.size, 1)

    const timeBucket = processor.buckets.values().next().value
    assert.ok(timeBucket instanceof StatsBucket)
    assert.strictEqual(timeBucket.backlogs.size, 1)

    const backlog = timeBucket.forBacklog(mockBacklog)
    assert.strictEqual(timeBucket.backlogs.size, 1)
    assert.ok(backlog instanceof Backlog)

    const encoded = backlog.encode()
    assert.deepStrictEqual(encoded, {
      Tags: [
        'consumer_group:test-consumer', 'partition:0', 'topic:test-topic', 'type:kafka_consume',
      ],
      Value: 12,
    })
  })

  it('should track latency stats', () => {
    assert.strictEqual(processor.buckets.size, 0)
    processor.recordCheckpoint(mockCheckpoint)
    assert.strictEqual(processor.buckets.size, 1)

    const timeBucket = processor.buckets.values().next().value
    assert.ok(timeBucket instanceof StatsBucket)
    assert.strictEqual(timeBucket.checkpoints.size, 1)

    const checkpointBucket = timeBucket.forCheckpoint(mockCheckpoint)
    assert.strictEqual(timeBucket.checkpoints.size, 1)
    assert.ok(checkpointBucket instanceof StatsPoint)

    edgeLatency = new LogCollapsingLowestDenseDDSketch(0.00775)
    pathwayLatency = new LogCollapsingLowestDenseDDSketch(0.00775)
    payloadSize = new LogCollapsingLowestDenseDDSketch(0.00775)
    edgeLatency.accept(mockCheckpoint.edgeLatencyNs / 1e9)
    pathwayLatency.accept(mockCheckpoint.pathwayLatencyNs / 1e9)
    payloadSize.accept(mockCheckpoint.payloadSize)

    const encoded = checkpointBucket.encode()
    assert.strictEqual(encoded.Hash, DEFAULT_CURRENT_HASH.readBigUInt64LE())
    assert.strictEqual(encoded.ParentHash, DEFAULT_PARENT_HASH.readBigUInt64LE())
    assert.deepStrictEqual(encoded.EdgeTags, mockCheckpoint.edgeTags)
    assert.deepStrictEqual(encoded.EdgeLatency, edgeLatency.toProto())
    assert.deepStrictEqual(encoded.PathwayLatency, pathwayLatency.toProto())
    assert.deepStrictEqual(encoded.PayloadSize, payloadSize.toProto())
  })

  it('should tag the provided span with the pathway hash on recordCheckpoint', () => {
    const span = { setTag: sinon.stub() }
    processor.recordCheckpoint(mockCheckpoint, span)
    sinon.assert.calledOnceWithExactly(
      span.setTag,
      'pathway.hash',
      DEFAULT_CURRENT_HASH.readBigUInt64LE().toString()
    )
  })

  it('should export on interval', () => {
    processor.recordCheckpoint(mockCheckpoint)
    processor.onInterval()
    assert.deepStrictEqual(writer.flush.lastCall.args[0], {
      Env: 'test',
      Service: 'service1',
      Version: 'v1',
      Stats: [{
        Start: 1680000000000n,
        Duration: 10000000000n,
        Stats: [{
          Hash: DEFAULT_CURRENT_HASH.readBigUInt64LE(),
          ParentHash: DEFAULT_PARENT_HASH.readBigUInt64LE(),
          EdgeTags: mockCheckpoint.edgeTags,
          EdgeLatency: edgeLatency.toProto(),
          PathwayLatency: pathwayLatency.toProto(),
          PayloadSize: payloadSize.toProto(),
        }],
        Backlogs: [],
      }],
      TracerVersion: pkg.version,
      Lang: 'javascript',
      Tags: ['foo:foovalue', 'bar:barvalue'],
    })
  })

  it('should include ProcessTags when propagation is enabled', () => {
    const processTags = require('../../src/process-tags')
    processTags.initialize()

    propagationHash.configure({ DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED: true })

    processor.recordCheckpoint(mockCheckpoint)
    processor.onInterval()

    const call = writer.flush.getCall(writer.flush.callCount - 1)
    const payload = call.args[0]

    assert.ok(payload.ProcessTags, 'ProcessTags should be present')
    assert.deepStrictEqual(
      payload.ProcessTags,
      processTags.serialized.split(','),
      'ProcessTags should match process-tags module as array'
    )
  })

  it('should not include ProcessTags when propagation is disabled', () => {
    propagationHash.configure({ DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED: false })

    processor.recordCheckpoint(mockCheckpoint)
    processor.onInterval()

    const call = writer.flush.getCall(writer.flush.callCount - 1)
    const payload = call.args[0]

    assert.strictEqual(payload.ProcessTags, undefined, 'ProcessTags should not be present')
  })

  describe('transaction discovery', () => {
    const txnConfig = {
      ...config,
      DD_DATA_STREAMS_TXN_ENABLED: true,
      DD_DATA_STREAMS_TXN_SAMPLE_RATE: 0,
      DD_DATA_STREAMS_TXN_ROTATE_SECONDS: 5,
      DD_DATA_STREAMS_TXN_MAX_PER_SECOND: 50,
      DD_DATA_STREAMS_TXN_ATTRIBUTES: ['http.header.x-merchant-id'],
    }

    beforeEach(() => {
      processor = new DataStreamsProcessor(txnConfig)
      clearTimeout(processor.timer)
      writer.flush.resetHistory()
    })

    it('carries the sampled state through the propagated context and flushes the records', () => {
      const headers = { 'x-merchant-id': 'acme' }
      const origin = processor.setCheckpoint(['direction:in', 'type:http'], null, null, 0, 0, headers)
      const carrier = DsmPathwayCodec.encode(processor.setCheckpoint(
        ['direction:out', 'topic:orders', 'type:kafka'], null, origin, 10, undefined, { key: 'ord-1' }
      ))
      const consumed = processor.setCheckpoint(
        ['direction:in', 'group:payments', 'topic:orders', 'type:kafka'], null, DsmPathwayCodec.decode(carrier)
      )

      assert.deepStrictEqual(consumed.txn.trailId, origin.txn.trailId)
      assert.strictEqual(consumed.txn.hops.length, 3)

      processor.onInterval()
      const payload = writer.flush.lastCall.args[0]
      assert.strictEqual(payload.Stats.length, 1)
      assert.deepStrictEqual(payload.TxnRecords.map(record => record.HopsMs.length), [1, 2, 3])
      assert.deepStrictEqual(payload.TxnRecords[0].Attributes, { 'http.header.x-merchant-id': 'acme' })
      assert.strictEqual(payload.TxnRecords[2].ParentHash, payload.TxnRecords[1].Hash)
      assert.strictEqual(payload.TxnDropped, 0)
      assert.strictEqual(payload.TxnStats.sampled, 1)
    })

    it('gives sibling produces the consumed state rather than each other\'s', () => {
      const consumed = processor.setCheckpoint(
        ['direction:in', 'group:g', 'topic:a', 'type:kafka'], null, null, 0, 0, {}
      )
      const first = processor.setCheckpoint(['direction:out', 'topic:b', 'type:kafka'], null, consumed)
      const second = processor.setCheckpoint(['direction:out', 'topic:c', 'type:kafka'], null, first)

      assert.deepStrictEqual(second.txn.trailId, consumed.txn.trailId)
      assert.strictEqual(first.txn.hops.length, 2)
      assert.strictEqual(second.txn.hops.length, 2)
    })

    it('starts a new trail when a produce loop restarts the pathway', () => {
      const first = processor.setCheckpoint(['direction:out', 'topic:b', 'type:kafka'], null, null)
      const second = processor.setCheckpoint(['direction:out', 'topic:b', 'type:kafka'], null, first)

      assert.notDeepStrictEqual(second.txn?.trailId, first.txn.trailId)
    })

    it('flushes transaction records even when no stats bucket is ready', () => {
      processor.setCheckpoint(['direction:in', 'type:http'], null, null, 0, 0, {})
      processor.buckets.clear()

      processor.onInterval()

      const payload = writer.flush.lastCall.args[0]
      assert.deepStrictEqual(payload.Stats, [])
      assert.strictEqual(payload.TxnRecords.length, 1)
    })

    it('leaves the payload and context unchanged when disabled', () => {
      processor = new DataStreamsProcessor(config)
      clearTimeout(processor.timer)

      const ctx = processor.setCheckpoint(['direction:in', 'type:http'], null, null, 0, 0, {})
      processor.onInterval()

      assert.strictEqual(ctx.txn, undefined)
      assert.strictEqual('TxnRecords' in writer.flush.lastCall.args[0], false)
    })
  })

  // A small fake epoch keeps Date.now() * 1e6 within safe-integer range so the
  // nanosecond deltas are exact.
  const MS = 1e6

  const captureCheckpoints = () => {
    const recorded = []
    sinon.stub(processor, 'recordCheckpoint').callsFake((checkpoint) => recorded.push(checkpoint))
    return recorded
  }

  it('resets the edge start per hop so edge latency is per-hop, not cumulative', () => {
    // produce(a) -> consume(a) -> produce(b) -> consume(b), 1s processing at the
    // middle hop. The downstream topic-b edge must be the 3ms queue wait, not
    // the cumulative 1008ms.
    const recorded = captureCheckpoints()
    const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
    try {
      const produceA = processor.setCheckpoint(['direction:out', 'topic:a', 'type:kafka'], null, null)
      clock.tick(5)
      const consumeA = processor.setCheckpoint(['direction:in', 'group:g2', 'topic:a', 'type:kafka'], null, produceA)
      clock.tick(1000)
      const produceB = processor.setCheckpoint(['direction:out', 'topic:b', 'type:kafka'], null, consumeA)
      clock.tick(3)
      processor.setCheckpoint(['direction:in', 'group:g3', 'topic:b', 'type:kafka'], null, produceB)
    } finally {
      clock.restore()
    }

    const [, consumeACp, produceBCp, consumeBCp] = recorded
    assert.strictEqual(consumeACp.edgeLatencyNs, 5 * MS)
    assert.strictEqual(produceBCp.edgeLatencyNs, 1000 * MS)
    assert.strictEqual(consumeBCp.edgeLatencyNs, 3 * MS)
    assert.strictEqual(consumeBCp.pathwayLatencyNs, 1008 * MS)
  })

  it('measures same-direction (fan-out) hops from the closest opposite-direction checkpoint', () => {
    // consume -> produce(a), produce(b): both fan-out produces measure their
    // edge from the shared consume, not from each other.
    const recorded = captureCheckpoints()
    const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
    try {
      const origin = processor.setCheckpoint(['direction:out', 'topic:in', 'type:kafka'], null, null)
      clock.tick(5)
      const consume = processor.setCheckpoint(['direction:in', 'group:g', 'topic:in', 'type:kafka'], null, origin)
      clock.tick(2)
      const fanoutA = processor.setCheckpoint(['direction:out', 'topic:a', 'type:kafka'], null, consume)
      clock.tick(3)
      processor.setCheckpoint(['direction:out', 'topic:b', 'type:kafka'], null, fanoutA)
    } finally {
      clock.restore()
    }

    const [, , fanoutACp, fanoutBCp] = recorded
    assert.strictEqual(fanoutACp.edgeLatencyNs, 2 * MS)
    assert.strictEqual(fanoutBCp.edgeLatencyNs, 5 * MS)
  })

  it('restarts the pathway for a produce loop with no consume (same direction, entry parent)', () => {
    const recorded = captureCheckpoints()
    const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] })
    try {
      const p1 = processor.setCheckpoint(['direction:out', 'topic:a', 'type:kafka'], null, null)
      clock.tick(4)
      processor.setCheckpoint(['direction:out', 'topic:b', 'type:kafka'], null, p1)
    } finally {
      clock.restore()
    }

    const [, loop] = recorded
    assert.strictEqual(loop.edgeLatencyNs, 0)
    assert.strictEqual(loop.pathwayLatencyNs, 0)
  })

  it('does not record negative latencies when the producer clock is ahead of the consumer clock', () => {
    // The producer host's clock runs 50ms ahead of the consumer host's, and the
    // message really spends 5ms in the queue, so the consumer sees a start
    // timestamp 45ms in its future.
    const consumerNowMs = DEFAULT_TIMESTAMP
    const producerNowMs = consumerNowMs - 5 + 50

    const clock = sinon.useFakeTimers({ now: producerNowMs, toFake: ['Date'] })
    let consumeCtx
    try {
      const produceCtx = processor.setCheckpoint(['direction:out', 'topic:skew', 'type:kafka'], null, null)
      const headers = DsmPathwayCodec.encode(produceCtx, {})

      clock.setSystemTime(consumerNowMs)
      consumeCtx = processor.setCheckpoint(
        ['direction:in', 'group:g', 'topic:skew', 'type:kafka'], null, DsmPathwayCodec.decode(headers)
      )
    } finally {
      clock.restore()
    }

    const consumeHash = consumeCtx.hash.readBigUInt64LE()
    const timeBucket = processor.bucketFromTimestamp(consumerNowMs * 1e6)
    const consumePoint = [...timeBucket.checkpoints.values()].find(point => point.hash === consumeHash)
    assert.ok(consumePoint, 'consume checkpoint was not recorded')

    for (const name of ['edgeLatency', 'pathwayLatency']) {
      const sketch = consumePoint[name]
      assert.strictEqual(sketch.count, 1, `${name} count`)
      assert.ok(sketch.min >= 0, `${name} min is ${sketch.min}s`)
      assert.strictEqual(sketch.negativeStore.count, 0, `${name} has values in the negative store`)
      assert.ok(sketch.getValueAtQuantile(0.5) >= 0, `${name} p50 is ${sketch.getValueAtQuantile(0.5)}s`)
    }
  })

  it('reports each consumer group of a topic as its own stats point under one pathway hash', () => {
    const group1 = processor.setCheckpoint(['direction:in', 'group:g1', 'topic:t', 'type:kafka'], null, null)
    const group2 = processor.setCheckpoint(['direction:in', 'group:g2', 'topic:t', 'type:kafka'], null, null)

    assert.strictEqual(group1.hash.toString('hex'), group2.hash.toString('hex'))
    const points = [...processor.buckets.values()].flatMap(bucket => [...bucket.checkpoints.values()])
    assert.deepStrictEqual(points.map(point => point.edgeTags), [
      ['direction:in', 'group:g1', 'topic:t', 'type:kafka'],
      ['direction:in', 'group:g2', 'topic:t', 'type:kafka'],
    ])
  })

  describe('stats points', () => {
    let clock

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: DEFAULT_TIMESTAMP, toFake: ['Date'] })
    })

    afterEach(() => {
      clock.restore()
    })

    function bucketPoints () {
      return [...processor.bucketFromTimestamp(DEFAULT_TIMESTAMP * 1e6).checkpoints.values()]
    }

    it('keeps one point per pathway and consumer group when more pathways repeat than the hash cache holds', () => {
      const parents = Array.from({ length: 300 }, (_, index) => {
        const hash = Buffer.alloc(8)
        hash.writeUInt32LE(index + 1)
        return { hash, pathwayStartNs: DEFAULT_TIMESTAMP * 1e6, edgeStartNs: DEFAULT_TIMESTAMP * 1e6 }
      })

      for (let round = 0; round < 4; round++) {
        for (const parent of parents) {
          processor.setCheckpoint(['direction:in', 'group:g1', 'topic:t', 'type:kafka'], null, parent)
          processor.setCheckpoint(['direction:in', 'group:g2', 'topic:t', 'type:kafka'], null, parent)
        }
      }

      const points = bucketPoints()
      assert.strictEqual(points.length, 600)
      assert.strictEqual(new Set(points.map(point => point.hash)).size, 300)
      for (const point of points) {
        assert.strictEqual(point.edgeLatency.count, 4)
      }
    })

    for (const [name, tags] of [
      ['has_routing_key', ['has_routing_key:true', 'has_routing_key:false']],
      ['partition', ['partition:1', 'partition:2']],
    ]) {
      it(`aggregates checkpoints that differ only in ${name} into one point`, () => {
        for (const tag of tags) {
          processor.setCheckpoint(['direction:out', 'exchange:e', tag, 'type:rabbitmq'], null, null)
        }

        const points = bucketPoints()
        assert.strictEqual(points.length, 1)
        assert.strictEqual(points[0].edgeLatency.count, 2)
      })
    }

    for (const [name, tags] of [
      ['consumer_group', ['consumer_group:a', 'consumer_group:b']],
      ['ds.name', ['ds.name:a', 'ds.name:b']],
      ['ds.namespace', ['ds.namespace:a', 'ds.namespace:b']],
      ['group', ['group:a', 'group:b']],
      ['manual_checkpoint', ['manual_checkpoint:false', 'manual_checkpoint:true']],
    ]) {
      it(`keeps checkpoints that differ only in ${name} as separate points under one hash`, () => {
        for (const tag of tags) {
          processor.setCheckpoint(['direction:in', tag, 'topic:t', 'type:kafka'], null, null)
        }

        const points = bucketPoints()
        assert.strictEqual(points.length, 2)
        assert.strictEqual(points[0].hash, points[1].hash)
        assert.deepStrictEqual(points.map(point => point.edgeLatency.count), [1, 1])
      })
    }
  })

  describe('process tags', () => {
    const serializedProcessTags = 'entrypoint.basedir:src,entrypoint.name:server,entrypoint.type:script,' +
      'entrypoint.workdir:orders,package.json.name:orders-api,svc.user:true'

    /**
     * @param {boolean} enabled
     */
    function tracerWithProcessTags (enabled) {
      const processTags = { serialized: serializedProcessTags }
      const ownPropagationHash = proxyquire('../../src/propagation-hash', { '../process-tags': processTags })
      ownPropagationHash.configure({ DD_EXPERIMENTAL_PROPAGATE_PROCESS_TAGS_ENABLED: enabled })
      ownPropagationHash.updateContainerTagsHash('c0ffee1234567890')
      const { DataStreamsProcessor: Processor } = proxyquire('../../src/datastreams/processor', {
        './writer': { DataStreamsWriter },
        '../process-tags': processTags,
        '../propagation-hash': ownPropagationHash,
      })
      const withProcessTags = new Processor({ ...config, service: 'service-b', env: 'test' })
      clearTimeout(withProcessTags.timer)
      return { tracer: { _dataStreamsProcessor: withProcessTags }, ownPropagationHash }
    }

    it('folds process tags and the container tags hash into the pathway hash when enabled', () => {
      const { tracer } = tracerWithProcessTags(true)
      const ctx = setHttpServerCheckpoint(tracer, null, {})

      // Expected hash comes from dd-trace-java's FNV64Hash, BaseHash and DataStreamsTags with these process tags.
      assert.strictEqual(ctx.hash.readBigUInt64LE(), 14083664075716441722n)
    })

    it('leaves process tags and the container tags hash out when disabled', () => {
      const { tracer } = tracerWithProcessTags(false)
      const ctx = setHttpServerCheckpoint(tracer, null, {})

      // Expected hash comes from dd-trace-java's FNV64Hash with process tags off.
      assert.strictEqual(ctx.hash.readBigUInt64LE(), 11375375775841093325n)
    })

    it('uses the inbound parent after recording a root HTTP checkpoint', () => {
      const { tracer } = tracerWithProcessTags(false)
      const headers = { 'dd-pathway-ctx-base64': 'H4OEGOxLc6SA5MeIumj058eIumg=' }

      const root = setHttpServerCheckpoint(tracer, null, {})
      const child = setHttpServerCheckpoint(tracer, null, headers)
      const nextRoot = setHttpServerCheckpoint(tracer, null, {})

      assert.strictEqual(root.hash.readBigUInt64LE(), 11375375775841093325n)
      assert.strictEqual(child.hash.readBigUInt64LE(), 11291553564431990061n)
      assert.deepStrictEqual(nextRoot.hash, root.hash)
    })

    it('uses the current container tags hash for repeated HTTP checkpoints', () => {
      const { tracer, ownPropagationHash } = tracerWithProcessTags(true)
      const original = setHttpServerCheckpoint(tracer, null, {}).hash
      assert.deepStrictEqual(setHttpServerCheckpoint(tracer, null, {}).hash, original)

      ownPropagationHash.updateContainerTagsHash('1234567890abcdef')
      const changed = setHttpServerCheckpoint(tracer, null, {}).hash
      assert.notDeepStrictEqual(changed, original)
      assert.deepStrictEqual(setHttpServerCheckpoint(tracer, null, {}).hash, changed)

      ownPropagationHash.updateContainerTagsHash('c0ffee1234567890')
      assert.deepStrictEqual(setHttpServerCheckpoint(tracer, null, {}).hash, original)
    })
  })
})

describe('DataStreamsProcessor with forged parent contexts', () => {
  let processor
  let clock
  let dropped

  beforeEach(() => {
    processor = new DataStreamsProcessor({
      dataStreams: { DD_DATA_STREAMS_ENABLED: true },
      env: 'test',
      service: 'service1',
    })
    clearTimeout(processor.timer)
    clock = sinon.useFakeTimers({ now: DEFAULT_TIMESTAMP, toFake: ['Date'] })
    dropped = sinon.spy(
      telemetryMetrics.manager.namespace('tracers').count('data_streams.checkpoints_dropped', ['reason:bucket_full']),
      'inc'
    )
  })

  afterEach(() => {
    dropped.restore()
    clock.restore()
  })

  it('bounds the checkpoints a bucket holds and counts the dropped ones', () => {
    for (let index = 0; index < 5000; index++) {
      const header = Buffer.concat([randomBytes(8), Buffer.alloc(12)]).toString('base64')
      const parent = DsmPathwayCodec.decode({ 'dd-pathway-ctx-base64': header })
      processor.setCheckpoint(['direction:in', 'type:http'], null, parent, 0, 0)
    }

    const bucket = processor.bucketFromTimestamp(DEFAULT_TIMESTAMP * 1e6)
    assert.strictEqual(bucket.checkpoints.size, 2000)
    assert.strictEqual(dropped.callCount, 3000)
  })
})

describe('DataStreamsProcessor#setCheckpoint payload size', () => {
  const config = {
    dataStreams: { DD_DATA_STREAMS_ENABLED: true },
    hostname: '127.0.0.1',
    port: 8126,
    url: new URL('http://127.0.0.1:8126'),
    env: 'test',
    version: 'v1',
    service: 'service1',
    tags: {},
  }

  let processor
  let recorded

  beforeEach(() => {
    processor = new DataStreamsProcessor(config)
    clearTimeout(processor.timer)
    recorded = sinon.stub(processor, 'recordCheckpoint')
  })

  it('adds the pathway field a producer will inject', () => {
    processor.setCheckpoint(['direction:out', 'topic:t', 'type:kafka'], null, undefined, 100)

    assert.strictEqual(recorded.firstCall.args[0].payloadSize, 100 + PATHWAY_FIELD_BYTES)
  })

  it('reports the payload verbatim when the caller sizes the pathway itself', () => {
    processor.setCheckpoint(['direction:out', 'topic:t', 'type:eventbridge'], null, undefined, 100, 0)

    assert.strictEqual(recorded.firstCall.args[0].payloadSize, 100)
  })

  it('adds a caller-supplied pathway size', () => {
    processor.setCheckpoint(['direction:out', 'topic:t', 'type:eventbridge'], null, undefined, 100, 7)

    assert.strictEqual(recorded.firstCall.args[0].payloadSize, 107)
  })

  it('never adds the pathway field to a consumer checkpoint', () => {
    processor.setCheckpoint(['direction:in', 'topic:t', 'type:kafka'], null, undefined, 100)

    assert.strictEqual(recorded.firstCall.args[0].payloadSize, 100)
  })
})

describe('CheckpointRegistry', () => {
  let registry

  beforeEach(() => {
    registry = new CheckpointRegistry()
  })

  it('assigns IDs sequentially starting at 1', () => {
    assert.strictEqual(registry.getId('alpha'), 1)
    assert.strictEqual(registry.getId('beta'), 2)
    assert.strictEqual(registry.getId('gamma'), 3)
  })

  it('returns the same ID for repeated names', () => {
    const first = registry.getId('alpha')
    const second = registry.getId('alpha')
    assert.strictEqual(first, second)
  })

  it('returns undefined when 254 names are exhausted', () => {
    for (let i = 1; i <= 254; i++) {
      registry.getId(`name-${i}`)
    }
    assert.strictEqual(registry.getId('overflow'), undefined)
  })

  it('encodedKeys returns correct [id][nameLen][name] wire bytes', () => {
    registry.getId('foo')
    registry.getId('bar')
    const encoded = registry.encodedKeys

    // 'foo': [0x01, 0x03, 'f', 'o', 'o']
    // 'bar': [0x02, 0x03, 'b', 'a', 'r']
    assert.strictEqual(encoded.length, 10)
    assert.strictEqual(encoded.readUInt8(0), 1) // id
    assert.strictEqual(encoded.readUInt8(1), 3) // nameLen
    assert.strictEqual(encoded.toString('utf8', 2, 5), 'foo')
    assert.strictEqual(encoded.readUInt8(5), 2) // id
    assert.strictEqual(encoded.readUInt8(6), 3) // nameLen
    assert.strictEqual(encoded.toString('utf8', 7, 10), 'bar')
  })

  it('encodedKeys returns empty Buffer when empty', () => {
    const encoded = registry.encodedKeys
    assert.ok(Buffer.isBuffer(encoded), `Expected Buffer, got ${inspect(encoded)}`)
    assert.strictEqual(encoded.length, 0)
  })

  it('truncates names longer than 255 bytes in encodedKeys', () => {
    // Build a name that is 260 UTF-8 bytes (all ASCII)
    const longName = 'a'.repeat(260)
    registry.getId(longName)
    const encoded = registry.encodedKeys
    // [id uint8][nameLen uint8][name 255 bytes] = 257 bytes total
    assert.strictEqual(encoded.length, 257)
    assert.strictEqual(encoded.readUInt8(1), 255)
  })
})

describe('DataStreamsProcessor.trackTransaction', () => {
  const config = {
    dataStreams: { DD_DATA_STREAMS_ENABLED: true },
    hostname: '127.0.0.1',
    port: 8126,
    url: new URL('http://127.0.0.1:8126'),
    env: 'test',
    version: 'v1',
    service: 'service1',
    tags: {},
  }

  let processor
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: DEFAULT_TIMESTAMP, toFake: ['Date'] })
    processor = new DataStreamsProcessor(config)
    clearTimeout(processor.timer)
  })

  afterEach(() => {
    clock.restore()
  })

  it('no-ops and warns when processor is disabled', () => {
    const warnStub = sinon.stub()
    const { DataStreamsProcessor: PatchedProcessor } = proxyquire('../../src/datastreams/processor', {
      './writer': { DataStreamsWriter },
      '../log': { warn: warnStub },
    })
    const disabledProcessor = new PatchedProcessor({
      ...config,
      dataStreams: { DD_DATA_STREAMS_ENABLED: false },
    })
    clearTimeout(disabledProcessor.timer)
    disabledProcessor.trackTransaction('tx-001', 'ingested')
    assert.strictEqual(disabledProcessor.buckets.size, 0)
    sinon.assert.calledOnce(warnStub)
  })

  it('adds transaction to the correct time bucket', () => {
    processor.trackTransaction('tx-001', 'ingested')
    assert.strictEqual(processor.buckets.size, 1)
    const bucket = processor.buckets.values().next().value
    assert.notStrictEqual(bucket.transactions, null)
  })

  it('encodes correct binary wire format', () => {
    processor.trackTransaction('tx-001', 'ingested')
    const bucket = processor.buckets.values().next().value
    const txBytes = bucket.transactions

    // [checkpointId=1 uint8][timestamp int64 BE 8 bytes][idLen=6 uint8]['tx-001' 6 bytes]
    assert.strictEqual(txBytes.readUInt8(0), 1) // checkpointId

    const timestampNs = BigInt(DEFAULT_TIMESTAMP) * 1_000_000n
    assert.strictEqual(txBytes.readBigInt64BE(1), timestampNs)

    assert.strictEqual(txBytes.readUInt8(9), 6) // idLen for 'tx-001'
    assert.strictEqual(txBytes.toString('utf8', 10, 16), 'tx-001')
    assert.strictEqual(txBytes.length, 16)
  })

  it('truncates transactionId longer than 255 bytes', () => {
    const longId = 'x'.repeat(300)
    processor.trackTransaction(longId, 'ingested')
    const bucket = processor.buckets.values().next().value
    const txBytes = bucket.transactions
    // [1 byte id][8 byte ts][1 byte len][255 bytes id] = 265 total
    assert.strictEqual(txBytes.length, 265)
    assert.strictEqual(txBytes.readUInt8(9), 255)
  })

  it('silently drops transaction when registry is full', () => {
    // Fill registry with 254 unique names
    for (let i = 1; i <= 254; i++) {
      processor.trackTransaction('tx', `checkpoint-${i}`)
    }
    const bucketsBefore = processor.buckets.size
    // 255th unique checkpoint name — registry is full
    processor.trackTransaction('tx-overflow', 'checkpoint-255')
    // No new bucket created for the dropped transaction
    assert.strictEqual(processor.buckets.size, bucketsBefore)
  })

  it('concatenates multiple transactions within the same bucket', () => {
    processor.trackTransaction('tx-001', 'ingested')
    processor.trackTransaction('tx-002', 'ingested')
    const bucket = processor.buckets.values().next().value
    const txBytes = bucket.transactions
    // Each entry: [1 id][8 ts][1 len][6 id bytes] = 16 bytes → total 32
    assert.strictEqual(txBytes.length, 32)
  })

  it('sets DSM tags on span when span is provided', () => {
    const span = { setTag: sinon.stub() }
    processor.trackTransaction('tx-001', 'ingested', span)
    sinon.assert.calledWith(span.setTag, 'dsm.transaction.id', 'tx-001')
    sinon.assert.calledWith(span.setTag, 'dsm.transaction.checkpoint', 'ingested')
  })

  it('does not call setTag when no span is provided', () => {
    // Should not throw; bucket is still written
    processor.trackTransaction('tx-001', 'ingested')
    assert.strictEqual(processor.buckets.size, 1)
  })
})

describe('_serializeBuckets with transactions', () => {
  const config = {
    dataStreams: { DD_DATA_STREAMS_ENABLED: true },
    hostname: '127.0.0.1',
    port: 8126,
    url: new URL('http://127.0.0.1:8126'),
    env: 'test',
    version: 'v1',
    service: 'service1',
    tags: {},
  }

  let processor
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: DEFAULT_TIMESTAMP, toFake: ['Date'] })
    processor = new DataStreamsProcessor(config)
    clearTimeout(processor.timer)
  })

  afterEach(() => {
    clock.restore()
  })

  it('includes Transactions and TransactionCheckpointIds when transactions are present', () => {
    processor.trackTransaction('tx-001', 'ingested')
    const { Stats } = processor._serializeBuckets()
    assert.strictEqual(Stats.length, 1)
    assert.ok(Buffer.isBuffer(Stats[0].Transactions), `Expected Buffer, got ${inspect(Stats[0].Transactions)}`)
    assert.ok(
      Buffer.isBuffer(Stats[0].TransactionCheckpointIds),
      `Expected Buffer, got ${inspect(Stats[0].TransactionCheckpointIds)}`
    )
    assert.ok(Stats[0].TransactionCheckpointIds.length > 0, `Expected ${Stats[0].TransactionCheckpointIds.length} > 0`)
  })

  it('omits Transactions and TransactionCheckpointIds when no transactions in bucket', () => {
    processor.recordCheckpoint(mockCheckpoint)
    const { Stats } = processor._serializeBuckets()
    assert.strictEqual(Stats.length, 1)
    assert.strictEqual(Stats[0].Transactions, undefined)
    assert.strictEqual(Stats[0].TransactionCheckpointIds, undefined)
  })

  it('both buckets share the same TransactionCheckpointIds snapshot when transactions span multiple buckets', () => {
    processor.trackTransaction('tx-001', 'ingested')

    // Advance clock to create a second time bucket
    clock.tick(15000)
    processor.trackTransaction('tx-002', 'processed')

    const { Stats } = processor._serializeBuckets()
    const bucketsWithTx = Stats.filter(b => b.Transactions !== undefined)
    assert.strictEqual(bucketsWithTx.length, 2)

    // Both buckets should have the same checkpoint ID mapping snapshot
    assert.deepStrictEqual(bucketsWithTx[0].TransactionCheckpointIds, bucketsWithTx[1].TransactionCheckpointIds)
  })
})

describe('getSizeOrZero', () => {
  it('should return the size of a string', () => {
    assert.strictEqual(getSizeOrZero('hello'), 5)
  })

  it('should handle unicode characters', () => {
    // emoji is 4 bytes
    assert.strictEqual(getSizeOrZero('hello 😀'), 10)
  })

  it('should return the size of an ArrayBuffer', () => {
    const buffer = new ArrayBuffer(10)
    assert.strictEqual(getSizeOrZero(buffer), 10)
  })

  it('should return the size of a Buffer', () => {
    const buffer = Buffer.from('hello', 'utf-8')
    assert.strictEqual(getSizeOrZero(buffer), 5)
  })
})

describe('getHeadersSize', () => {
  it('should return 0 for undefined/empty headers', () => {
    assert.strictEqual(getHeadersSize(undefined), 0)
    assert.strictEqual(getHeadersSize({}), 0)
  })

  it('should return the total size of all headers', () => {
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': '100',
    }
    assert.strictEqual(getHeadersSize(headers), 45)
  })
})

describe('getMessageSize', () => {
  it('should return the size of a message', () => {
    const message = {
      key: 'key',
      value: 'value',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '100',
      },
    }
    assert.strictEqual(getMessageSize(message), 53)
  })
})
