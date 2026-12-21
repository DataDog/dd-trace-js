'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { describe, it } = require('mocha')

function run (options = {}) {
  const env = {
    ...process.env,
    AWS_LAMBDA_FUNCTION_NAME: 'metrics-test',
    DD_INJECT_FORCE: 'true',
    DD_TRACE_ENABLED: options.tracing === false ? 'false' : 'true',
    DD_COLD_START_TRACING: 'false',
    DD_TAGS: 'team:lambda',
    DD_SERVICE: 'lambda-service',
    DD_ENV: 'test',
  }
  for (const key of ['_X_AMZN_TRACE_ID', 'DD_DOGSTATSD_HOST', 'DD_DOGSTATSD_PORT', 'DD_AGENT_HOST',
    'DD_TRACE_DISABLED_PLUGINS', 'DD_TRACE_DISABLED_INSTRUMENTATIONS', 'DD_TRACE_AWS_LAMBDA_ENABLED',
    'OTEL_TRACES_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_METRICS_EXPORTER']) delete env[key]
  const result = spawnSync(process.execPath, [require.resolve('./fixtures/metrics-runner'),
    JSON.stringify({ shimVersion: '12.144.0', ...options })], { env, encoding: 'utf8', timeout: 5000 })
  assert.strictEqual(result.status, 0, result.stderr || result.stdout)
  const records = result.stdout.split('\n').flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  const reports = records.filter(record => record.lambdaMetrics)
  assert.strictEqual(reports.length, 1)
  return { ...reports[0].lambdaMetrics, metrics: records.filter(record => record.m) }
}

/**
 * @param {object} report Captured real-tracer result.
 * @param {boolean} inferred Whether an inferred span is enabled.
 */
function assertGraph (report, inferred) {
  const { spans, headers, order } = report
  const owners = spans.filter(span => span.name === 'aws.lambda')
  assert.strictEqual(owners.length, 2, 'one invocation owner per warm call across every payload')
  assert.strictEqual(new Set(spans.map(span => span.span_id)).size, spans.length)
  for (let i = 0; i < 2; i++) {
    const owner = owners.find(span => span.meta.request_id === String(i))
    assert.strictEqual(BigInt('0x' + owner.trace_id).toString(), String(1200 + i))
    const parent = inferred ? spans.find(span => span.span_id === owner.parent_id) : undefined
    if (inferred) {
      assert.strictEqual(parent.name, 'aws.httpapi')
      assert.strictEqual(parent.trace_id, owner.trace_id)
    }
    assert.strictEqual(BigInt('0x' + (parent || owner).parent_id).toString(), String(5600 + i))
    const child = spans.find(span => span.name === 'customer' && span.parent_id === owner.span_id)
    assert.ok(child)
    assert.strictEqual(child.trace_id, owner.trace_id)
    const dns = spans.filter(span => span.name === 'dns.lookup' && span.resource === 'localhost' &&
      span.parent_id === child.span_id)
    assert.strictEqual(dns.length, 1, 'customer DNS remains parented under its current child span')
    assert.strictEqual(dns[0].trace_id, owner.trace_id)
    assert.deepStrictEqual(headers[i], {
      'x-datadog-trace-id': String(1200 + i),
      'x-datadog-parent-id': BigInt('0x' + child.span_id).toString(),
      'x-datadog-sampling-priority': '2',
    })
    assert.ok(order.indexOf(`${i}:aws.lambda:finish`) < order.indexOf(`${i}:public-flush`))
    if (inferred) assert.ok(order.indexOf(`${i}:public-flush`) < order.indexOf(`${i}:aws.httpapi:finish`))
  }
}

describe('Lambda metrics invocation lifecycle', () => {
  for (const inferred of [false, true]) {
    for (const outcome of ['promise', 'callback', 'throw', 'undefined']) {
      it(`retains ${outcome} outcomes and the current warm graph with inferred=${inferred}`, () => {
        const report = run({ inferred, outcome, asyncExtraction: true })
        assertGraph(report, inferred)
        const names = report.metrics.map(metric => metric.m)
        assert.strictEqual(names.filter(name => name === 'aws.lambda.enhanced.invocations').length, 2)
        assert.strictEqual(names.filter(name => name === 'aws.lambda.enhanced.errors').length,
          ['throw', 'undefined'].includes(outcome) ? inferred ? 4 : 2 : 0)
        assert.deepStrictEqual(names.filter(name => !name.startsWith('aws.lambda.')), [
          'queued.0', 'queued.1', 'queued.dated', 'during', 'during.dated', 'between', 'during', 'during.dated',
        ])
        for (const metric of report.metrics.filter(metric => metric.m === 'during')) {
          assert.deepStrictEqual(metric.t, ['caller:during', `dd_lambda_layer:datadog-node${process.version}`])
        }
        for (const metric of report.metrics.filter(metric => metric.m.endsWith('.dated'))) {
          assert.deepStrictEqual(metric.t, ['caller:dated', `dd_lambda_layer:datadog-node${process.version}`,
            'team:lambda', 'service:lambda-service', 'env:test'])
        }
        const invocations = report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.invocations')
        assert.ok(invocations[0].t.includes('cold_start:true'))
        assert.ok(invocations[1].t.includes('cold_start:false'))
        assert.ok(invocations.every(metric => metric.t.includes('datadog_lambda:v12.144.0')))
      })
    }
  }

  for (const throwValue of ['undefined', 'null', 'false', 'zero', 'empty', 'string', 'object', 'described']) {
    it(`retains source exception tags independently of error metric emission for ${throwValue}`, () => {
      const report = run({ outcome: 'throw', throwValue })
      assertGraph(report, false)
      const owners = report.spans.filter(span => span.name === 'aws.lambda')
      assert.ok(owners.every(span => span.error === (throwValue === 'described' ? 1 : 0)))
      assert.strictEqual(report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.errors').length, 2)
    })
  }

  for (const enhanced of [false, true]) {
    it(`retains source HTTP 5xx and partial-batch gates with enhancedMetrics=${enhanced}`, () => {
      const http = run({ inferred: true, status: 503, enhanced })
      assertGraph(http, true)
      assert.strictEqual(http.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.errors').length, 2)
      const batch = run({ batch: true, enhanced })
      const failures = batch.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.batch_item_failures')
      assert.strictEqual(failures.length, 2)
      assert.ok(batch.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.batch_item_failures')
        .every(metric => metric.v === 2))
      assert.strictEqual(batch.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.invocations').length,
        enhanced ? 2 : 0)
    })

    it(`emits streaming TTFB once per invocation with enhancedMetrics=${enhanced}`, () => {
      const report = run({ streaming: true, enhanced })
      assertGraph(report, false)
      assert.deepStrictEqual(report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.time_to_first_byte')
        .map(metric => metric.v), [4, 4])
    })
  }

  it('retains zero-count batch metrics and the bounded startup queue overflow behavior', () => {
    const report = run({ batch: true, batchCount: 0, overflow: true })
    assert.deepStrictEqual(report.metrics.filter(metric => metric.m.startsWith('queued.')).map(metric => metric.m),
      ['queued.1024', 'queued.dated'])
    assert.deepStrictEqual(report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.batch_item_failures')
      .map(metric => metric.v), [0, 0])
  })

  for (const startDelay of [9999, 10000, 10001]) {
    it(`shares source sandbox flags with enhanced metrics at ${startDelay}ms`, () => {
      const report = run({ startDelay })
      const invocations = report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.invocations')
      assert.ok(invocations[0].t.includes(`cold_start:${startDelay <= 10000}`))
      assert.strictEqual(invocations[0].t.includes('proactive_initialization:true'), startDelay > 10000)
      assert.ok(invocations[1].t.includes('cold_start:false'))
      assert.ok(!invocations[1].t.includes('proactive_initialization:true'))
    })
  }

  it('sets sandbox flags at entry before an awaited extractor crosses the proactive threshold', () => {
    const report = run({ asyncExtraction: true, extractionDelay: 10001 })
    const invocations = report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.invocations')
    assert.ok(invocations[0].t.includes('cold_start:true'))
    assert.ok(!invocations[0].t.includes('proactive_initialization:true'))
    assert.ok(invocations[1].t.includes('cold_start:false'))
  })

  it('includes awaited startup in TTFB and emits the drain metric only once', () => {
    const report = run({ streaming: true, asyncExtraction: true, extractionDelay: 11 })
    assert.deepStrictEqual(report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.time_to_first_byte')
      .map(metric => metric.v), [15, 4])
  })

  it('retains source pre-start API metric dropping when a custom extractor sends a metric', () => {
    const report = run({ directAPI: true, asyncExtraction: true, metricFromExtractor: true })
    assertGraph(report, false)
    assert.ok(report.batches.flat().every(metric => metric.metric !== 'extractor'))
  })

  it('keeps immediate warm-call API metrics in the source preparation phase', () => {
    const report = run({ directAPI: true, metricAfterCall: true })
    assert.ok(report.batches.flat().every(metric => metric.metric !== 'after.call'))
  })

  it('retains the listener until asynchronous trace completion settles', () => {
    const report = run({ inferred: true, lateCompletionMetric: true })
    assertGraph(report, true)
    assert.deepStrictEqual(report.metrics.filter(metric => metric.m === 'late.completion')
      .map(metric => metric.v), [0, 1])
  })

  it('retains source default-key caching across wrappers and later environment changes', () => {
    const report = run({ configCache: true, tracing: false })
    assert.deepStrictEqual(report.ciphertexts, ['first-key', 'first-key', 'first-key'])
    assert.deepStrictEqual(report.outcomes, [42, 42, 42])
  })

  it('provides custom, enhanced and batch metrics without initializing APM', () => {
    const report = run({ tracing: false, batch: true })
    assert.deepStrictEqual(report.spans, [])
    assert.ok(report.metrics.some(metric => metric.m === 'during'))
    assert.strictEqual(report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.invocations').length, 2)
    const failures = report.metrics.filter(metric => metric.m === 'aws.lambda.enhanced.batch_item_failures')
    assert.strictEqual(failures.length, 2)
  })

  for (const privateFailure of [false, true]) {
    it(`awaits private API delivery before inferred completion, failure=${privateFailure}`, () => {
      const report = run({ directAPI: true, privateFailure, inferred: true })
      assertGraph(report, true)
      assert.strictEqual(report.batches.length, 2)
      for (let i = 0; i < 2; i++) {
        assert.ok(report.order.indexOf(`${i}:public-flush`) < report.order.indexOf(`${i}:private-send`))
        assert.ok(report.order.indexOf(`${i}:private-send`) < report.order.indexOf(`${i}:aws.httpapi:finish`))
      }
    })
  }

  it('delivers private and public metrics through real UDP while preserving customer DNS', () => {
    const report = run({ extension: true, publicMetric: true, inferred: true })
    assertGraph(report, true)
    assert.strictEqual(report.packets.filter(packet => packet.startsWith('during:')).length, 2)
    assert.strictEqual(report.packets.filter(packet => packet.includes('public.customer:')).length, 2)
    assert.strictEqual(report.metrics.length, 0, 'extension takes precedence over forced enhanced stdout')
  })
})
