'use strict'

const assert = require('node:assert/strict')
const { promisify } = require('node:util')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const fixture = require('../../../datadog-plugin-aws-lambda/test/fixtures/data-streams')
const { storage } = require('../../../datadog-core')
const { DsmPathwayCodec } = require('../../src/datastreams/pathway')
const { getDataStreamsContext, setDataStreamsContext } = require('../../src/datastreams/context')
const agent = require('../plugins/agent')
const sourceDefaults = require('./fixtures/shim-config.json')
const { assertExactlyOneLambdaSpan } = require('./helpers')

const originalEnv = process.env
const context = {
  functionName: 'dsm-test',
  awsRequestId: 'request',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:dsm-test',
  getRemainingTimeInMillis: () => 30000,
}
let lookup
const entryHash = Buffer.alloc(8)
const firstHash = Buffer.from('0102030405060708', 'hex')
const secondHash = Buffer.from('0807060504030201', 'hex')

/** @param {Buffer} hash Incoming pathway hash. */
function carrier (hash) {
  return { ...fixture.headers, ...DsmPathwayCodec.encode({ hash, pathwayStartNs: 1e6, edgeStartNs: 1e6 }) }
}

describe('Lambda DSM invocation pathways', () => {
  let tracer, facade, traces, consume, checkpoints, flushes
  const subscriptions = []

  beforeEach(() => {
    process.env = { ...originalEnv, AWS_LAMBDA_FUNCTION_NAME: context.functionName, DD_TRACE_ENABLED: 'true' }
    for (const key of ['DD_DATA_STREAMS_ENABLED', 'DD_APPSEC_ENABLED', '_X_AMZN_TRACE_ID']) delete process.env[key]
    setDataStreamsContext(undefined)
    traces = []
    flushes = undefined
  })
  afterEach(async () => {
    // DSM compresses asynchronously before opening a request. Keep the fake agent alive until
    // every write from this test arrives, including writes flushed by a disable transition.
    if (flushes?.callCount) {
      const expected = flushes.callCount
      if (agent.getDsmStats().length < expected) {
        await agent.expectPipelineStats(payloads => assert.strictEqual(payloads.length, expected))
      }
      assert.strictEqual(agent.getDsmStats().length, expected)
    }
    for (const [channel, listener] of subscriptions.splice(0)) channel.unsubscribe(listener)
    sinon.restore()
    setDataStreamsContext(undefined)
    await agent.close({ ritmReset: false })
    process.env = originalEnv
  })

  /**
   * @param {boolean|undefined} [enabled] Core activation.
   * @param {object} [plugin] Lambda overrides.
   */
  async function initialize (enabled = true, plugin = {}) {
    const lambda = { createInferredSpan: false, coldStartTracing: false, ...plugin }
    tracer = await agent.load(['aws-lambda', 'dns'], [lambda, {}], {
      dsmEnabled: enabled, experimental: { exporter: 'agent' },
    })
    lookup = promisify(require('node:dns').lookup)
    delete require.cache[require.resolve('../../src/lambda/facade')]
    facade = require('../../src/lambda/facade')
    sinon.stub(tracer._tracer._exporter, 'export').callsFake(trace => traces.push(trace))
    // The lazy checkpointer replaces its prototype on first use; spy on the concrete implementation.
    consume = sinon.spy(require('../../src/datastreams/checkpointer').DataStreamsCheckpointer.prototype,
      'setConsumeCheckpoint')
    checkpoints = sinon.spy(require('../../src/datastreams/processor').DataStreamsProcessor.prototype,
      'recordCheckpoint')
    flushes = sinon.spy(require('../../src/datastreams/writer').DataStreamsWriter.prototype, 'flush')
  }

  for (const kind of fixture.kinds) {
    for (const inferred of [false, true]) {
      it(`continues the ${kind} pathway with inferred spans ${inferred ? 'on' : 'off'}`, async () => {
        await initialize()
        const finished = new Map()
        const start = ({ span }) => {
          const parent = finished.get(span.context()._parentId?.toString(10))
          if (parent) {
            // Source nested-message inference finishes its upstream proxy before creating the SQS span.
            assert.strictEqual(inferred, true)
            assert.strictEqual(span._name, 'aws.sqs')
            assert.strictEqual(parent, kind === 'sns-sqs' ? 'aws.sns' : 'aws.eventbridge')
            assert.match(kind, /-sqs$/)
          }
        }
        const finish = span => finished.set(span.context().toSpanId(), span._name)
        for (const [name, listener] of [['dd-trace:span:start', start], ['dd-trace:span:finish', finish]]) {
          const channel = dc.channel(name)
          channel.subscribe(listener)
          subscriptions.push([channel, listener])
        }
        const inputs = kind === 'event-bridge' ? [carrier(firstHash)] : [carrier(firstHash), carrier(secondHash)]
        if (inputs[1]) {
          inputs[1]['x-datadog-trace-id'] = '9999'
          inputs[1]['x-datadog-parent-id'] = '8888'
        }
        const input = fixture.event(kind, inputs)
        let handlerPathway, output
        const result = { statusCode: 200 }
        const wrapped = facade.wrap(() => tracer.trace('customer', async () => {
          assert.ok(tracer.scope().active())
          await lookup('localhost', { family: 4 })
          handlerPathway = getDataStreamsContext()
          output = {}
          tracer.dataStreamsCheckpointer.setProduceCheckpoint('test', 'output', output)
          return result
        }), { createInferredSpan: inferred, injectLogContext: false })
        assert.strictEqual(await wrapped(input, { ...context }), result)
        const invocation = assertExactlyOneLambdaSpan(traces)
        const all = traces.flat()
        const child = all.find(span => span.name === 'customer')
        const dns = all.filter(span => span.name === 'dns.lookup')
        assert.strictEqual(invocation.trace_id.toString(10), '1234')
        assert.strictEqual(child.parent_id.toString(10), invocation.span_id.toString(10))
        assert.strictEqual(dns.length, 1)
        assert.strictEqual(dns[0].parent_id.toString(10), child.span_id.toString(10))
        const byId = new Map(all.map(span => [span.span_id.toString(10), span]))
        let parent = invocation.parent_id.toString(10)
        let inferredCount = 0
        while (parent !== '5678') {
          const span = byId.get(parent)
          assert.ok(span)
          assert.strictEqual(span.trace_id.toString(10), '1234')
          parent = span.parent_id.toString(10)
          assert.ok(++inferredCount < 4)
        }
        assert.strictEqual(inferredCount, inferred ? (kind.endsWith('-sqs') ? 2 : 1) : 0)
        assert.strictEqual(consume.callCount, inputs.length)
        for (const call of consume.getCalls()) assert.strictEqual(call.args[3], false)
        const points = checkpoints.getCalls().map(call => call.args[0])
        const incoming = points.filter(point => point.edgeTags.includes('direction:in'))
        const outgoing = points.filter(point => point.edgeTags.includes('direction:out'))
        assert.deepStrictEqual(incoming.map(point => point.parentHash),
          inputs.map((_, i) => i ? secondHash : firstHash))
        assert.strictEqual(outgoing.length, 1)
        assert.deepStrictEqual(handlerPathway.hash, incoming.at(-1).hash)
        assert.deepStrictEqual(outgoing[0].parentHash, handlerPathway.hash)
        assert.deepStrictEqual(DsmPathwayCodec.decode(output).hash, outgoing[0].hash)
        for (const point of incoming) assert.strictEqual(point.edgeTags.includes('manual_checkpoint:true'), false)
        assert.ok(outgoing[0].edgeTags.includes('manual_checkpoint:true'))
      })
    }
  }

  for (const useShim of [false, true]) {
    for (const [name, enabled, env, wrapper, plugin, expected] of [
      ['core option without env', true, undefined, undefined, undefined, true],
      ['core false over env true', false, 'true', undefined, undefined, false],
      ['core true over env false', true, 'false', undefined, undefined, true],
      ['wrapper false', true, undefined, false, undefined, false],
      ['wrapper null', true, undefined, null, undefined, false],
      ['plugin false', true, undefined, undefined, false, false],
      ['wrapper true over plugin false', true, undefined, true, false, true],
      ['core disabled with wrapper true', false, undefined, true, undefined, false],
    ]) {
      it(`resolves activation: ${name}, shim=${useShim}`, async () => {
        if (env !== undefined) process.env.DD_DATA_STREAMS_ENABLED = env
        await initialize(enabled, plugin === undefined ? {} : { dataStreamsEnabled: plugin })
        const binding = useShim
          ? {
              defaultConfig: { ...sourceDefaults },
              datadogLambdaVersion: '12.144.0',
              getEnvValue: (key, fallback) => process.env[key] ?? fallback,
            }
          : undefined
        const wrapped = facade.wrap(() => 42, {
          injectLogContext: false,
          ...(wrapper === undefined ? {} : { dataStreamsEnabled: wrapper }),
        }, binding)
        assert.strictEqual(await wrapped(fixture.event('sqs'), { ...context }), 42)
        assertExactlyOneLambdaSpan(traces)
        assert.strictEqual(checkpoints.callCount, expected ? 1 : 0)
        if (wrapper !== true || enabled) assert.strictEqual(consume.callCount, expected ? 1 : 0)
      })
    }
  }

  for (const useShim of [false, true]) {
    it(`follows core disable/re-enable without duplicate checkpoints or stale parents, shim=${useShim}`, async () => {
      await initialize()
      const wrapped = facade.wrap(() => tracer.trace('customer', () => 42), {
        injectLogContext: false, createInferredSpan: false,
      }, useShim
        ? {
            defaultConfig: { ...sourceDefaults },
            datadogLambdaVersion: '12.144.0',
            getEnvValue: (key, fallback) => process.env[key] ?? fallback,
          }
        : undefined)
      for (const [index, enabled] of [true, false, true, false, true].entries()) {
        const config = tracer._tracer._config
        config.dataStreams.DD_DATA_STREAMS_ENABLED = enabled
        tracer._tracer.configure(config)
        tracer._pluginManager.configure(config)
        consume.resetHistory()
        checkpoints.resetHistory()
        traces.length = 0
        const input = fixture.event('sqs', [{
          ...carrier(firstHash),
          'x-datadog-trace-id': String(8000 + index),
          'x-datadog-parent-id': String(9000 + index),
        }])
        assert.strictEqual(await wrapped(input, { ...context }), 42)
        const invocation = assertExactlyOneLambdaSpan(traces)
        assert.strictEqual(invocation.trace_id.toString(10), String(8000 + index))
        assert.strictEqual(invocation.parent_id.toString(10), String(9000 + index))
        assert.strictEqual(traces.flat().find(span => span.name === 'customer').parent_id.toString(10),
          invocation.span_id.toString(10))
        assert.strictEqual(consume.callCount, enabled ? 1 : 0)
        assert.strictEqual(checkpoints.callCount, enabled ? 1 : 0)
      }
    })
  }

  for (const mode of ['sync', 'promise', 'callback', 'throw', 'reject']) {
    it(`checkpoints exactly once before a ${mode} handler outcome`, async () => {
      await initialize()
      const failure = new Error('customer failure')
      const invoke = () => {
        assert.strictEqual(consume.callCount, 1)
        assert.ok(getDataStreamsContext())
        tracer.trace('customer', () => {})
        if (mode === 'throw') throw failure
        if (mode === 'reject') return Promise.reject(failure)
        return mode === 'promise' ? Promise.resolve(42) : 42
      }
      const handler = mode === 'callback' ? (event, context, callback) => callback(null, invoke()) : invoke
      const wrapped = facade.wrap(handler, { injectLogContext: false })
      const invocation = wrapped(fixture.event('sqs', [carrier(firstHash)]), { ...context })
      if (mode === 'throw' || mode === 'reject') await assert.rejects(invocation, error => error === failure)
      else assert.strictEqual(await invocation, 42)
      assertExactlyOneLambdaSpan(traces)
      sinon.assert.calledOnce(consume)
    })
  }

  it('retains a consume pathway when Kinesis extraction throws after checkpointing', async () => {
    await initialize()
    const pathways = []
    const wrapped = facade.wrap(() => {
      pathways.push(getDataStreamsContext())
      tracer.trace('customer', () => {})
      return 42
    }, { injectLogContext: false })
    assert.strictEqual(await wrapped(fixture.event('kinesis', [carrier(firstHash)]), { ...context }), 42)
    consume.resetHistory()
    checkpoints.resetHistory()
    traces.length = 0
    const input = { Records: [{ eventSourceARN: fixture.sources.kinesis, kinesis: null }] }
    assert.strictEqual(await wrapped(input, { ...context }), 42)
    const invocation = assertExactlyOneLambdaSpan(traces)
    assert.strictEqual(invocation.parent_id.toString(10), '0')
    const child = traces.flat().find(span => span.name === 'customer')
    assert.strictEqual(child.parent_id.toString(10), invocation.span_id.toString(10))
    assert.strictEqual(child.trace_id.toString(10), invocation.trace_id.toString(10))
    sinon.assert.calledOnceWithExactly(consume, 'kinesis', fixture.sources.kinesis, null, false)
    assert.ok(pathways[1])
    assert.deepStrictEqual(pathways[1].hash, checkpoints.firstCall.args[0].hash)
    assert.notDeepStrictEqual(pathways[1].hash, pathways[0].hash)
  })

  for (const mode of ['default', 'disabled', 'custom-success', 'custom-fallback']) {
    it(`preserves ambient pathway semantics for ${mode} extraction`, async () => {
      await initialize()
      tracer.dataStreamsCheckpointer.setConsumeCheckpoint('seed', 'input', carrier(firstHash))
      const ambient = getDataStreamsContext()
      consume.resetHistory()
      let seen
      const options = { injectLogContext: false }
      if (mode === 'disabled') options.dataStreamsEnabled = false
      if (mode.startsWith('custom')) {
        options.traceExtractor = mode === 'custom-success'
          ? async () => ({ traceId: '1234', parentId: '5678', sampleMode: 2, source: 'event' })
          : async () => null
      }
      const wrapped = facade.wrap(() => { seen = getDataStreamsContext(); return 42 }, options)
      assert.strictEqual(await wrapped(fixture.event('sqs', [carrier(secondHash)]), { ...context }), 42)
      assertExactlyOneLambdaSpan(traces)
      assert.strictEqual(seen === ambient, mode !== 'default')
      assert.strictEqual(consume.callCount, mode === 'default' || mode === 'custom-fallback' ? 1 : 0)
    })
  }

  it('awaits the custom-extractor boundary before fallback checkpoints', async () => {
    await initialize()
    const wrapped = facade.wrap(() => 42, {
      injectLogContext: false,
      traceExtractor: () => { throw new Error('custom extractor failed') },
    })
    const invocation = wrapped(fixture.event('sqs'), { ...context })
    const immediateCheckpoints = consume.callCount
    assert.strictEqual(await invocation, 42)
    assert.strictEqual(immediateCheckpoints, 0)
    sinon.assert.calledOnce(consume)
  })

  it('preserves the source custom-fallback async pathway scope', async () => {
    await initialize()
    for (const traceExtractor of [() => null, async () => null, () => { throw Error('extractor') }]) {
      await storage('legacy').run({}, async () => {
        consume.resetHistory()
        traces.length = 0
        const wrapped = facade.wrap(() => {
          assert.strictEqual(getDataStreamsContext(), null)
          return 42
        }, { traceExtractor, injectLogContext: false })
        assert.strictEqual(await wrapped(fixture.event('sqs', [carrier(firstHash)]), { ...context }), 42)
        assertExactlyOneLambdaSpan(traces)
        sinon.assert.calledOnce(consume)
        assert.strictEqual(getDataStreamsContext(), null)
      })
    }
  })

  it('keeps repeated wrapping and plugin disable/re-enable at one consume checkpoint per invocation', async () => {
    await initialize()
    const handler = () => 42
    const wrapped = facade.wrap(handler, { injectLogContext: false })
    assert.strictEqual(facade.wrap(handler), wrapped)
    assert.strictEqual(facade.wrap(wrapped), wrapped)
    for (const enabled of [true, false, true]) {
      tracer.use('aws-lambda', enabled ? {} : false)
      consume.resetHistory()
      checkpoints.resetHistory()
      traces.length = 0
      assert.strictEqual(await wrapped(fixture.event('sqs'), { ...context }), 42)
      assert.strictEqual(traces.flat().filter(span => span.name === 'aws.lambda').length, enabled ? 1 : 0)
      assert.strictEqual(consume.callCount, enabled ? 1 : 0)
      assert.strictEqual(checkpoints.callCount, enabled ? 1 : 0)
    }
  })

  it('starts a new consume pathway for a warm message without DSM headers', async () => {
    await initialize()
    const seen = []
    const wrapped = facade.wrap(() => { seen.push(getDataStreamsContext()); return 42 }, { injectLogContext: false })
    for (const headers of [carrier(firstHash), fixture.headers, undefined]) {
      assert.strictEqual(await wrapped(fixture.event('sqs', [headers]), { ...context }), 42)
    }
    assert.notDeepStrictEqual(seen[0].hash, seen[1].hash)
    assert.deepStrictEqual(checkpoints.secondCall.args[0].parentHash, entryHash)
    assert.deepStrictEqual(checkpoints.thirdCall.args[0].parentHash, entryHash)
    assert.strictEqual(consume.callCount, 3)
  })
})
