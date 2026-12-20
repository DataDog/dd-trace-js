'use strict'

const assert = require('node:assert/strict')
const dgram = require('node:dgram')
const { once } = require('node:events')
const { promisify } = require('node:util')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const agent = require('../plugins/agent')
const { assertExactlyOneLambdaSpan } = require('./helpers')

const context = {
  functionName: 'xray-dns-test',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:xray-dns-test',
  awsRequestId: 'request',
  getRemainingTimeInMillis: () => 30_000,
}

// Keep the real DNS and UDP protocols: a mocked socket cannot expose transport self-instrumentation.
describe('Lambda X-Ray transport context', () => {
  const oldEnv = process.env
  const start = dc.channel('dd-trace:span:start')
  const finish = dc.channel('dd-trace:span:finish')
  let tracer, facade, daemon, lookup, clock, traces, starts, finished, closes, messages, waiting

  const onStart = ({ span }) => {
    const spanContext = span.context()
    starts.push({
      name: span._name,
      id: spanContext.toSpanId(),
      trace: spanContext.toTraceId(),
      parent: spanContext._parentId?.toString(10),
      parentFinished: finished.has(spanContext._parentId?.toString(10)),
    })
  }
  const onFinish = span => finished.add(span.context().toSpanId())

  beforeEach(async () => {
    process.env = {
      ...oldEnv,
      AWS_LAMBDA_FUNCTION_NAME: context.functionName,
      DD_TRACE_ENABLED: 'true',
      _X_AMZN_TRACE_ID: 'Root=1-5e272390-8c398be037738dc042009320;Parent=94ae789b969f1cc5;Sampled=1',
    }
    tracer = await agent.load(['aws-lambda', 'dns'], [{ coldStartTracing: false }, {}], {
      experimental: { exporter: 'agent' },
    })
    lookup = promisify(require('node:dns').lookup)
    delete require.cache[require.resolve('../../src/lambda/facade')]
    facade = require('../../src/lambda/facade')
    // Initialize the process-lifetime public client before tracking per-invocation X-Ray sockets.
    assert.ok(tracer.dogstatsd)
    traces = []; starts = []; closes = []; messages = []; finished = new Set()
    waiting = undefined
    sinon.stub(tracer._tracer._exporter, 'export').callsFake(trace => traces.push(trace))
    daemon = dgram.createSocket('udp4')
    const listening = once(daemon, 'listening')
    daemon.bind(0, '127.0.0.1')
    await listening
    daemon.on('message', message => {
      messages.push(JSON.parse(message.toString().split('\n')[1]).metadata.datadog)
      if (waiting && messages.length >= waiting.count) {
        waiting.resolve()
        waiting = undefined
      }
    })
    const createSocket = dgram.createSocket
    sinon.stub(dgram, 'createSocket').callsFake(function (...args) {
      const socket = Reflect.apply(createSocket, this, args)
      closes.push(new Promise(resolve => socket.once('close', resolve)))
      return socket
    })
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    start.subscribe(onStart)
    finish.subscribe(onFinish)
  })

  afterEach(async () => {
    start.unsubscribe(onStart)
    finish.unsubscribe(onFinish)
    clock.restore()
    const closed = once(daemon, 'close')
    daemon.close()
    await closed
    await agent.close({ ritmReset: false })
    sinon.restore()
    process.env = oldEnv
  })

  for (const createInferredSpan of [false, true]) {
    for (const mergeXrayTraces of [false, true]) {
      for (const host of ['127.0.0.1', 'localhost']) {
        for (const completion of ['promise', 'callback']) {
          it(`keeps the real parent graph without transport DNS, inferred=${createInferredSpan}, ` +
            `merge=${mergeXrayTraces}, host=${host}, completion=${completion}`, async () => {
            process.env.AWS_XRAY_DAEMON_ADDRESS = `${host}:${daemon.address().port}`
            const customerError = Error('customer failure')
            const result = { statusCode: 200 }
            const handler = event => tracer.trace('customer.work', async child => {
              await lookup('localhost', { family: 4 })
              assert.strictEqual(tracer.scope().active(), child)
              if (event.fail) throw customerError
              return result
            })
            const wrapped = facade.wrap(completion === 'callback'
              ? (event, context, callback) => { handler(event).then(result => callback(null, result), callback) }
              : handler, { injectLogContext: false, createInferredSpan, mergeXrayTraces })

            for (const fail of [false, true]) {
              starts.length = 0; traces.length = 0; closes.length = 0
              const messageStart = messages.length
              const traceId = fail ? '4321' : '1234'
              const parentId = fail ? '8765' : '5678'
              const event = structuredClone(
                require('../../../datadog-plugin-aws-lambda/test/fixtures/api-gateway-v1.json')
              )
              event.headers = {
                'x-datadog-trace-id': traceId,
                'x-datadog-parent-id': parentId,
                'x-datadog-sampling-priority': '2',
              }
              event.fail = fail
              const pending = wrapped(event, { ...context })
              if (fail) await assert.rejects(pending, error => error === customerError)
              else assert.strictEqual(await pending, result)
              const received = messages.length >= messageStart + 2
                ? Promise.resolve()
                : new Promise(resolve => { waiting = { count: messageStart + 2, resolve } })
              await Promise.all([received, ...closes])

              const invocation = assertExactlyOneLambdaSpan(traces)
              assert.strictEqual(invocation.error, fail ? 1 : 0)
              assert.strictEqual(clock.countTimers(), 0)
              assert.strictEqual(starts.length, createInferredSpan ? 4 : 3)
              const lambda = starts.find(span => span.name === 'aws.lambda')
              const inferred = starts.find(span => span.name === 'aws.apigateway')
              const child = starts.find(span => span.name === 'customer.work')
              const dns = starts.filter(span => span.name === 'dns.lookup')
              assert.strictEqual(dns.length, 1, 'only application DNS creates a span')
              assert.strictEqual(lambda.parent, createInferredSpan ? inferred.id : parentId)
              if (inferred) assert.strictEqual(inferred.parent, parentId)
              assert.strictEqual(child.parent, lambda.id)
              assert.strictEqual(dns[0].parent, child.id)
              for (const span of starts) {
                assert.strictEqual(span.trace, traceId)
                assert.strictEqual(span.parentFinished, false)
                assert.ok(finished.has(span.id))
              }
              const documents = messages.slice(messageStart)
              assert.strictEqual(documents.length, 2)
              assert.deepStrictEqual(documents.find(document => document.trace), {
                trace: { 'trace-id': traceId, 'parent-id': parentId, 'sampling-priority': 2 },
              })
              assert.strictEqual(documents.find(document => document.lambda_function_tags)
                .lambda_function_tags['http.status_code'], fail ? '502' : '200')
            }
          })
        }
      }
    }
  }
})
