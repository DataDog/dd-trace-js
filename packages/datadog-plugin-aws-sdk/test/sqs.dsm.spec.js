'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { computePathwayHash } = require('../../dd-trace/src/datastreams/pathway')
const { ENTRY_PARENT_HASH } = require('../../dd-trace/src/datastreams/processor')
const processTags = require('../../dd-trace/src/process-tags')
const propagationHash = require('../../dd-trace/src/propagation-hash')
const agent = require('../../dd-trace/test/plugins/agent')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { callViaCallback, callViaPromise, setup, withAwsSdkVersions } = require('./spec_helpers')

const getQueueParams = (queueName) => {
  return {
    QueueName: queueName,
    Attributes: {
      MessageRetentionPeriod: '86400',
    },
  }
}

describe('Plugin', () => {
  describe('aws-sdk (sqs)', function () {
    this.timeout(10000)
    setup()

    withAwsSdkVersions('@aws-sdk/client-sqs', (version, moduleName, resolvedVersion) => {
      let AWS
      let sqs
      let queueNameDSM
      let queueNameDSMConsumerOnly
      let queueOptionsDsm
      let queueOptionsDsmConsumerOnly
      let QueueUrlDsm
      let QueueUrlDsmConsumerOnly
      let tracer

      const sqsClientName = moduleName !== 'aws-sdk' ? '@aws-sdk/client-sqs' : 'aws-sdk'
      // AWS SDK v2 added `.promise()` in 2.3.0; older v2 releases have no promise API to exercise.
      const promisesSupported = moduleName !== 'aws-sdk' || semver.gte(resolvedVersion, '2.3.0')

      beforeEach(() => {
        const id = randomUUID()
        queueNameDSM = `SQS_QUEUE_NAME_DSM-${id}`
        queueNameDSMConsumerOnly = `SQS_QUEUE_NAME_DSM_CONSUMER_ONLY-${id}`
        queueOptionsDsm = getQueueParams(queueNameDSM)
        queueOptionsDsmConsumerOnly = getQueueParams(queueNameDSMConsumerOnly)
        QueueUrlDsm = `http://127.0.0.1:4566/00000000000000000000/${queueNameDSM}`
        QueueUrlDsmConsumerOnly = `http://127.0.0.1:4566/00000000000000000000/${queueNameDSMConsumerOnly}`
      })

      describe('data stream monitoring', () => {
        let expectedProducerHash
        let expectedConsumerHash
        let consumerHash
        let nowStub

        before(() => {
          process.env.DD_DATA_STREAMS_ENABLED = 'true'
          tracer = require('../../dd-trace')
          tracer.use('aws-sdk', { sqs: { dsmEnabled: true } })
        })

        before(async () => {
          return agent.load('aws-sdk', {
            sqs: {
              dsmEnabled: true,
            },
          },
          { dsmEnabled: true })
        })

        before(() => {
          AWS = require(`../../../versions/${sqsClientName}@${version}`).get()
          sqs = new AWS.SQS({ endpoint: 'http://127.0.0.1:4566', region: 'us-east-1' })
        })

        beforeEach(() => {
          const processTagsForHash = propagationHash.isEnabled() ? processTags.serialized : undefined
          const containerTagsHash = propagationHash.getContainerTagsHash()
          const producerHash = computePathwayHash(
            'test',
            'tester',
            ['direction:out', 'topic:' + queueNameDSM, 'type:sqs'],
            ENTRY_PARENT_HASH,
            processTagsForHash,
            containerTagsHash
          )

          expectedProducerHash = producerHash.readBigUInt64LE(0).toString()
          consumerHash = computePathwayHash(
            'test',
            'tester',
            ['direction:in', 'topic:' + queueNameDSM, 'type:sqs'],
            producerHash,
            processTagsForHash,
            containerTagsHash
          )
          expectedConsumerHash = consumerHash.readBigUInt64LE(0).toString()
        })

        beforeEach(done => {
          sqs.createQueue(queueOptionsDsm, (err, res) => err ? done(err) : done())
        })

        beforeEach(done => {
          sqs.createQueue(queueOptionsDsmConsumerOnly, (err, res) => err ? done(err) : done())
        })

        afterEach(done => {
          sqs.deleteQueue({ QueueUrl: QueueUrlDsm }, done)
        })

        afterEach(done => {
          sqs.deleteQueue({ QueueUrl: QueueUrlDsmConsumerOnly }, done)
        })

        after(() => {
          return agent.close()
        })

        afterEach(() => {
          try {
            nowStub.restore()
          } catch {
            // pass
          }
          agent.reload('aws-sdk', { kinesis: { dsmEnabled: true } }, { dsmEnabled: true })
        })

        it('Should set pathway hash tag on a span when producing', async () => {
          const tracePromise = agent.assertFirstTraceSpan({
            meta: {
              'pathway.hash': expectedProducerHash,
            },
          }, { spanResourceMatch: /^sendMessage / })

          await Promise.all([
            tracePromise,
            callViaCallback(sqs, 'sendMessage', {
              MessageBody: 'test DSM',
              QueueUrl: QueueUrlDsm,
            }),
          ])
        })

        it('Should set pathway hash tag on a span when consuming', async () => {
          await callViaCallback(sqs, 'sendMessage', {
            MessageBody: 'test DSM',
            QueueUrl: QueueUrlDsm,
          })

          const tracePromise = agent.assertSomeTraces(traces => {
            const span = traces.flat().find(span => span.name === 'aws.response')
            assert.ok(span)
            assertObjectContains(span.meta, {
              'pathway.hash': expectedConsumerHash,
            })
          })

          await Promise.all([
            tracePromise,
            callViaCallback(sqs, 'receiveMessage', {
              QueueUrl: QueueUrlDsm,
              MessageAttributeNames: ['.*'],
            }),
          ])
        })

        if (promisesSupported) {
          it('Should set pathway hash tag on the consumer span when promises are used over a callback',
            async () => {
              let consumeSpanMeta = {}
              const tracePromise = agent.assertSomeTraces(traces => {
                const span = traces[0][0]

                if (span.name === 'aws.response') {
                  consumeSpanMeta = span.meta
                }

                assertObjectContains(consumeSpanMeta, {
                  'pathway.hash': expectedConsumerHash,
                })
              })

              await Promise.all([
                tracePromise,
                (async () => {
                  await callViaPromise(sqs, 'sendMessage', { MessageBody: 'test DSM', QueueUrl: QueueUrlDsm })
                  await callViaPromise(sqs, 'receiveMessage', { QueueUrl: QueueUrlDsm, MessageAttributeNames: ['.*'] })
                })(),
              ])
            })
        }

        it('Should emit DSM stats to the agent when sending a message', done => {
          agent.expectPipelineStats(dsmStats => {
            let statsPointsReceived = 0
            // we should have 1 dsm stats points
            dsmStats.forEach((timeStatsBucket) => {
              if (timeStatsBucket && timeStatsBucket.Stats) {
                timeStatsBucket.Stats.forEach((statsBuckets) => {
                  statsPointsReceived += statsBuckets.Stats.length
                })
              }
            })
            assert.ok(statsPointsReceived >= 1, `Expected ${statsPointsReceived} >= 1`)
            assert.strictEqual(agent.dsmStatsExist(agent, expectedProducerHash), true)
          }).then(done, done)

          sqs.sendMessage({ MessageBody: 'test DSM', QueueUrl: QueueUrlDsm }, () => {})
        })

        it('continues the pathway inside the receive callback and isolates the caller', async () => {
          const unrelatedQueueName = queueNameDSM + '-unrelated'
          const unrelatedQueueUrl = QueueUrlDsm + '-unrelated'

          await callViaCallback(sqs, 'createQueue', getQueueParams(unrelatedQueueName))
          try {
            await callViaCallback(sqs, 'sendMessage', { MessageBody: 'source', QueueUrl: QueueUrlDsm })

            const handled = new Promise((resolve, reject) => {
              sqs.receiveMessage({ QueueUrl: QueueUrlDsm, MessageAttributeNames: ['.*'] }, (error, result) => {
                if (error) return reject(error)
                callViaCallback(sqs, 'sendMessage', {
                  MessageBody: result.Messages[0].Body,
                  QueueUrl: QueueUrlDsmConsumerOnly,
                }).then(resolve, reject)
              })
            })
            await handled.then(() => callViaCallback(sqs, 'sendMessage', {
              MessageBody: 'unrelated',
              QueueUrl: unrelatedQueueUrl,
            }))

            const [forwarded, unrelated] = await Promise.all([
              getReceivedPathwayHash(QueueUrlDsmConsumerOnly),
              getReceivedPathwayHash(unrelatedQueueUrl),
            ])
            assert.strictEqual(forwarded, forwardHash(consumerHash))
            assert.strictEqual(unrelated, forwardHash(ENTRY_PARENT_HASH, unrelatedQueueName))
          } finally {
            await callViaCallback(sqs, 'deleteQueue', { QueueUrl: unrelatedQueueUrl })
          }
        })

        if (moduleName === 'aws-sdk') {
          it('restores the SDK completion listener scope after the receive callback', async () => {
            await callViaCallback(sqs, 'sendMessage', { MessageBody: 'source', QueueUrl: QueueUrlDsm })
            tracer.use('aws-sdk', { sqs: { dsmEnabled: true, consumer: false } })

            try {
              await new Promise((resolve, reject) => {
                const request = sqs.receiveMessage({ QueueUrl: QueueUrlDsm, MessageAttributeNames: ['.*'] })
                request.send(error => {
                  if (error) reject(error)
                })
                request.on('complete', () => {
                  callViaCallback(sqs, 'sendMessage', {
                    QueueUrl: QueueUrlDsmConsumerOnly,
                    MessageBody: 'completion listener',
                  }).then(resolve, reject)
                })
              })
              assert.strictEqual(await getReceivedPathwayHash(QueueUrlDsmConsumerOnly), forwardHash(ENTRY_PARENT_HASH))
            } finally {
              tracer.use('aws-sdk', { sqs: { dsmEnabled: true } })
            }
          })
        }

        it('keeps the callback scope when the receive returns a batch', async () => {
          for (const MessageBody of ['first', 'second']) {
            await callViaCallback(sqs, 'sendMessage', { MessageBody, QueueUrl: QueueUrlDsm })
          }

          const handled = new Promise((resolve, reject) => {
            sqs.receiveMessage({
              QueueUrl: QueueUrlDsm,
              MessageAttributeNames: ['.*'],
              MaxNumberOfMessages: 2,
            }, (error, { Messages } = {}) => {
              if (error) return reject(error)
              callViaCallback(sqs, 'sendMessage', {
                QueueUrl: QueueUrlDsmConsumerOnly,
                MessageBody: 'processed batch',
              }).then(() => resolve(Messages?.length), reject)
            })
          })
          assert.strictEqual(await handled, 2)
          assert.strictEqual(await getReceivedPathwayHash(QueueUrlDsmConsumerOnly), forwardHash(ENTRY_PARENT_HASH))
        })

        if (moduleName !== 'aws-sdk' && semver.satisfies(resolvedVersion, '^3.1148.0')) {
          it('continues the pathway inside a sqs-consumer handler after a pre-receive hook', async () => {
            const { Consumer } = require('../../../versions/sqs-consumer@15.0.5').get()
            await callViaCallback(sqs, 'sendMessage', { MessageBody: 'source', QueueUrl: QueueUrlDsm })

            let consumer
            const handled = new Promise((resolve, reject) => {
              consumer = Consumer.create({
                sqs,
                queueUrl: QueueUrlDsm,
                messageAttributeNames: ['.*'],
                preReceiveMessageCallback: () => Promise.resolve(),
                async handleMessage (message) {
                  try {
                    await callViaCallback(sqs, 'sendMessage', {
                      MessageBody: message.Body,
                      QueueUrl: QueueUrlDsmConsumerOnly,
                    })
                    resolve()
                  } catch (error) {
                    reject(error)
                  }
                },
              })
              consumer.on('error', reject)
            })
            try {
              consumer.start()
              await handled
              assert.strictEqual(await getReceivedPathwayHash(QueueUrlDsmConsumerOnly), forwardHash(consumerHash))
            } finally {
              consumer.stop({ abort: true })
            }
          })
        }

        async function getReceivedPathwayHash (QueueUrl) {
          const { Messages } = await callViaCallback(sqs, 'receiveMessage', {
            QueueUrl,
            MessageAttributeNames: ['_datadog'],
          })
          assert.strictEqual(Messages?.length, 1)
          const carrier = JSON.parse(Messages[0].MessageAttributes._datadog.StringValue)
          return Buffer.from(carrier['dd-pathway-ctx-base64'], 'base64').readBigUInt64LE(0).toString()
        }

        function forwardHash (parent, queue = queueNameDSMConsumerOnly) {
          return computePathwayHash(
            'test',
            'tester',
            ['direction:out', 'topic:' + queue, 'type:sqs'],
            parent,
            propagationHash.isEnabled() ? processTags.serialized : undefined,
            propagationHash.getContainerTagsHash()
          ).readBigUInt64LE(0).toString()
        }

        it('Should emit DSM stats to the agent when receiving a message', done => {
          agent.expectPipelineStats(dsmStats => {
            let statsPointsReceived = 0
            // we should have 2 dsm stats points
            dsmStats.forEach((timeStatsBucket) => {
              if (timeStatsBucket && timeStatsBucket.Stats) {
                timeStatsBucket.Stats.forEach((statsBuckets) => {
                  statsPointsReceived += statsBuckets.Stats.length
                })
              }
            })
            assert.ok(statsPointsReceived >= 2, `Expected ${statsPointsReceived} >= 2`)
            assert.strictEqual(agent.dsmStatsExist(agent, expectedConsumerHash), true)
          }, { timeoutMs: 5000 }).then(done, done)

          sqs.sendMessage({ MessageBody: 'test DSM', QueueUrl: QueueUrlDsm }, () => {
            sqs.receiveMessage({ QueueUrl: QueueUrlDsm, MessageAttributeNames: ['.*'] }, () => {})
          })
        })

        it('Should emit DSM stats when receiving a message when the producer was not instrumented', done => {
          agent.expectPipelineStats(dsmStats => {
            let statsPointsReceived = 0
            // we should have 2 dsm stats points
            dsmStats.forEach((timeStatsBucket) => {
              if (timeStatsBucket && timeStatsBucket.Stats) {
                timeStatsBucket.Stats.forEach((statsBuckets) => {
                  statsPointsReceived += statsBuckets.Stats.length
                })
              }
            })
            assert.strictEqual(statsPointsReceived, 1)
            assert.strictEqual(agent.dsmStatsExistWithParentHash(agent, '0'), true)
          }).then(done, done)

          agent.reload('aws-sdk', { sqs: { dsmEnabled: false } }, { dsmEnabled: false })
          sqs.sendMessage({ MessageBody: 'test DSM', QueueUrl: QueueUrlDsmConsumerOnly }, () => {
            agent.reload('aws-sdk', { sqs: { dsmEnabled: true } }, { dsmEnabled: true })
            sqs.receiveMessage({ QueueUrl: QueueUrlDsmConsumerOnly, MessageAttributeNames: ['.*'] }, () => {})
          })
        })

        it('Should emit DSM stats to the agent when sending batch messages', done => {
          // we need to stub Date.now() to ensure a new stats bucket is created for each call
          // otherwise, all stats checkpoints will be combined into a single stats points
          let now = Date.now()
          nowStub = sinon.stub(Date, 'now')
          nowStub.callsFake(() => {
            now += 1000000
            return now
          })

          agent.expectPipelineStats(dsmStats => {
            let statsPointsReceived = 0
            // we should have 3 dsm stats points
            dsmStats.forEach((timeStatsBucket) => {
              if (timeStatsBucket && timeStatsBucket.Stats) {
                timeStatsBucket.Stats.forEach((statsBuckets) => {
                  statsPointsReceived += statsBuckets.Stats.length
                })
              }
            })
            assert.ok(statsPointsReceived >= 3, `Expected ${statsPointsReceived} >= 3`)
            assert.strictEqual(agent.dsmStatsExist(agent, expectedProducerHash), true)
          }).then(done, done)

          sqs.sendMessageBatch(
            {
              Entries: [
                {
                  Id: '1',
                  MessageBody: 'test DSM 1',
                },
                {
                  Id: '2',
                  MessageBody: 'test DSM 2',
                },
                {
                  Id: '3',
                  MessageBody: 'test DSM 3',
                },
              ],
              QueueUrl: QueueUrlDsm,
            }, () => {
              nowStub.restore()
            })
        })

        it('starts the consumer span for a batch receive whose later entries carry only DSM context',
          async () => {
            // With batchPropagationEnabled off (the default) only the first sendMessageBatch entry
            // carries trace context; the rest carry a DSM-only `_datadog` that extracts to null. The
            // multi-message receive must skip those rather than pass a null context to span.addLink,
            // which previously threw and dropped the consumer span.
            const consumerPromise = agent.assertSomeTraces(traces => {
              let consumerSpan
              for (const trace of traces) {
                for (const span of trace) {
                  if (span.name === 'aws.response') consumerSpan = span
                }
              }
              if (consumerSpan === undefined) throw new Error('no consumer span yet')
              assert.strictEqual(consumerSpan.meta['span.kind'], 'server')
            }, { timeoutMs: 5000 })

            const drive = (async () => {
              await new Promise((resolve, reject) => {
                sqs.sendMessageBatch({
                  Entries: [
                    { Id: '1', MessageBody: 'dsm batch 1' },
                    { Id: '2', MessageBody: 'dsm batch 2' },
                    { Id: '3', MessageBody: 'dsm batch 3' },
                  ],
                  QueueUrl: QueueUrlDsm,
                }, error => error ? reject(error) : resolve())
              })
              await new Promise((resolve, reject) => {
                sqs.receiveMessage(
                  { QueueUrl: QueueUrlDsm, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 },
                  error => error ? reject(error) : resolve()
                )
              })
            })()

            await Promise.all([consumerPromise, drive])
          })
      })
    })
  })
})
