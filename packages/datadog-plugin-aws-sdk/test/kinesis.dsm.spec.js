'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { promisify } = require('node:util')

const { afterEach, beforeEach, describe, it } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../integration-tests/helpers')
const agent = require('../../dd-trace/test/plugins/agent')
const id = require('../../dd-trace/src/id')
const { computePathwayHash } = require('../../dd-trace/src/datastreams/pathway')
const { ENTRY_PARENT_HASH } = require('../../dd-trace/src/datastreams/processor')
const processTags = require('../../dd-trace/src/process-tags')
const propagationHash = require('../../dd-trace/src/propagation-hash')
const helpers = require('./kinesis_helpers')
const { callViaPromise, setup, withAwsSdkVersions } = require('./spec_helpers')

const KINESIS_DEFAULT_MAX_RECORD_BYTES = 1_048_576

/** @typedef {{ resource: string, meta: Record<string, string> }} EncodedSpan */
/** @typedef {EncodedSpan[][]} EncodedTraces */

describe('Kinesis', function () {
  this.timeout(10000)
  setup()

  withAwsSdkVersions('@aws-sdk/client-kinesis', (version, moduleName, resolvedVersion) => {
    let AWS
    let kinesis
    let tracer

    const kinesisClientName = moduleName !== 'aws-sdk' ? '@aws-sdk/client-kinesis' : 'aws-sdk'
    // AWS SDK v2 added `.promise()` in 2.3.0; older v2 releases have no promise API to exercise.
    const promisesSupported = moduleName !== 'aws-sdk' || semver.gte(resolvedVersion, '2.3.0')

    /**
     * @param {string} endpoint
     */
    function createKinesisClient (endpoint) {
      const params = {
        endpoint,
        region: 'us-east-1',
      }

      if (moduleName !== 'aws-sdk') {
        const { NodeHttpHandler } = require(`../../../versions/@aws-sdk/node-http-handler@${version}`).get()

        params.requestHandler = new NodeHttpHandler()
      }

      return new AWS.Kinesis(params)
    }

    /**
     * @param {string} streamName
     * @param {(error?: Error) => void} cb
     */
    function createResources (streamName, cb) {
      AWS = require(`../../../versions/${kinesisClientName}@${version}`).get()
      kinesis = createKinesisClient('http://127.0.0.1:4566')

      kinesis.createStream({
        StreamName: streamName,
        ShardCount: 1,
      }, (err, res) => {
        if (err) return cb(err)

        helpers.waitForActiveStream(kinesis, streamName, cb)
      })
    }

    describe('DSM Context Propagation', () => {
      let expectedProducerHash
      let expectedConsumerHash
      let expectedForwardHash
      let nowStub
      let streamNameDSM

      beforeEach(() => {
        return agent.load('aws-sdk', { kinesis: { dsmEnabled: true } }, { dsmEnabled: true })
      })

      beforeEach(done => {
        tracer = require('../../dd-trace')
        tracer.use('aws-sdk', { kinesis: { dsmEnabled: true } }, { dsmEnabled: true })

        streamNameDSM = `MyStreamDSM-${id()}`

        const processTagsForHash = propagationHash.isEnabled() ? processTags.serialized : undefined
        const containerTagsHash = propagationHash.getContainerTagsHash()
        const producerHash = computePathwayHash(
          'test',
          'tester',
          ['direction:out', 'topic:' + streamNameDSM, 'type:kinesis'],
          ENTRY_PARENT_HASH,
          processTagsForHash,
          containerTagsHash
        )

        expectedProducerHash = producerHash.readBigUInt64LE(0).toString()
        const consumerHash = computePathwayHash(
          'test',
          'tester',
          ['direction:in', 'topic:' + streamNameDSM, 'type:kinesis'],
          producerHash,
          processTagsForHash,
          containerTagsHash
        )
        expectedConsumerHash = consumerHash.readBigUInt64LE(0).toString()
        expectedForwardHash = computePathwayHash(
          'test',
          'tester',
          ['direction:out', 'topic:' + streamNameDSM, 'type:kinesis'],
          consumerHash,
          processTagsForHash,
          containerTagsHash
        ).readBigUInt64LE(0).toString()

        createResources(streamNameDSM, done)
      })

      afterEach(done => {
        kinesis.deleteStream({
          StreamName: streamNameDSM,
        }, (err, res) => {
          if (err) return done(err)

          helpers.waitForDeletedStream(kinesis, streamNameDSM, done)
        })
      })

      afterEach(() => {
        try {
          nowStub.restore()
        } catch {
          // pass
        }
        agent.reload('aws-sdk', { kinesis: { dsmEnabled: true } }, { dsmEnabled: true })
      })

      it('injects DSM pathway hash during Kinesis getRecord to the span', done => {
        let getRecordSpanMeta = {}
        agent.assertSomeTraces(traces => {
          const span = traces[0][0]

          if (span.name === 'aws.response') {
            getRecordSpanMeta = span.meta
          }

          assertObjectContains(getRecordSpanMeta, {
            'pathway.hash': expectedConsumerHash,
          })
        }, { timeoutMs: 10000 }).then(done, done)

        helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, (err, data) => {
          if (err) return done(err)

          helpers.getTestData(kinesis, streamNameDSM, data, () => {})
        })
      })

      function assertForwardedPut () {
        return agent.assertSomeTraces(traces => {
          const span = traces.flat().find(span =>
            span.resource.startsWith('putRecord ') && span.meta['pathway.hash'] === expectedForwardHash
          )
          assert.ok(span)
        }, { timeoutMs: 10000 })
      }

      it('parents a putRecord in a getRecords callback on the received record', done => {
        assertForwardedPut().then(done, done)

        helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, (err, data) => {
          if (err) return done(err)

          helpers.getTestData(kinesis, streamNameDSM, data, err => {
            if (err) return done(err)

            helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, () => {})
          })
        })
      })

      if (promisesSupported) {
        it('parents a putRecord after an awaited getRecords on the received record', async () => {
          const actions = (async () => {
            const put = await callViaPromise(kinesis, 'putRecord', {
              PartitionKey: id().toString(),
              Data: helpers.dataBuffer,
              StreamName: streamNameDSM,
            })
            const { ShardIterator } = await callViaPromise(kinesis, 'getShardIterator', {
              ShardId: put.ShardId,
              ShardIteratorType: 'AT_SEQUENCE_NUMBER',
              StartingSequenceNumber: put.SequenceNumber,
              StreamName: streamNameDSM,
            })
            await callViaPromise(kinesis, 'getRecords', { ShardIterator, Limit: 1 })
            await callViaPromise(kinesis, 'putRecord', {
              PartitionKey: id().toString(),
              Data: helpers.dataBuffer,
              StreamName: streamNameDSM,
            })
          })()

          await Promise.all([assertForwardedPut(), actions])
        })

        // Two Limit:1 polls: the first consumer span gets its topic from the stored iterator,
        // the second from the re-keyed NextShardIterator. A broken re-key drops below two.
        it('injects DSM pathway hash on consumer spans across promise-based getRecords polls', async () => {
          const consumerSpanIds = new Set()
          const tracePromise = agent.assertSomeTraces(traces => {
            for (const trace of traces) {
              for (const span of trace) {
                if (span.name === 'aws.response' && span.meta['pathway.hash'] === expectedConsumerHash) {
                  consumerSpanIds.add(span.span_id.toString())
                }
              }
            }

            assert.ok(consumerSpanIds.size >= 2, `Expected >= 2 consumer spans, got ${consumerSpanIds.size}`)
          }, { timeoutMs: 10000 })

          const actions = (async () => {
            const first = await callViaPromise(kinesis, 'putRecord', {
              PartitionKey: id().toString(),
              Data: helpers.dataBuffer,
              StreamName: streamNameDSM,
            })
            await callViaPromise(kinesis, 'putRecord', {
              PartitionKey: id().toString(),
              Data: helpers.dataBuffer,
              StreamName: streamNameDSM,
            })

            const { ShardIterator } = await callViaPromise(kinesis, 'getShardIterator', {
              ShardId: first.ShardId,
              ShardIteratorType: 'AT_SEQUENCE_NUMBER',
              StartingSequenceNumber: first.SequenceNumber,
              StreamName: streamNameDSM,
            })

            const firstPoll = await callViaPromise(kinesis, 'getRecords', { ShardIterator, Limit: 1 })
            await callViaPromise(kinesis, 'getRecords', { ShardIterator: firstPoll.NextShardIterator, Limit: 1 })
          })()

          await Promise.all([tracePromise, actions])
        })
      }

      if (helpers.sendsStreamArn(kinesisClientName, version)) {
        describe('when the consumer addresses the stream by ARN', () => {
          let streamArn
          let record

          beforeEach(async () => {
            const { StreamDescription } = await callViaPromise(kinesis, 'describeStream', { StreamName: streamNameDSM })
            streamArn = StreamDescription.StreamARN
            record = await callViaPromise(kinesis, 'putRecord', {
              PartitionKey: id().toString(),
              Data: helpers.dataBuffer,
              StreamName: streamNameDSM,
            })
          })

          function expectConsumerPathwayHash () {
            return agent.assertSomeTraces(traces => {
              const span = traces.flat().find(span => span.name === 'aws.response')
              assert.ok(span)
              assert.strictEqual(span.meta['pathway.hash'], expectedConsumerHash)
            }, { timeoutMs: 10000 })
          }

          it('sets the DSM topic of promise-based getRecords polls', async () => {
            const tracePromise = expectConsumerPathwayHash()

            const { ShardIterator } = await callViaPromise(kinesis, 'getShardIterator', {
              ShardId: record.ShardId,
              ShardIteratorType: 'AT_SEQUENCE_NUMBER',
              StartingSequenceNumber: record.SequenceNumber,
              StreamARN: streamArn,
            })
            await Promise.all([
              tracePromise,
              callViaPromise(kinesis, 'getRecords', { ShardIterator, Limit: 1 }),
            ])
          })

          it('sets the DSM topic of callback-based getRecords polls', done => {
            expectConsumerPathwayHash().then(done, done)

            kinesis.getShardIterator({
              ShardId: record.ShardId,
              ShardIteratorType: 'AT_SEQUENCE_NUMBER',
              StartingSequenceNumber: record.SequenceNumber,
              StreamARN: streamArn,
            }, (err, data) => {
              if (err) return done(err)
              kinesis.getRecords({ ShardIterator: data.ShardIterator, Limit: 1 }, () => {})
            })
          })
        })
      }

      it('injects DSM pathway hash during Kinesis putRecord to the span', done => {
        let putRecordSpanMeta = {}
        agent.assertSomeTraces(traces => {
          const span = traces[0][0]

          if (span.resource.startsWith('putRecord')) {
            putRecordSpanMeta = span.meta
          }

          assertObjectContains(putRecordSpanMeta, {
            'pathway.hash': expectedProducerHash,
          })
        }).then(done, done)

        helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, () => {})
      })

      it('records no DSM checkpoint when context plus the partition key would exceed the default cap', async () => {
        const requestTargets = []
        /**
         * @param {import('node:http').IncomingMessage} request
         * @param {import('node:http').ServerResponse} response
         */
        function respondToPutRecord (request, response) {
          requestTargets.push(request.headers['x-amz-target'])
          request.resume()
          request.once('end', () => {
            response.writeHead(200, {
              connection: 'close',
              'content-type': 'application/x-amz-json-1.1',
              'x-amzn-requestid': 'test-request',
            })
            response.end(JSON.stringify({
              SequenceNumber: '1',
              ShardId: 'shardId-000000000000',
            }))
          })
        }

        const server = http.createServer(respondToPutRecord)
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const address = server.address()
        assert.notStrictEqual(address, null, 'Kinesis test server must have a listening address')
        assert.strictEqual(typeof address, 'object', 'Kinesis test server must listen on a TCP port')
        const testKinesis = createKinesisClient(`http://127.0.0.1:${address.port}`)

        try {
          const partitionKey = 'p'.repeat(256)
          const data = Buffer.from(JSON.stringify({
            myData: 'a'.repeat(KINESIS_DEFAULT_MAX_RECORD_BYTES - 500),
          }))
          /**
           * @param {unknown} traces
           */
          const assertNoPathwayHash = traces => {
            const span = /** @type {EncodedTraces} */ (traces)[0][0]
            assert.match(span.resource, /^putRecord/)
            assert.strictEqual(span.meta['pathway.hash'], undefined)
          }
          const tracePromise = agent.assertSomeTraces(assertNoPathwayHash, { spanResourceMatch: /^putRecord/ })
          const params = { Data: data, PartitionKey: partitionKey, StreamName: streamNameDSM }
          let requestPromise
          if (promisesSupported) {
            requestPromise = callViaPromise(testKinesis, 'putRecord', params)
          } else {
            const putRecordAsync = promisify(testKinesis.putRecord.bind(testKinesis))
            requestPromise = putRecordAsync(params)
          }

          await Promise.all([tracePromise, requestPromise])
          assert.deepStrictEqual(requestTargets, ['Kinesis_20131202.PutRecord'])
        } finally {
          const closePromise = once(server, 'close')
          server.close()
          testKinesis.destroy?.()
          await closePromise
        }
      })

      it('emits DSM stats to the agent during Kinesis putRecord', done => {
        agent.expectPipelineStats(dsmStats => {
          let statsPointsReceived = 0
          // we should have only have 1 stats point since we only had 1 put operation
          dsmStats.forEach((timeStatsBucket) => {
            if (timeStatsBucket && timeStatsBucket.Stats) {
              timeStatsBucket.Stats.forEach((statsBuckets) => {
                statsPointsReceived += statsBuckets.Stats.length
              })
            }
          })
          assert.ok(statsPointsReceived >= 1, `Expected ${statsPointsReceived} >= 1`)
          assert.strictEqual(agent.dsmStatsExist(agent, expectedProducerHash), true)
        }, { timeoutMs: 10000 }).then(done, done)

        helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, () => {})
      })

      it('emits DSM stats to the agent during Kinesis getRecord', done => {
        agent.expectPipelineStats(dsmStats => {
          let statsPointsReceived = 0
          // we should have only have 1 stats point since we only had 1 put operation
          dsmStats.forEach((timeStatsBucket) => {
            if (timeStatsBucket && timeStatsBucket.Stats) {
              timeStatsBucket.Stats.forEach((statsBuckets) => {
                statsPointsReceived += statsBuckets.Stats.length
              })
            }
          }, { timeoutMs: 10000 })
          assert.ok(statsPointsReceived >= 2, `Expected ${statsPointsReceived} >= 2`)
          assert.strictEqual(agent.dsmStatsExist(agent, expectedConsumerHash), true)
        }, { timeoutMs: 10000 }).then(done, done)

        helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, (err, data) => {
          if (err) return done(err)

          helpers.getTestData(kinesis, streamNameDSM, data, () => {})
        })
      })

      // eslint-disable-next-line @stylistic/max-len
      it('emits DSM stats to the agent during Kinesis getRecord when the putRecord was done without DSM enabled', done => {
        agent.expectPipelineStats(dsmStats => {
          let statsPointsReceived = 0
          // we should have only have 1 stats point since we only had 1 put operation
          dsmStats.forEach((timeStatsBucket) => {
            if (timeStatsBucket && timeStatsBucket.Stats) {
              timeStatsBucket.Stats.forEach((statsBuckets) => {
                statsPointsReceived += statsBuckets.Stats.length
              })
            }
          }, { timeoutMs: 10000 })
          assert.strictEqual(statsPointsReceived, 1)
          assert.strictEqual(agent.dsmStatsExistWithParentHash(agent, '0'), true)
        }, { timeoutMs: 10000 }).then(done, done)

        // TODO: Fix this. The third argument is not used. Check all usages of agent.reload.
        agent.reload('aws-sdk', { kinesis: { dsmEnabled: false } }, { dsmEnabled: false })
        helpers.putTestRecord(kinesis, streamNameDSM, helpers.dataBuffer, (err, data) => {
          if (err) return done(err)

          // TODO: Fix this. The third argument is not used. Check all usages of agent.reload.
          agent.reload('aws-sdk', { kinesis: { dsmEnabled: true } }, { dsmEnabled: true })
          helpers.getTestData(kinesis, streamNameDSM, data, () => {})
        })
      })

      it('emits DSM stats to the agent during Kinesis putRecords', done => {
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
          // we should have only have 3 stats points since we only had 3 records published
          dsmStats.forEach((timeStatsBucket) => {
            if (timeStatsBucket && timeStatsBucket.Stats) {
              timeStatsBucket.Stats.forEach((statsBuckets) => {
                statsPointsReceived += statsBuckets.Stats.length
              })
            }
          })
          assert.ok(statsPointsReceived >= 3, `Expected ${statsPointsReceived} >= 3`)
          assert.strictEqual(agent.dsmStatsExist(agent, expectedProducerHash), true)
        }, { timeoutMs: 10000 }).then(done, done)

        helpers.putTestRecords(kinesis, streamNameDSM, (err, data) => {
          // Swallow the error as it doesn't matter for this test.
        })
      })
    })
  })
})
