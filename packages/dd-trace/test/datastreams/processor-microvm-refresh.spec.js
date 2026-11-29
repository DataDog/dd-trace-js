'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const { channel } = require('dc-polyfill')

require('../setup/core')

const load = proxyquire.noPreserveCache()
const identityRefreshChannel = channel('datadog:identity:refresh')

/**
 * @param {string} topic
 * @param {number} currentTimestamp
 * @returns {object}
 */
function checkpoint (topic, currentTimestamp) {
  return {
    currentTimestamp,
    hash: Buffer.from(topic.padEnd(8, '0').slice(0, 8)),
    parentHash: Buffer.alloc(8),
    edgeTags: ['direction:out', `topic:${topic}`, 'type:kafka'],
    edgeLatencyNs: 1e6,
    pathwayLatencyNs: 1e6,
    payloadSize: 10,
  }
}

describe('DataStreamsProcessor on a MicroVM identity refresh', () => {
  let clock
  let processor
  let writer

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    writer = { flush: sinon.stub() }
    const { DataStreamsProcessor } = load('../../src/datastreams/processor', {
      './writer': { DataStreamsWriter: sinon.stub().returns(writer) },
    })
    processor = new DataStreamsProcessor({
      dsmEnabled: true,
      env: 'test',
      service: 'test-service',
      tags: { tag: 'before' },
      flushInterval: 10_000,
    })
  })

  afterEach(() => {
    clock.restore()
  })

  /**
   * @returns {string[]} Edge tags of every stats point in the last flushed payload
   */
  function flushedTopics () {
    return writer.flush.lastCall.args[0].Stats
      .flatMap(bucket => bucket.Stats.map(point => point.EdgeTags.find(tag => tag.startsWith('topic:'))))
  }

  it('does not flush checkpoints, offsets or transactions recorded before the refresh', () => {
    processor.recordCheckpoint(checkpoint('before', Date.now() * 1e6))
    processor.recordOffset({ timestamp: Date.now() * 1e6, type: 'kafka_commit', topic: 'before', offset: 1 })
    processor.trackTransaction('tx-before', 'checkpoint-before')

    identityRefreshChannel.publish({ tags: { tag: 'after' } })
    clock.tick(10_000)

    sinon.assert.notCalled(writer.flush)
  })

  it('flushes only the checkpoints recorded after the refresh', () => {
    processor.recordCheckpoint(checkpoint('before', Date.now() * 1e6))

    identityRefreshChannel.publish({ tags: { tag: 'after' } })
    processor.recordCheckpoint(checkpoint('after', Date.now() * 1e6))
    clock.tick(10_000)

    sinon.assert.calledOnce(writer.flush)
    assert.deepStrictEqual(flushedTopics(), ['topic:after'])
  })

  it('flushes every checkpoint with the original tags without a refresh', () => {
    processor.recordCheckpoint(checkpoint('first', Date.now() * 1e6))
    processor.recordCheckpoint(checkpoint('second', Date.now() * 1e6))
    clock.tick(10_000)

    assert.deepStrictEqual(flushedTopics(), ['topic:first', 'topic:second'])
    assert.deepStrictEqual(writer.flush.lastCall.args[0].Tags, ['tag:before'])
  })
})
