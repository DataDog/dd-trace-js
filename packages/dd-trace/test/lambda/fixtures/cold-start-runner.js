'use strict'

const assert = require('node:assert/strict')
const { promisify } = require('node:util')

const sinon = require('sinon')

const config = JSON.parse(process.argv[2])
const clock = globalThis.lambdaColdStartClock = sinon.useFakeTimers({
  now: 1_000, toFake: ['Date', 'hrtime', 'performance'],
})
const dc = require('dc-polyfill')
const start = dc.channel('dd-trace:moduleLoadStart')
const end = dc.channel('dd-trace:moduleLoadEnd')
const before = { start: start.hasSubscribers, end: end.hasSubscribers }
const capture = require('../../../src/lambda/cold-start')
capture.initialize()
const tracer = require('../../../../..').init({
  startupLogs: false,
  runtimeMetrics: false,
  remoteConfig: { enabled: false },
  flushInterval: 0,
  experimental: { exporter: 'log' },
})
capture.initialize()
const stopScrubber = process.env.DD_TRACE_SPAN_LEAK_DEBUG === '1'
  ? require('../../../src/spanleak').stopScrubber
  : () => {}
// Bound the debug regression on the broken implementation while preserving real span creation below the limit.
if (config.min === 0 && process.env.DD_TRACE_SPAN_LEAK_DEBUG === '1') {
  const startSpan = tracer._tracer.startSpan
  let created = 0
  sinon.stub(tracer._tracer, 'startSpan').callsFake(function (...args) {
    assert.ok(++created <= 200, 'cold-start conversion must not consume its own module loads')
    return Reflect.apply(startSpan, this, args)
  })
}
const subscribed = { start: start.hasSubscribers, end: end.hasSubscribers }
if (config.inactive) {
  assert.deepStrictEqual(subscribed, before)
  assert.strictEqual(globalThis[Symbol.for('dd-trace')].lambda?.coldStart, undefined)
} else {
  const roots = capture.getTraceTree()
  if (config.capture) {
    assert.ok(roots.length > 0, 'capture starts before core initialization')
    const capturedStartup = roots.some(node => node.filename.replaceAll('\\', '/').includes('/packages/'))
    assert.ok(capturedStartup, 'tracer startup modules were captured')
  } else {
    assert.strictEqual(roots.length, 0)
    if (!config.noPublications) assert.deepStrictEqual(subscribed, before)
  }
}
if (config.loadFailure) {
  assert.throws(() => require('./cold-start-failure'), { message: 'cold-start module failure' })
}
require('./cold-start-parent')
const { wrap } = require('../../../src/lambda/facade')
const lookup = promisify(require('node:dns').lookup)
const failure = new Error('customer failure')
let invocation = 0
const handler = async () => tracer.trace('customer', async () => {
  await lookup('localhost', { family: 4 })
  invocation++
  if (invocation === 2) require('./cold-start-warm')
  if (config.outcome === 'reject') throw failure
  return 42
})
const callbackHandler = (event, context, callback) => handler().then(value => callback(null, value), callback)
let extractorCalls = 0
const wrapped = wrap(config.outcome === 'callback' ? callbackHandler : handler, {
  injectLogContext: false,
  createInferredSpan: config.inferred,
  traceExtractor: config.customDelay
    ? async event => {
      await Promise.resolve()
      if (extractorCalls++ === 0) {
        clock.tick(10001)
        require('./cold-start-extractor')
      }
      return {
        traceId: event.headers['x-datadog-trace-id'],
        parentId: event.headers['x-datadog-parent-id'],
        sampleMode: 2,
        source: 'event',
      }
    }
    : undefined,
  ...(config.min === undefined ? {} : { minColdStartTraceDuration: config.min }),
  ...(config.skip === undefined ? {} : { coldStartTraceSkipLib: config.skip }),
})
assert.strictEqual(wrap(wrapped), wrapped)
if (config.delay !== undefined) clock.tick(config.delay - 40)
async function main () {
  if (config.disabledFirst) tracer.use('aws-lambda', false)
  for (let i = 0; i < 3; i++) {
    if (config.disabledFirst && i === 1) tracer.use('aws-lambda', {})
    const event = structuredClone(require('../../../../datadog-plugin-aws-lambda/test/fixtures/api-gateway-v2.json'))
    event.headers = {
      host: 'example.test',
      'x-datadog-trace-id': String(1200 + i),
      'x-datadog-parent-id': String(5600 + i),
      'x-datadog-sampling-priority': '2',
    }
    event.requestContext.timeEpoch = Date.now() - 1
    const result = wrapped(event, {
      functionName: 'cold-start-native', awsRequestId: String(i), getRemainingTimeInMillis: () => 30000,
    })
    if (config.outcome === 'reject') await assert.rejects(result, error => error === failure)
    else assert.strictEqual(await result, 42)
    // The source's first public flush loads its lazy client after cold conversion; the next call drains it.
    const remaining = capture.getTraceTree().map(node => node.filename)
    assert.deepStrictEqual(remaining, i === 0 && config.capture
      ? [require.resolve('../../../src/dogstatsd')]
      : [], 'only the source first-flush client load can remain until the next invocation')
    if (!config.inactive) {
      assert.deepStrictEqual(globalThis[Symbol.for('dd-trace')].lambda.coldStart.stack, [], 'no load stays open')
    }
    assert.strictEqual(tracer.scope().active(), null)
  }
  process.stdout.write(JSON.stringify({ coldStartResult: { subscribed, before, invocations: invocation } }) + '\n')
  clock.restore()
  stopScrubber()
}
main().catch(error => {
  clock.restore()
  stopScrubber()
  process.stderr.write(String(error.stack || error) + '\n')
  process.exitCode = 1
})
