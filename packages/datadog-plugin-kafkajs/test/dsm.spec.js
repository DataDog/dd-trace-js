'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter, once } = require('node:events')
const { inspect } = require('node:util')
const { describe, it, beforeEach, afterEach } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { withVersions } = require('../../dd-trace/test/setup/mocha')
const agent = require('../../dd-trace/test/plugins/agent')

const DataStreamsContext = require('../../dd-trace/src/datastreams/context')
const { computePathwayHash } = require('../../dd-trace/src/datastreams/pathway')
const { ENTRY_PARENT_HASH, DataStreamsProcessor } = require('../../dd-trace/src/datastreams/processor')
const processTags = require('../../dd-trace/src/process-tags')
const propagationHash = require('../../dd-trace/src/propagation-hash')
const { FLAG_TRACKED, setRules } = require('../../dd-trace/src/datastreams/txn')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { createTopicWithRetry } = require('./helpers')

const testKafkaClusterId = '5L6g3nShT-eMCtK--X86sw'

const getDsmPathwayHash = (testTopic, isProducer, parentHash) => {
  const edgeTags = isProducer
    ? ['direction:out', 'topic:' + testTopic, 'type:kafka']
    : ['direction:in', 'group:test-group', 'topic:' + testTopic, 'type:kafka']
  edgeTags.push(`kafka_cluster_id:${testKafkaClusterId}`)
  edgeTags.sort()
  const processTagsForHash = propagationHash.isEnabled() ? processTags.serialized : undefined
  return computePathwayHash(
    'test', 'tester', edgeTags, parentHash, processTagsForHash, propagationHash.getContainerTagsHash()
  )
}

describe('Plugin', () => {
  describe('kafkajs', function () {
    this.timeout(10000)

    afterEach(() => {
      return agent.close()
    })

    withVersions('kafkajs', 'kafkajs', (version) => {
      let kafka
      let admin
      let tracer
      let Kafka
      let expectedProducerHash
      let expectedConsumerHash
      let testTopic
      let topicAIn
      let topicAOut
      let topicBIn
      let topicBOut

      describe('data stream monitoring', () => {
        const messages = [{ key: 'key1', value: 'test2' }]

        afterEach(() => {
          delete process.env.DD_DATA_STREAMS_ENABLED
        })

        beforeEach(async () => {
          process.env.DD_DATA_STREAMS_ENABLED = 'true'
          tracer = await agent.load('kafkajs')
          const lib = require(`../../../versions/kafkajs@${version}`).get()
          Kafka = lib.Kafka
          kafka = new Kafka({
            clientId: `kafkajs-test-${version}`,
            brokers: ['127.0.0.1:9092'],
            logLevel: lib.logLevel.WARN,
          })
          testTopic = `test-topic-${randomUUID()}`
          topicAIn = `topic-a-in-${randomUUID()}`
          topicAOut = `topic-a-out-${randomUUID()}`
          topicBIn = `topic-b-in-${randomUUID()}`
          topicBOut = `topic-b-out-${randomUUID()}`
          admin = kafka.admin()
          await createTopicWithRetry(admin, {
            waitForLeaders: true,
            topics: [testTopic, topicAIn, topicAOut, topicBIn, topicBOut].map(topic => ({
              topic,
              numPartitions: 1,
              replicationFactor: 1,
            })),
          })
          await admin.disconnect()
          expectedProducerHash = getDsmPathwayHash(testTopic, true, ENTRY_PARENT_HASH)
          expectedConsumerHash = getDsmPathwayHash(testTopic, false, expectedProducerHash)
        })

        describe('checkpoints', () => {
          let consumer
          let setDataStreamsContextSpy

          beforeEach(async () => {
            tracer.init()
            tracer.use('kafkajs', { dsmEnabled: true })
            consumer = kafka.consumer({ groupId: 'test-group' })
            await consumer.connect()
            await consumer.subscribe({ topic: testTopic, fromBeginning: true })
            setDataStreamsContextSpy = sinon.spy(DataStreamsContext, 'setDataStreamsContext')
          })

          afterEach(async () => {
            setDataStreamsContextSpy.restore()
            await consumer.disconnect()
          })

          it('Should set a checkpoint on produce', async () => {
            const messages = [{ key: 'consumerDSM1', value: 'test2' }]
            await sendMessages(kafka, testTopic, messages)
            assert.strictEqual(setDataStreamsContextSpy.args[0][0].hash, expectedProducerHash)
          })

          it('Should set one checkpoint per topic on sendBatch', async () => {
            const expectedAHash = getDsmPathwayHash(topicAOut, true, ENTRY_PARENT_HASH)
            const expectedBHash = getDsmPathwayHash(topicBOut, true, ENTRY_PARENT_HASH)

            const producer = kafka.producer()
            await producer.connect()
            await producer.sendBatch({
              topicMessages: [
                { topic: topicAOut, messages: [{ key: 'a', value: 'va' }] },
                { topic: topicBOut, messages: [{ key: 'b', value: 'vb' }] },
              ],
            })
            await producer.disconnect()

            const hashes = setDataStreamsContextSpy.getCalls().map(call => call.args[0].hash)
            assert.ok(hashes.includes(expectedAHash), `missing DSM checkpoint for ${topicAOut}`)
            assert.ok(hashes.includes(expectedBHash), `missing DSM checkpoint for ${topicBOut}`)
          })

          it('Should set a checkpoint on consume (eachMessage)', async () => {
            const runArgs = []
            await consumer.run({
              eachMessage: async () => {
                runArgs.push(setDataStreamsContextSpy.lastCall.args[0])
              },
            })
            await sendMessages(kafka, testTopic, messages)
            await consumer.disconnect()
            for (const runArg of runArgs) {
              assert.strictEqual(runArg.hash, expectedConsumerHash)
            }
          })

          it('Should set a checkpoint on consume (eachBatch)', async () => {
            const runArgs = []
            await consumer.run({
              eachBatch: async () => {
                runArgs.push(setDataStreamsContextSpy.lastCall.args[0])
              },
            })
            await sendMessages(kafka, testTopic, messages)
            await consumer.disconnect()
            for (const runArg of runArgs) {
              assert.strictEqual(runArg.hash, expectedConsumerHash)
            }
          })

          it('Should set a message payload size when producing a message', async () => {
            const messages = [{ key: 'key1', value: 'test2' }]
            if (DataStreamsProcessor.prototype.recordCheckpoint.isSinonProxy) {
              DataStreamsProcessor.prototype.recordCheckpoint.restore()
            }
            const recordCheckpointSpy = sinon.spy(DataStreamsProcessor.prototype, 'recordCheckpoint')
            await sendMessages(kafka, testTopic, messages)
            assert.ok(
              Object.hasOwn(recordCheckpointSpy.args[0][0], 'payloadSize'),
              `Available keys: ${inspect(Object.keys(recordCheckpointSpy.args[0][0]))}`
            )
            recordCheckpointSpy.restore()
          })

          it('Should set a message payload size when consuming a message', async () => {
            const messages = [{ key: 'key1', value: 'test2' }]
            if (DataStreamsProcessor.prototype.recordCheckpoint.isSinonProxy) {
              DataStreamsProcessor.prototype.recordCheckpoint.restore()
            }
            const recordCheckpointSpy = sinon.spy(DataStreamsProcessor.prototype, 'recordCheckpoint')
            const consumption = new EventEmitter()
            try {
              await consumer.run({
                eachMessage: async () => consumption.emit('complete', recordCheckpointSpy.lastCall?.args[0]),
              })
              const [[checkpoint]] = await Promise.all([
                once(consumption, 'complete'),
                sendMessages(kafka, testTopic, messages),
              ])
              assert.ok(checkpoint, 'Expected a consume checkpoint')
              assert.ok(
                checkpoint.edgeTags.includes('direction:in'),
                `Available tags: ${inspect(checkpoint.edgeTags)}`
              )
              assert.ok(
                Object.hasOwn(checkpoint, 'payloadSize'),
                `Available keys: ${inspect(Object.keys(checkpoint))}`
              )
            } finally {
              recordCheckpointSpy.restore()
            }
          })
        })

        describe('transaction watch rules', () => {
          let consumer
          let setCheckpointSpy

          beforeEach(async () => {
            await agent.close()
            process.env.DD_DATA_STREAMS_TXN_ENABLED = 'true'
            tracer = await agent.load('kafkajs')
            tracer.init()
            tracer.use('kafkajs', { dsmEnabled: true })
            setRules('test', [{ id: 5, attribute: 'kafka.key', op: 'eq', value: 'watched' }])
            consumer = kafka.consumer({ groupId: 'test-group' })
            await consumer.connect()
            await consumer.subscribe({ topic: testTopic, fromBeginning: true })
            setCheckpointSpy = sinon.spy(DataStreamsProcessor.prototype, 'setCheckpoint')
          })

          afterEach(async () => {
            setCheckpointSpy.restore()
            setRules('test', undefined)
            delete process.env.DD_DATA_STREAMS_TXN_ENABLED
            await consumer.disconnect()
          })

          it('tracks a message whose key matches from produce to consume', async () => {
            const consumed = new Promise(resolve => {
              let count = 0
              consumer.run({ eachMessage: async () => { if (++count === 2) resolve() } })
            })

            await sendMessages(kafka, testTopic, [{ key: 'watched', value: 'a' }, { key: 'other', value: 'b' }])
            await consumed

            const calls = setCheckpointSpy.getCalls()
            const byKey = (direction, key) => calls.find(call =>
              call.args[0][0] === `direction:${direction}` && String(call.args[5]?.key) === key
            ).returnValue
            const produced = byKey('out', 'watched')
            const received = byKey('in', 'watched')
            assert.strictEqual(produced.txn.flags & FLAG_TRACKED, FLAG_TRACKED)
            assert.strictEqual(received.txn.ruleId, 5)
            assert.deepStrictEqual(received.txn.trailId, produced.txn.trailId)
            assert.strictEqual(received.txn.hops.length, 2)
            assert.strictEqual((byKey('in', 'other').txn?.flags ?? 0) & FLAG_TRACKED, 0)
          })
        })

        describe('concurrent context isolation', function () {
          this.timeout(30000)
          let setCheckpointSpy
          let consumerA
          let consumerB
          let producer

          beforeEach(async () => {
            tracer.init()
            tracer.use('kafkajs', { dsmEnabled: true })
            setCheckpointSpy = sinon.spy(DataStreamsProcessor.prototype, 'setCheckpoint')
          })

          afterEach(async () => {
            setCheckpointSpy.restore()
            if (consumerA) await consumerA.disconnect()
            if (consumerB) await consumerB.disconnect()
            if (producer) await producer.disconnect()
          })

          it('Should maintain separate DSM context for interleaved consume-produce flows', async () => {
            producer = kafka.producer()
            await producer.connect()

            // Synchronization: both consumers must enter eachMessage before either produces.
            let resolveAEntered, resolveBEntered, resolveAllDone
            const aEntered = new Promise(resolve => { resolveAEntered = resolve })
            const bEntered = new Promise(resolve => { resolveBEntered = resolve })
            let doneCount = 0
            const allDone = new Promise(resolve => { resolveAllDone = resolve })

            consumerA = kafka.consumer({ groupId: 'test-group-a' })
            await consumerA.connect()
            await consumerA.subscribe({ topic: topicAIn, fromBeginning: true })
            await consumerA.run({
              eachMessage: async () => {
                resolveAEntered()
                await bEntered // wait for B to also consume (DSM checkpoint set)
                await producer.send({ topic: topicAOut, messages: [{ key: 'a', value: 'from-a' }] })
                if (++doneCount === 2) resolveAllDone()
              },
            })

            consumerB = kafka.consumer({ groupId: 'test-group-b' })
            await consumerB.connect()
            await consumerB.subscribe({ topic: topicBIn, fromBeginning: true })
            await consumerB.run({
              eachMessage: async () => {
                resolveBEntered()
                await aEntered // wait for A to also consume
                await producer.send({ topic: topicBOut, messages: [{ key: 'b', value: 'from-b' }] })
                if (++doneCount === 2) resolveAllDone()
              },
            })

            await sendMessages(kafka, topicAIn, [{ key: 'a', value: 'msg-a' }])
            await sendMessages(kafka, topicBIn, [{ key: 'b', value: 'msg-b' }])

            await allDone

            const calls = setCheckpointSpy.getCalls()
            const checkpoint = (dir, topic) => calls.find(c =>
              c.args[0].includes(`direction:${dir}`) && c.args[0].includes(`topic:${topic}`)
            )

            const consumeA = checkpoint('in', topicAIn)
            const consumeB = checkpoint('in', topicBIn)
            const produceA = checkpoint('out', topicAOut)
            const produceB = checkpoint('out', topicBOut)

            assert.ok(produceA?.args[2], 'Process A produce should have a parent DSM context')
            assert.ok(produceB?.args[2], 'Process B produce should have a parent DSM context')
            assert.deepStrictEqual(produceA.args[2].hash, consumeA.returnValue.hash)
            assert.deepStrictEqual(produceB.args[2].hash, consumeB.returnValue.hash)
          })
        })

        describe('backlogs', () => {
          let consumer
          let setOffsetSpy

          beforeEach(async () => {
            tracer.init()
            tracer.use('kafkajs', { dsmEnabled: true })
            consumer = kafka.consumer({ groupId: 'test-group' })
            await consumer.connect()
            await consumer.subscribe({ topic: testTopic, fromBeginning: true })
            setOffsetSpy = sinon.spy(tracer._tracer._dataStreamsProcessor, 'setOffset')
          })

          afterEach(async () => {
            setOffsetSpy.restore()
            await consumer.disconnect()
          })

          if (semver.intersects(version, '>=1.10')) {
            it('Should add backlog on consumer explicit commit', async () => {
              // Send a message, consume it, and record the last consumed offset
              let commitMeta
              const deferred = {}
              deferred.promise = new Promise((resolve, reject) => {
                deferred.resolve = resolve
                deferred.reject = reject
              })
              await consumer.run({
                eachMessage: async payload => {
                  const { topic, partition, message } = payload
                  commitMeta = {
                    topic,
                    partition,
                    offset: Number(message.offset),
                  }
                  deferred.resolve()
                },
                autoCommit: false,
              })
              await sendMessages(kafka, testTopic, messages)
              await deferred.promise
              await consumer.disconnect() // Flush ongoing `eachMessage` calls
              for (const call of setOffsetSpy.getCalls()) {
                assert.notStrictEqual(call.args[0]?.type, 'kafka_commit')
              }

              /**
               * No choice but to reinitialize everything, because the only way to flush eachMessage
               * calls is to disconnect.
               */
              consumer.connect()
              await sendMessages(kafka, testTopic, messages)
              await consumer.run({ eachMessage: async () => {}, autoCommit: false })
              setOffsetSpy.resetHistory()
              await consumer.commitOffsets([commitMeta])
              await consumer.disconnect()

              // Check our work
              const runArg = setOffsetSpy.lastCall.args[0]
              sinon.assert.calledOnce(setOffsetSpy)
              assert.strictEqual(runArg?.offset, commitMeta.offset)
              assert.strictEqual(runArg?.partition, commitMeta.partition)
              assert.strictEqual(runArg?.topic, commitMeta.topic)
              assertObjectContains(runArg, {
                type: 'kafka_commit',
                consumer_group: 'test-group',
                kafka_cluster_id: testKafkaClusterId,
              })
            })
          }

          it('Should add backlog on producer response', async () => {
            await sendMessages(kafka, testTopic, messages)
            sinon.assert.calledOnce(setOffsetSpy)
            const runArg = setOffsetSpy.lastCall.args[0]
            assert.strictEqual(runArg.topic, testTopic)
            assert.strictEqual(runArg.kafka_cluster_id, testKafkaClusterId)
          })

          it('Should add one backlog per response item on sendBatch (no N x M duplication)', async () => {
            const producer = kafka.producer()
            await producer.connect()
            await producer.sendBatch({
              topicMessages: [
                { topic: topicAOut, messages: [{ key: 'a', value: 'va' }] },
                { topic: topicBOut, messages: [{ key: 'b', value: 'vb' }] },
              ],
            })
            await producer.disconnect()

            const produceCalls = setOffsetSpy.getCalls()
              .filter(call => call.args[0]?.type === 'kafka_produce')
            const topics = produceCalls.map(call => call.args[0].topic).sort()
            assert.deepStrictEqual(topics, [topicAOut, topicBOut].sort())
          })
        })
      })
    })
  })
})

async function sendMessages (kafka, topic, messages) {
  const producer = kafka.producer()
  await producer.connect()
  await producer.send({
    topic,
    messages,
  })
  await producer.disconnect()
}
