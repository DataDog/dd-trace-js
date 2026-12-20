'use strict'

const assert = require('node:assert/strict')

const mode = process.argv[2]
const tracer = require('../../../../..').init({
  startupLogs: false,
  remoteConfig: { enabled: false },
  runtimeMetrics: false,
  flushInterval: 0,
  experimental: { exporter: 'log' },
})
const capture = require('../../../src/lambda/cold-start')
const assertEmpty = () => {
  assert.strictEqual(capture.getTraceTree().length, 0, 'no roots without a capture owner')
  assert.strictEqual(globalThis[Symbol.for('dd-trace')].lambda?.coldStart, undefined)
}

async function main () {
  assertEmpty()
  if (mode === 'invalid') {
    assert.throws(() => require('../../../src/lambda/facade').wrap(42), { name: 'TypeError' })
  }
  if (mode === 'direct' || mode === 'invalid') {
    for (let i = 0; i < 1000; i++) require('node:fs')
    assertEmpty()
  } else {
    let { handler } = require('./cold-start-ownerless-handler')
    for (let i = 0; i < 3; i++) {
      const owns = mode === 'promote' && i === 2
      if (owns) handler = require('../../../src/lambda/facade').wrap(handler, { createInferredSpan: false })
      const event = {
        headers: {
          'x-datadog-trace-id': String(1200 + i), 'x-datadog-parent-id': String(5600 + i),
        },
      }
      assert.strictEqual(await handler(event, {
        functionName: 'owner-test', awsRequestId: String(i), getRemainingTimeInMillis: () => 30000,
      }), 42)
      if (owns) {
        // Source first-flush lazy loading is drained on the next owned invocation.
        assert.deepStrictEqual(capture.getTraceTree().map(node => node.filename),
          [require.resolve('../../../src/dogstatsd')])
        assert.deepStrictEqual(globalThis[Symbol.for('dd-trace')].lambda.coldStart.stack, [])
      } else assertEmpty()
      assert.strictEqual(tracer.scope().active(), null)
    }
  }
  process.stdout.write(JSON.stringify({ ownerCheck: mode }) + '\n')
}
main().catch(error => { process.stderr.write(String(error.stack || error) + '\n'); process.exitCode = 1 })
