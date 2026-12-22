'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { describe, it } = require('mocha')

/** @param {object} options Init failure scenario. */
function run (options) {
  const env = {
    ...process.env,
    AWS_LAMBDA_FUNCTION_NAME: 'load-failure',
    DD_INJECT_FORCE: 'true',
    DD_COLD_START_TRACING: 'false',
    DD_ENHANCED_METRICS: options.enhanced === false ? 'false' : 'true',
    DD_TRACE_ENABLED: options.traceEnv ?? 'true',
    DD_API_KEY: '',
    DD_KMS_API_KEY: '',
    DD_API_KEY_SECRET_ARN: '',
  }
  for (const key of ['_X_AMZN_TRACE_ID', 'DD_TRACE_DISABLED_PLUGINS', 'DD_TRACE_DISABLED_INSTRUMENTATIONS',
    'DD_TRACE_AWS_LAMBDA_ENABLED', 'OTEL_TRACES_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_METRICS_EXPORTER']) {
    delete env[key]
  }
  if (options.traceEnv === 'unset') delete env.DD_TRACE_ENABLED
  const result = spawnSync(process.execPath, [require.resolve('./fixtures/init-failure-runner'),
    JSON.stringify({ shimVersion: '12.144.0', ...options })], { env, encoding: 'utf8', timeout: 5000 })
  assert.strictEqual(result.status, 0, result.stderr || result.stdout)
  const records = result.stdout.split('\n').flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  const reports = records.filter(record => record.lambdaInitFailure)
  assert.strictEqual(reports.length, 1)
  return { ...reports[0].lambdaInitFailure, metrics: records.filter(record => record.m) }
}

describe('Lambda handler-load failure rendering', () => {
  for (const enhanced of [false, true]) {
    it(`renders source span tags and the independent enhanced-metric gate, enhanced=${enhanced}`, () => {
      const report = run({ enhanced })
      assert.deepStrictEqual(report.channels, { prepare: 0, start: 0, end: 0 })
      assert.strictEqual(report.spans.filter(span => span.name === 'aws.lambda').length, 1)
      const span = report.spans.find(span => span.name === 'aws.lambda')
      assert.strictEqual(span.service, 'aws.lambda')
      assert.strictEqual(span.type, 'serverless')
      assert.strictEqual(span.meta.operation_name, 'aws.lambda')
      assert.strictEqual(span.metrics['error.status'], 500)
      assert.strictEqual(span.resource, 'nested/index.handler')
      assert.strictEqual(span.error, 1)
      assert.strictEqual(span.start, 1_699_999_999_900_000_000)
      assert.strictEqual(span.duration, 100_000_000)
      assert.strictEqual(span.meta['error.type'], 'ReferenceError')
      assert.strictEqual(span.meta['error.message'], 'customer import failed')
      assert.strictEqual(span.meta['error.stack'], 'ReferenceError: customer import failed\n    at customer.js:1:1')
      assert.strictEqual(span.meta.resource_names, 'nested/index.handler')
      assert.deepStrictEqual(report.order, enhanced ? ['span', 'metric', 'rendered'] : ['span', 'rendered'])
      assert.strictEqual(report.metrics.length, enhanced ? 1 : 0)
      if (enhanced) {
        assert.strictEqual(report.metrics[0].m, 'aws.lambda.enhanced.errors')
        assert.deepStrictEqual(report.metrics[0].t, ['cold_start:true', 'datadog_lambda:v12.144.0',
          `runtime:nodejs${process.versions.node.split('.')[0]}.x`])
      }
    })
  }

  for (const traceEnv of ['unset', 'true', 'TrUe', 'false', '1', '0', '']) {
    it(`retains the source true-only tracing gate for ${JSON.stringify(traceEnv)}`, () => {
      const report = run({ traceEnv })
      const enabled = ['unset', 'true', 'TrUe'].includes(traceEnv)
      assert.strictEqual(report.spans.filter(span => span.name === 'aws.lambda').length, enabled ? 1 : 0)
      assert.strictEqual(report.metrics.length, 1)
      assert.strictEqual(report.rejected, undefined)
    })
  }

  it('retains immediate settlement when both source tracing and metrics gates are disabled', () => {
    const report = run({ traceEnv: 'false', enhanced: false, initialize: false, settlementOrder: true })
    assert.deepStrictEqual(report.order, ['settled', 'microtask', 'rendered'])
  })

  it('emits enhanced errors without initializing APM', () => {
    const report = run({ traceEnv: 'false', initialize: false })
    assert.deepStrictEqual(report.spans, [])
    assert.strictEqual(report.metrics.length, 1)
    assert.strictEqual(report.metrics[0].m, 'aws.lambda.enhanced.errors')
  })

  it('preserves the source availability failure when tracing was not initialized', () => {
    const report = run({ initialize: false })
    assert.deepStrictEqual(report.rejected, {
      name: 'TypeError', message: "Cannot read properties of null (reading 'finish')",
    })
    assert.deepStrictEqual(report.metrics, [])
  })

  it('leaves startup customer metrics queued for an actual invocation', () => {
    const report = run({ queue: true, traceEnv: 'false', initialize: false })
    assert.deepStrictEqual(report.metrics.map(metric => metric.m), [
      'aws.lambda.enhanced.errors', 'aws.lambda.enhanced.invocations', 'startup.customer',
    ])
    assert.ok(report.metrics[0].t.includes('cold_start:true'))
    assert.ok(report.metrics[1].t.includes('cold_start:true'))
  })

  it('delivers the error metric through the real extension UDP path', () => {
    const report = run({ extension: true })
    assert.strictEqual(report.metrics.length, 0)
    assert.strictEqual(report.packets.length, 1)
    assert.match(report.packets[0], /^aws\.lambda\.enhanced\.errors:1\|d\|#cold_start:true,/)
    assert.strictEqual(report.rejected, undefined)
  })
})
