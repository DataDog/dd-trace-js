'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')

require('../setup/core')
const {
  TxnTracker,
  setRules,
  encodeExtension,
  decodeExtension,
  FLAG_SAMPLED,
  FLAG_TRACKED,
  FLAG_TRUNCATED,
  MAX_HOPS,
} = require('../../src/datastreams/txn')

const ORIGIN_HASH = Buffer.from('0102030405060708', 'hex')
const CHILD_HASH = Buffer.from('1112131415161718', 'hex')
const ENTRY = Buffer.alloc(8)
const NOW_NS = Date.UTC(2026, 0, 1) * 1e6

/**
 * @param {Partial<ConstructorParameters<typeof TxnTracker>[0]>} [options]
 */
function tracker (options) {
  return new TxnTracker({ sampleRate: 0, rotateSeconds: 5, maxPerSecond: 50, attributes: [], ...options })
}

/**
 * @param {TxnTracker} txn
 * @param {object} [overrides]
 */
function checkpoint (txn, overrides) {
  return txn.onCheckpoint({
    parent: undefined,
    isOrigin: true,
    hash: ORIGIN_HASH,
    parentHash: ENTRY,
    edgeTags: ['direction:in', 'type:http'],
    edgeLatencyNs: 0,
    pathwayLatencyNs: 0,
    nowNs: NOW_NS,
    carrier: {},
    span: null,
    ...overrides,
  })
}

describe('DSM transaction discovery', () => {
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers(Date.UTC(2026, 0, 1))
  })

  afterEach(() => {
    clock.restore()
    sinon.restore()
    setRules('test', undefined)
    setRules('other', undefined)
  })

  describe('extension codec', () => {
    const state = {
      flags: FLAG_SAMPLED | FLAG_TRACKED,
      trailId: Buffer.from('a1b2c3d4e5f60718', 'hex'),
      ruleId: 513,
      hops: [0, 4, 300, 70_000],
    }

    it('round-trips flags, trail id, rule id and hops', () => {
      const bytes = Buffer.concat([Buffer.alloc(20), encodeExtension(state)])

      assert.deepStrictEqual(decodeExtension(bytes, 20), state)
    })

    it('encodes nothing without state', () => {
      assert.strictEqual(encodeExtension(undefined), undefined)
    })

    it('ignores absent, foreign, newer-version and malformed extensions', () => {
      const encoded = encodeExtension(state)
      const newer = Buffer.from(encoded)
      newer[1] = 2
      const foreign = Buffer.from(encoded)
      foreign[0] = 0x00
      const tooManyHops = Buffer.from(encoded)
      tooManyHops[13] = MAX_HOPS + 1

      assert.strictEqual(decodeExtension(Buffer.alloc(20), 20), undefined)
      assert.strictEqual(decodeExtension(Buffer.concat([Buffer.alloc(20), newer]), 20), undefined)
      assert.strictEqual(decodeExtension(Buffer.concat([Buffer.alloc(20), foreign]), 20), undefined)
      assert.strictEqual(decodeExtension(Buffer.concat([Buffer.alloc(20), tooManyHops]), 20), undefined)
      assert.strictEqual(decodeExtension(Buffer.concat([Buffer.alloc(20), encoded.subarray(0, 15)]), 20), undefined)
    })

    it('drops unknown flag bits', () => {
      const encoded = Buffer.from(encodeExtension(state))
      encoded[2] = 0xFF

      assert.strictEqual(decodeExtension(encoded, 0).flags, FLAG_SAMPLED | FLAG_TRACKED | FLAG_TRUNCATED)
    })
  })

  describe('sampling', () => {
    it('samples the first origin of a pathway and records it', () => {
      const txn = tracker()

      const state = checkpoint(txn)

      assert.strictEqual(state.flags, FLAG_SAMPLED)
      assert.deepStrictEqual(state.hops, [0])
      const { TxnRecords, TxnStats } = txn.drain()
      assert.strictEqual(TxnRecords.length, 1)
      assert.strictEqual(TxnRecords[0].Origin, true)
      assert.strictEqual(TxnRecords[0].Sampled, true)
      assert.strictEqual(TxnRecords[0].Hash, ORIGIN_HASH.readBigUInt64LE())
      assert.strictEqual(TxnStats.origins, 1)
      assert.strictEqual(TxnStats.sampled, 1)
    })

    it('samples each pathway again once per rotation window', () => {
      const txn = tracker()

      assert.ok(checkpoint(txn))
      assert.strictEqual(checkpoint(txn, { nowNs: NOW_NS + 4999e6 }), undefined)
      assert.ok(checkpoint(txn, { nowNs: NOW_NS + 5000e6 }))
    })

    it('samples by rate between rotations', () => {
      const random = sinon.stub(Math, 'random')
      const txn = tracker({ sampleRate: 0.05 })
      checkpoint(txn)

      random.returns(0.049)
      assert.ok(checkpoint(txn, { nowNs: NOW_NS + 1e6 }))
      random.returns(0.05)
      assert.strictEqual(checkpoint(txn, { nowNs: NOW_NS + 2e6 }), undefined)
    })

    it('caps sampled origins per second', () => {
      const txn = tracker({ sampleRate: 1, maxPerSecond: 2 })

      assert.ok(checkpoint(txn))
      assert.ok(checkpoint(txn, { nowNs: NOW_NS + 1e6 }))
      assert.strictEqual(checkpoint(txn, { nowNs: NOW_NS + 999e6 }), undefined)
      assert.ok(checkpoint(txn, { nowNs: NOW_NS + 1000e6 }))
    })

    it('ignores unsampled messages without rules', () => {
      const txn = tracker()
      checkpoint(txn)
      txn.drain()

      const state = checkpoint(txn, { isOrigin: false, hash: CHILD_HASH, parentHash: ORIGIN_HASH })

      assert.strictEqual(state, undefined)
      assert.strictEqual(txn.hasRecords, false)
    })
  })

  describe('propagation', () => {
    it('appends each hop latency and keeps the trail id', () => {
      const txn = tracker()
      const origin = checkpoint(txn)

      const child = checkpoint(txn, {
        parent: origin, isOrigin: false, hash: CHILD_HASH, parentHash: ORIGIN_HASH, edgeLatencyNs: 12.4e6,
      })

      assert.deepStrictEqual(child.hops, [0, 12])
      assert.deepStrictEqual(child.trailId, origin.trailId)
      assert.deepStrictEqual(origin.hops, [0])
      const records = txn.drain().TxnRecords
      assert.deepStrictEqual(records.map(record => record.HopsMs), [[0], [0, 12]])
      assert.strictEqual(records[1].ParentHash, ORIGIN_HASH.readBigUInt64LE())
    })

    it('stops at the hop limit and marks the state truncated', () => {
      const txn = tracker()
      let state = { flags: FLAG_SAMPLED, trailId: Buffer.alloc(8), ruleId: 0, hops: [] }
      for (let i = 0; i < MAX_HOPS; i++) {
        state = checkpoint(txn, { parent: state, isOrigin: false, edgeLatencyNs: 1e6 })
      }
      assert.strictEqual(state.flags & FLAG_TRUNCATED, 0)

      state = checkpoint(txn, { parent: state, isOrigin: false, edgeLatencyNs: 1e6 })

      assert.strictEqual(state.hops.length, MAX_HOPS)
      assert.strictEqual(state.flags & FLAG_TRUNCATED, FLAG_TRUNCATED)
    })
  })

  describe('watch rules', () => {
    it('tracks a message whose attribute matches, and carries the flag downstream', () => {
      setRules('test', [{ id: 7, attribute: 'http.header.x-merchant-id', op: 'eq', value: 'acme' }])
      const txn = tracker()
      checkpoint(txn)
      txn.drain()

      const tracked = checkpoint(txn, {
        nowNs: NOW_NS + 1e6, carrier: { 'x-merchant-id': 'acme' },
      })
      const downstream = checkpoint(txn, {
        parent: tracked, isOrigin: false, edgeTags: ['direction:in', 'topic:orders', 'type:kafka'], carrier: {},
      })

      assert.strictEqual(tracked.flags, FLAG_TRACKED)
      assert.strictEqual(tracked.ruleId, 7)
      assert.strictEqual(downstream.flags, FLAG_TRACKED)
      const [first, second] = txn.drain().TxnRecords
      assert.strictEqual(first.TrackingStartedHere, true)
      assert.strictEqual(first.RuleId, 7)
      assert.deepStrictEqual(first.Attributes, { 'http.header.x-merchant-id': 'acme' })
      assert.strictEqual(second.TrackingStartedHere, false)
      assert.strictEqual(second.Tracked, true)
    })

    it('marks a message both sampled and tracked when both apply', () => {
      setRules('test', [{ id: 1, attribute: 'http.header.x-merchant-id', value: 'acme' }])

      const state = checkpoint(tracker(), { carrier: { 'x-merchant-id': 'acme' } })

      assert.strictEqual(state.flags, FLAG_SAMPLED | FLAG_TRACKED)
    })

    it('matches eq, prefix and in', () => {
      setRules('test', [
        { id: 1, attribute: 'kafka.key', op: 'prefix', value: 'ord-9' },
        { id: 2, attribute: 'kafka.header.tenant', op: 'in', values: ['t1', 't2'] },
        { id: 3, attribute: 'kafka.key', op: 'eq', value: 'exact' },
      ])
      const txn = tracker()
      const kafka = (message) => checkpoint(txn, {
        isOrigin: false, edgeTags: ['direction:out', 'topic:orders', 'type:kafka'], carrier: message,
      })

      assert.strictEqual(kafka({ key: Buffer.from('ord-91') }).ruleId, 1)
      assert.strictEqual(kafka({ key: 'x', headers: { tenant: Buffer.from('t2') } }).ruleId, 2)
      assert.strictEqual(kafka({ key: 'exact' }).ruleId, 3)
      assert.strictEqual(kafka({ key: 'ord-8', headers: { tenant: 't3' } }), undefined)
    })

    it('merges rules across configs and drops invalid ones', () => {
      setRules('test', [{ id: 1, attribute: 'kafka.key', value: 'a' }, { id: 0, attribute: 'kafka.key', value: 'b' }])
      setRules('other', [
        { id: 2, attribute: 'kafka.key', op: 'in', values: 'c' },
        { id: 3, attribute: 'kafka.key', value: 'd' },
      ])
      const txn = tracker()
      const kafka = (key) => checkpoint(txn, {
        isOrigin: false, edgeTags: ['direction:out', 'type:kafka'], carrier: { key },
      })

      assert.strictEqual(kafka('a').ruleId, 1)
      assert.strictEqual(kafka('b'), undefined)
      assert.strictEqual(kafka('c'), undefined)
      assert.strictEqual(kafka('d').ruleId, 3)

      setRules('other', undefined)
      assert.strictEqual(kafka('d'), undefined)
    })
  })

  describe('buffer', () => {
    it('reports configured attributes on sampled records', () => {
      const txn = tracker({ attributes: ['http.header.x-order-id', 'http.header.x-missing'] })

      checkpoint(txn, { carrier: { 'x-order-id': ['o-1', 'o-2'] } })

      assert.deepStrictEqual(txn.drain().TxnRecords[0].Attributes, { 'http.header.x-order-id': 'o-1' })
    })

    it('counts records past the buffer bound as dropped', () => {
      const txn = tracker()
      const state = { flags: FLAG_SAMPLED, trailId: Buffer.alloc(8), ruleId: 0, hops: [] }
      for (let i = 0; i <= 10_000; i++) checkpoint(txn, { parent: state, isOrigin: false })

      const { TxnRecords, TxnDropped } = txn.drain()

      assert.strictEqual(TxnRecords.length, 10_000)
      assert.strictEqual(TxnDropped, 1)
    })

    it('drains into payload fields and empties the buffer', () => {
      const txn = tracker()
      checkpoint(txn)

      const fields = txn.drain()

      assert.deepStrictEqual(Object.keys(fields), ['TxnRecords', 'TxnDropped', 'TxnStats'])
      assert.strictEqual(fields.TxnDropped, 0)
      assert.strictEqual(txn.hasRecords, false)
      assert.deepStrictEqual(txn.drain().TxnRecords, [])
    })
  })
})
