'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const { describe, it } = require('mocha')

/** @param {Record<string, string|undefined>} env Overrides; undefined removes a variable. */
function getEnv (env = {}) {
  const processEnv = {
    ...process.env,
    AWS_LAMBDA_FUNCTION_NAME: 'cold-start-native',
    DD_TRACE_ENABLED: 'true',
    DD_INJECT_FORCE: 'true',
    DD_MIN_COLD_START_DURATION: '1',
    DD_COLD_START_TRACING: 'true',
    DD_COLD_START_TRACE_SKIP_LIB: './opentracing/tracer',
    DD_LOGS_INJECTION: 'false',
    ...env,
  }
  for (const key of ['SPEC', 'SERVICES', '_X_AMZN_TRACE_ID', 'AWS_LAMBDA_INITIALIZATION_TYPE',
    'DD_TRACE_DISABLED_PLUGINS', 'DD_TRACE_DISABLED_INSTRUMENTATIONS', 'DD_TRACE_AWS_LAMBDA_ENABLED',
    'OTEL_TRACES_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_METRICS_EXPORTER']) delete processEnv[key]
  Object.assign(processEnv, env)
  for (const key of Object.keys(processEnv)) if (processEnv[key] === undefined) delete processEnv[key]
  return processEnv
}

function invoke (config, env = {}) {
  const result = spawnSync(process.execPath, [require.resolve('./fixtures/cold-start-runner'),
    JSON.stringify({ capture: true, inferred: false, ...config })], {
    env: getEnv(env), encoding: 'utf8', timeout: 5000,
  })
  assert.strictEqual(result.status, 0, result.stderr || result.stdout)
  const records = result.stdout.split('\n').flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  })
  assert.strictEqual(records.find(r => r.coldStartResult)?.coldStartResult.invocations, 3)
  return records.flatMap(r => r.traces?.flat() || [])
}

function assertGraph (spans, {
  inferred = false, suppressed = false, proactive = false, disabledFirst = false,
} = {}) {
  const owners = spans.filter(s => s.name === 'aws.lambda')
  assert.strictEqual(owners.length, disabledFirst ? 2 : 3)
  const byId = new Map(spans.map(s => [s.span_id, s]))
  assert.strictEqual(byId.size, spans.length, 'each span is exported once across all payloads')
  for (const owner of owners) {
    const i = Number(owner.meta.request_id)
    assert.strictEqual(BigInt('0x' + owner.trace_id).toString(), String(1200 + i))
    assert.strictEqual(owner.meta.cold_start, String(i === 0 && !proactive))
    assert.strictEqual(owner.metrics.proactive_initialization, proactive && i === 0 ? 1 : undefined)
    const parent = inferred ? byId.get(owner.parent_id) : undefined
    if (inferred) {
      assert.strictEqual(parent.name, 'aws.httpapi')
      assert.strictEqual(parent.trace_id, owner.trace_id)
    }
    assert.strictEqual(BigInt('0x' + (parent || owner).parent_id).toString(), String(5600 + i))
    const child = spans.find(s => s.name === 'customer' && s.parent_id === owner.span_id)
    assert.ok(child)
    assert.strictEqual(child.trace_id, owner.trace_id)
    const dns = spans.filter(s => s.name === 'dns.lookup' && s.parent_id === child.span_id)
    assert.strictEqual(dns.length, 1, 'customer DNS remains instrumented and correctly parented')
    assert.strictEqual(dns[0].trace_id, owner.trace_id)
  }
  const cold = spans.filter(s => s.name === 'aws.lambda.load' || s.name.startsWith('aws.lambda.require'))
  if (suppressed) { assert.strictEqual(cold.length, 0); return }
  const first = owners.find(s => s.meta.request_id === '0')
  const load = cold.filter(s => s.name === 'aws.lambda.load')
  assert.strictEqual(load.length, disabledFirst ? 0 : 1)
  if (first) {
    assert.strictEqual(load[0].parent_id, inferred ? first.parent_id : first.span_id)
    assert.strictEqual(load[0].trace_id, first.trace_id)
    assert.ok(load[0].start + load[0].duration <= first.start)
  }
  for (const node of cold.filter(s => s.name.startsWith('aws.lambda.require'))) {
    const warm = node.meta.filename.endsWith('cold-start-warm.js')
    const second = owners.find(s => s.meta.request_id === '1')
    if (warm) {
      assert.strictEqual(node.parent_id, second.span_id)
      assert.strictEqual(node.trace_id, second.trace_id)
      assert.ok(node.start >= second.start - 2e6, 'source millisecond precision bounds the warm start')
    } else {
      assert.strictEqual(node.trace_id, first.trace_id)
      assert.ok(node.start + node.duration <= first.start)
    }
  }
}

describe('Lambda cold-start startup and lifecycle', () => {
  for (const inferred of [false, true]) {
    for (const outcome of ['promise', 'callback', 'reject']) {
      it(`preserves cold/warm parents and ${outcome} completion with inferred=${inferred}`, () => {
        const spans = invoke({ inferred, outcome })
        assertGraph(spans, { inferred })
        assert.strictEqual(spans.filter(s => s.meta?.filename?.endsWith('cold-start-parent.js')).length, 1)
        assert.strictEqual(spans.filter(s => s.meta?.filename?.endsWith('cold-start-child.js')).length, 1)
        assert.strictEqual(spans.filter(s => s.meta?.filename?.endsWith('cold-start-warm.js')).length, 1)
      })
    }
  }

  for (const [outcome, inferred] of [['promise', false], ['callback', true], ['reject', true]]) {
    it(`drains conversion loads at zero minimum with span-leak debugging and ${outcome}`, () => {
      const spans = invoke({ min: 0, outcome, inferred }, { DD_TRACE_SPAN_LEAK_DEBUG: '1' })
      // The zero threshold includes core-internal requires too; retain the source fixture graph assertions.
      const graph = spans.filter(span => !span.name.startsWith('aws.lambda.require') ||
        /cold-start-(?:parent|child|warm)\.js$/.test(span.meta?.filename))
      assertGraph(graph, { inferred })
      assert.ok(spans.some(span => span.meta?.filename?.endsWith('/spanleak.js')))
      // Wrapping loads the lazy public metrics client inside the cold start, never under a later warm invocation.
      const clients = spans.filter(span => span.meta?.filename === require.resolve('../../src/dogstatsd'))
      assert.deepStrictEqual(clients.map(span => spans.find(parent => parent.span_id === span.parent_id)?.name),
        ['aws.lambda.load'])
    })
  }

  it('sets sandbox state before awaiting a custom extractor and includes its module loads', () => {
    const spans = invoke({ customDelay: true })
    assertGraph(spans)
    const node = spans.find(s => s.meta?.filename?.endsWith('cold-start-extractor.js'))
    const load = spans.find(s => s.name === 'aws.lambda.load')
    assert.ok(node)
    assert.strictEqual(node.parent_id, load.span_id)
  })

  for (const delay of [9999, 10000, 10001]) {
    it(`preserves the source proactive boundary at ${delay}ms`, () => {
      assertGraph(invoke({ delay }), { proactive: delay > 10000 })
    })
  }

  for (const value of ['false', 'FALSE', '1', '']) {
    it(`does not collect module loads for source-disabled value ${JSON.stringify(value)}`, () => {
      assertGraph(invoke({ capture: false }, { DD_COLD_START_TRACING: value }), { suppressed: true })
    })
  }

  for (const initialization of ['provisioned-concurrency', 'lambda-managed-instances']) {
    it(`retains the source ${initialization} span suppression and warm cleanup`, () => {
      const spans = invoke({ capture: initialization !== 'lambda-managed-instances' }, {
        AWS_LAMBDA_INITIALIZATION_TYPE: initialization,
      })
      assertGraph(spans, { suppressed: true })
    })
  }

  it('leaves non-Lambda startup without a collector or sandbox state', () => {
    const spans = invoke({ inactive: true, capture: false }, { AWS_LAMBDA_FUNCTION_NAME: undefined })
    assert.strictEqual(spans.filter(s => s.name === 'aws.lambda').length, 0)
  })

  for (const name of ['aws-lambda', 'lambda']) {
    it(`leaves startup without a collector while instrumentation ${name} is disabled`, () => {
      const spans = invoke({ inactive: true, capture: false }, { DD_TRACE_DISABLED_INSTRUMENTATIONS: name })
      assert.strictEqual(spans.filter(s => s.name === 'aws.lambda').length, 0)
    })
  }

  it('completes requires that follow an import reported without a load end', () => {
    const result = spawnSync(process.execPath, [
      '--require', path.join(__dirname, 'fixtures/cold-start-preload.js'),
      '--import', path.join(__dirname, '../../../../initialize.mjs'),
      path.join(__dirname, 'fixtures/cold-start-esm.mjs'),
    ], { env: getEnv({ DD_TRACE_STARTUP_LOGS: 'false' }), encoding: 'utf8', timeout: 5000 })
    assert.strictEqual(result.status, 0, result.stderr || result.stdout)
  })

  it('keeps tracing-disabled handlers working without module-load accumulation', () => {
    const spans = invoke({ capture: false, noPublications: true }, { DD_TRACE_ENABLED: 'false' })
    assert.strictEqual(spans.length, 0)
  })

  it('filters an exact skipped module and its subtree while preserving a warm require', () => {
    const spans = invoke({ min: 1, skip: './cold-start-parent' })
    assertGraph(spans)
    assert.strictEqual(spans.filter(s => /cold-start-(?:parent|child)\.js$/.test(s.meta?.filename)).length, 0)
    assert.strictEqual(spans.filter(s => s.meta?.filename?.endsWith('cold-start-warm.js')).length, 1)
  })

  for (const [name, config, env, expected] of [
    ['skip-only option is overwritten', { skip: './cold-start-parent' }, {}, 1],
    ['explicit minimum retains empty skip default', { min: 1 },
      { DD_COLD_START_TRACE_SKIP_LIB: './cold-start-parent' }, 1],
    ['omitted minimum selects the env skip', {}, { DD_COLD_START_TRACE_SKIP_LIB: './cold-start-parent' }, 0],
  ]) {
    it(`preserves the source skip/minimum guard: ${name}`, () => {
      const spans = invoke(config, env)
      assertGraph(spans)
      assert.strictEqual(spans.filter(s => s.meta?.filename?.endsWith('cold-start-parent.js')).length, expected)
      assert.strictEqual(spans.filter(s => s.meta?.filename?.endsWith('cold-start-child.js')).length, expected)
    })
  }

  it('balances failed module loads before tracing the next module and invoking the handler', () => {
    const spans = invoke({ loadFailure: true })
    assertGraph(spans)
    const load = spans.find(s => s.name === 'aws.lambda.load')
    const failed = spans.find(s => s.meta?.filename?.endsWith('cold-start-failure.js'))
    const next = spans.find(s => s.meta?.filename?.endsWith('cold-start-parent.js'))
    assert.ok(failed)
    assert.strictEqual(failed.parent_id, load.span_id)
    assert.strictEqual(next.parent_id, load.span_id)
  })

  it('keeps the source load span when the minimum duration filters every module', () => {
    const spans = invoke({ min: 1000000 })
    assertGraph(spans)
    assert.strictEqual(spans.filter(s => s.name.startsWith('aws.lambda.require')).length, 0)
  })

  it('advances sandbox state and drains capture while the native plugin is disabled', () => {
    assertGraph(invoke({ disabledFirst: true }), { disabledFirst: true })
  })
})
