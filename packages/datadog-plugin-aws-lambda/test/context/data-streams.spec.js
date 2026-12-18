'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const log = require('../../../dd-trace/src/log')
const TraceContextExtractor = require('../../src/context/extractor')
const { checkpointRecords, setConsumeCheckpoint } = require('../../src/context/data-streams')
const {
  getSNSHeaders, getSNSSQSHeaders, getSQSHeaders, getEventBridgeSQSHeaders,
  getKinesisHeaders,
} = require('../../src/context/events')
const { fromTraceContext } = require('../../src/context/span-context')
const fixture = require('../fixtures/data-streams')
const { cases } = require('../fixtures/data-streams.json')

const parsers = {
  sqs: getSQSHeaders,
  sns: getSNSHeaders,
  'sns-sqs': getSNSSQSHeaders,
  'event-bridge-sqs': getEventBridgeSQSHeaders,
  kinesis: getKinesisHeaders,
}
const type = kind => kind === 'sns' || kind === 'kinesis' || kind === 'event-bridge' ? kind : 'sqs'
const spanContext = fromTraceContext({ traceId: '1234', parentId: '5678', sampleMode: 2, source: 'event' })

describe('Lambda consume checkpoints', () => {
  let tracer, consume
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env._X_AMZN_TRACE_ID
    consume = sinon.stub()
    tracer = {
      dataStreamsCheckpointer: { setConsumeCheckpoint: consume },
      extract: sinon.stub().callsFake((format, carrier) => carrier?.['x-datadog-trace-id'] ? spanContext : null),
    }
  })
  afterEach(() => {
    sinon.restore()
    process.env = originalEnv
  })

  for (const { kind, name, event, calls } of cases) {
    it(`preserves the source ${kind} missing-payload case: ${name}`, () => {
      if (kind === 'event-bridge') {
        setConsumeCheckpoint(tracer, event.detail?._datadog, 'eventbridge', event['detail-type'])
      } else {
        assert.strictEqual(checkpointRecords(event, tracer, true, type(kind), parsers[kind]), null)
      }
      sinon.assert.callCount(consume, calls)
      for (const call of consume.getCalls()) {
        assert.strictEqual(call.args[0], kind === 'event-bridge' ? 'eventbridge' : type(kind))
        assert.ok(call.args[1])
        assert.strictEqual(call.args[2], null)
        assert.strictEqual(call.args[3], false)
      }
    })
  }

  for (const kind of fixture.kinds) {
    for (const enabled of [false, true]) {
      it(`extracts ${kind} trace context with DSM ${enabled ? 'enabled' : 'disabled'}`, () => {
        const extractor = new TraceContextExtractor(tracer, { dataStreamsEnabled: enabled })
        const result = extractor.extract(fixture.event(kind), {})
        assert.strictEqual(result.spanContext, spanContext)
        if (enabled) {
          sinon.assert.calledOnceWithExactly(consume,
            kind === 'event-bridge' ? 'eventbridge' : type(kind), fixture.sources[kind], fixture.headers, false)
        } else {
          sinon.assert.notCalled(consume)
        }
      })
    }

    if (kind !== 'event-bridge') {
      it(`checkpoints every ${kind} record while preserving first-record trace selection`, () => {
        const input = fixture.event(kind, [undefined, fixture.headers, undefined, fixture.headers])
        const result = new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(input, {})
        assert.strictEqual(result.spanContext, null)
        assert.deepStrictEqual(consume.args, [null, fixture.headers, null, fixture.headers].map(headers =>
          [type(kind), fixture.sources[kind], headers, false]))
        sinon.assert.notCalled(tracer.extract)
      })

      it(`retains ${kind} first-record tracing and later checkpoints after a checkpointer failure`, () => {
        consume.onFirstCall().throws(new Error('checkpoint failed'))
        const input = fixture.event(kind, [fixture.headers, undefined, fixture.headers])
        const result = new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(input, {})
        assert.strictEqual(result.spanContext, spanContext)
        assert.strictEqual(consume.callCount, 3)
        sinon.assert.calledOnceWithExactly(tracer.extract, 'text_map', fixture.headers)
      })

      it(`skips ${kind} records without an ARN without suppressing other records`, () => {
        const input = fixture.event(kind, [fixture.headers, fixture.headers, fixture.headers])
        if (kind === 'sns') delete input.Records[1].Sns.TopicArn
        else delete input.Records[1].eventSourceARN
        const result = new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(input, {})
        assert.strictEqual(result.spanContext, spanContext)
        assert.strictEqual(consume.callCount, 2)
      })
    }
  }

  for (const thrown of [new Error('checkpoint failed'), { failure: true }, 'failure', null, undefined]) {
    it(`contains a checkpointer throwing ${String(thrown)}`, () => {
      const debug = sinon.stub(log, 'debug')
      consume.callsFake(() => { throw thrown })
      const result = new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(fixture.event('sqs'), {})
      assert.strictEqual(result.spanContext, spanContext)
      sinon.assert.calledOnce(consume)
      assert.strictEqual(debug.callCount, thrown instanceof Object || thrown instanceof Error ? 1 : 0)
    })
  }

  it('uses binary SNS and SQS carriers for DSM and first-record trace extraction', () => {
    const binary = Buffer.from(JSON.stringify(fixture.headers)).toString('base64')
    for (const kind of ['sqs', 'sns', 'sns-sqs']) {
      consume.resetHistory()
      const input = fixture.event(kind)
      if (kind === 'sqs') input.Records[0].messageAttributes._datadog = { binaryValue: binary }
      else if (kind === 'sns') input.Records[0].Sns.MessageAttributes._datadog = { Type: 'Binary', Value: binary }
      else {
        const body = JSON.parse(input.Records[0].body)
        body.MessageAttributes._datadog = { Type: 'Binary', Value: binary }
        input.Records[0].body = JSON.stringify(body)
      }
      assert.strictEqual(new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(input, {}).spanContext,
        spanContext)
      sinon.assert.calledOnceWithExactly(consume, type(kind), fixture.sources[kind], fixture.headers, false)
    }
  })

  it('preserves HTTP precedence and leaves MSK and other unsupported triggers without consume checkpoints', () => {
    const sqs = fixture.event('sqs')
    for (const input of [{ ...sqs, headers: fixture.headers }, { eventSource: 'aws:kafka', records: {} },
      { Records: [{ s3: {} }] }, { DurableExecutionArn: 'arn' }]) {
      new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(input, {})
    }
    assert.throws(() => new TraceContextExtractor(tracer, { dataStreamsEnabled: true }).extract(null, {}),
      { name: 'TypeError', message: /_datadog/ })
    sinon.assert.notCalled(consume)
  })

  it('skips checkpoints for a successful custom extractor and runs them once on custom fallback', async () => {
    const config = {
      dataStreamsEnabled: true,
      traceExtractor: () => ({ traceId: '1234', parentId: '5678', sampleMode: 2, source: 'event' }),
    }
    const input = fixture.event('sqs')
    await new TraceContextExtractor(tracer, config).extract(input, {})
    sinon.assert.notCalled(consume)
    await new TraceContextExtractor(tracer, { ...config, traceExtractor: async () => null }).extract(input, {})
    sinon.assert.calledOnce(consume)
  })
})
