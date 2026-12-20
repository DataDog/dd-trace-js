'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const dgram = require('node:dgram')
const { EventEmitter } = require('node:events')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const agent = require('../plugins/agent')
const { HANDLER_STREAMING, STREAM_RESPONSE } =
  require('../../../datadog-instrumentations/src/helpers/lambda-handler')

describe('Lambda public DogStatsD completion', () => {
  let oldEnv, tracer, facade, context, flush
  let invocation = 0

  beforeEach(async () => {
    oldEnv = process.env
    process.env = {
      ...oldEnv,
      AWS_LAMBDA_FUNCTION_NAME: `dogstatsd-completion-${++invocation}`,
      DD_TRACE_ENABLED: 'true',
    }
    delete process.env.DD_TRACE_DISABLED_INSTRUMENTATIONS
    delete process.env.DD_TRACE_DISABLED_PLUGINS
    tracer = await agent.load('aws-lambda', {}, { experimental: { exporter: 'agent' } })
    // This spec tests metric completion; keep trace exports from racing mock-agent teardown.
    sinon.stub(tracer._tracer._exporter, 'export')
    facade = require('../../src/lambda/facade')
    context = { functionName: 'dogstatsd-completion', getRemainingTimeInMillis: () => 5000 }
  })

  afterEach(async () => {
    sinon.restore()
    flush = undefined
    process.env = oldEnv
    await agent.close()
  })

  for (const throws of [false, true]) {
    for (const flushThrows of [false, true]) {
      it(`flushes each invocation and preserves the result (handler throws=${throws}, flush throws=${flushThrows})`,
        async () => {
          flush = sinon.stub(tracer.dogstatsd, 'flush')
          if (flushThrows) flush.throws(new Error('flush failed'))
          const failure = new Error('customer failure')
          let calls = 0
          const handler = facade.wrap(() => {
            assert.strictEqual(flush.callCount, calls++)
            tracer.dogstatsd.distribution('completion.metric', 1)
            if (throws) throw failure
            return 'done'
          }, { enhancedMetrics: false, logForwarding: true })
          for (let invocation = 1; invocation <= 2; invocation++) {
            if (throws) await assert.rejects(handler({}, context), error => error === failure)
            else assert.strictEqual(await handler({}, context), 'done')
            assert.strictEqual(flush.callCount, invocation)
            assert.deepStrictEqual(flush.lastCall.args, [], 'best-effort flush has no delivery callback')
          }
        })
    }
  }

  for (const fault of ['generation', 'socket']) {
    for (const throws of [false, true]) {
      it(`flushes after an X-Ray ${fault} failure and a warm call, handler throws=${throws}`, async () => {
        flush = sinon.stub(tracer.dogstatsd, 'flush')
        process.env._X_AMZN_TRACE_ID = 'Root=1-5e272390-8c398be037738dc042009320;Parent=94ae789b969f1cc5;Sampled=1'
        process.env.AWS_XRAY_DAEMON_ADDRESS = '127.0.0.1:2000'
        const failure = Error('customer failure')
        let calls = 0
        const handler = facade.wrap(() => {
          assert.strictEqual(flush.callCount, calls++)
          if (throws) throw failure
          return 'done'
        }, {
          enhancedMetrics: false,
          logForwarding: true,
          injectLogContext: false,
          traceExtractor: () => ({ traceId: '1234', parentId: '5678', sampleMode: 2, source: 'event' }),
        })
        let generated = 0
        sinon.stub(crypto, 'randomBytes').callsFake(() => {
          if (++generated === 2 && fault === 'generation') throw Error('X-Ray generation failure')
          return Buffer.from('0123456789abcdef', 'hex')
        })
        const sockets = []
        sinon.stub(dgram, 'createSocket').callsFake(() => {
          const socket = new EventEmitter()
          sockets.push(socket)
          const fail = sockets.length === 2 && fault === 'socket'
          socket.send = (buffer, start, length, port, address, callback) => {
            if (fail) queueMicrotask(() => socket.emit('error', Error('X-Ray socket failure')))
            else callback(null, buffer.length)
          }
          socket.close = sinon.spy()
          return socket
        })
        for (let invocation = 1; invocation <= 2; invocation++) {
          if (throws) await assert.rejects(handler({}, context), error => error === failure)
          else assert.strictEqual(await handler({}, context), 'done')
          assert.strictEqual(flush.callCount, invocation)
          assert.deepStrictEqual(flush.lastCall.args, [])
        }
        assert.strictEqual(generated, 4)
        assert.strictEqual(sockets.length, fault === 'generation' ? 3 : 4)
        for (const socket of sockets) {
          assert.strictEqual(socket.close.callCount, 1)
          assert.strictEqual(socket.listenerCount('error'), 0)
        }
      })
    }
  }

  for (const completion of ['callback', 'context', 'stream']) {
    it(`flushes after ${completion} completion`, async () => {
      flush = sinon.stub(tracer.dogstatsd, 'flush')
      let customer
      if (completion === 'callback') customer = (_event, _context, callback) => callback(null, 'done')
      else if (completion === 'context') customer = (_event, ctx) => { ctx.succeed('done') }
      else {
        customer = () => Promise.resolve('done')
        customer[HANDLER_STREAMING] = STREAM_RESPONSE
      }
      const handler = facade.wrap(customer, { enhancedMetrics: false, logForwarding: true })
      const args = completion === 'stream' ? [{}, new EventEmitter(), context] : [{}, context]
      assert.strictEqual(await handler(...args), 'done')
      sinon.assert.calledOnceWithExactly(flush)
    })
  }

  it('flushes independently of the Lambda tracing plugin', async () => {
    tracer.use('aws-lambda', { enabled: false })
    flush = sinon.stub(tracer.dogstatsd, 'flush')
    const handler = facade.wrap(() => 'done', { enhancedMetrics: false, logForwarding: true })
    assert.strictEqual(await handler({}, context), 'done')
    sinon.assert.calledOnceWithExactly(flush)
  })

  it('initializes the normal public getter at completion and reuses its client on warm calls', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(tracer, 'dogstatsd')
    assert.strictEqual(typeof descriptor.get, 'function')
    const handler = facade.wrap(() => 'done', { enhancedMetrics: false, logForwarding: true })
    assert.strictEqual(await handler({}, context), 'done')
    const initialized = Object.getOwnPropertyDescriptor(tracer, 'dogstatsd')
    assert.strictEqual(initialized.get, undefined)
    assert.ok(initialized.value)
    flush = sinon.spy(initialized.value, 'flush')
    assert.strictEqual(await handler({}, context), 'done')
    assert.strictEqual(tracer.dogstatsd, initialized.value)
    sinon.assert.calledOnceWithExactly(flush)
  })
})
