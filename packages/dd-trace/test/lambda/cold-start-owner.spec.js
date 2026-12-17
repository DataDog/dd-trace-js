'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const { describe, it } = require('mocha')

describe('Lambda capture activation', () => {
  for (const mode of ['direct', 'invalid', 'monitor', 'promote']) {
    it(`retains no ownerless module tree with ${mode}`, () => {
      const env = {
        ...process.env,
        AWS_LAMBDA_FUNCTION_NAME: 'owner-test',
        DD_TRACE_ENABLED: 'true',
        DD_INJECT_FORCE: 'true',
        DD_COLD_START_TRACING: 'true',
        DD_LOGS_INJECTION: 'false',
        DD_TRACE_STARTUP_LOGS: 'false',
      }
      for (const name of ['DD_TRACE_DISABLED_PLUGINS', 'DD_TRACE_DISABLED_INSTRUMENTATIONS',
        'DD_TRACE_AWS_LAMBDA_ENABLED', '_X_AMZN_TRACE_ID', 'OTEL_TRACES_EXPORTER', 'OTEL_LOGS_EXPORTER',
        'OTEL_METRICS_EXPORTER', 'LAMBDA_TASK_ROOT', 'DD_LAMBDA_HANDLER']) delete env[name]
      // The layer's handler redirect lets dd-trace hook the customer module with a monitor-only wrapper.
      if (mode === 'monitor' || mode === 'promote') {
        env.LAMBDA_TASK_ROOT = path.join(__dirname, 'fixtures')
        env.DD_LAMBDA_HANDLER = 'cold-start-ownerless-handler.handler'
      }
      const result = spawnSync(process.execPath, [require.resolve('./fixtures/cold-start-owner-runner'), mode], {
        env, encoding: 'utf8', timeout: 5000,
      })
      assert.strictEqual(result.status, 0, result.stderr || result.stdout)
      const records = result.stdout.split('\n').flatMap(line => {
        try { return [JSON.parse(line)] } catch { return [] }
      })
      assert.ok(records.some(r => r.ownerCheck === mode))
      const spans = records.flatMap(r => r.traces?.flat() || [])
      const owners = spans.filter(s => s.name === 'aws.lambda')
      assert.strictEqual(owners.length, mode === 'promote' ? 1 : 0)
      if (mode === 'monitor' || mode === 'promote') {
        const customers = spans.filter(s => s.name === 'customer')
        assert.strictEqual(customers.length, 3)
        for (const customer of customers) {
          const dns = spans.filter(s => s.name === 'dns.lookup' && s.parent_id === customer.span_id)
          assert.strictEqual(dns.length, 1, 'customer DNS remains instrumented')
          assert.strictEqual(dns[0].trace_id, customer.trace_id)
        }
      }
      if (owners.length) {
        assert.strictEqual(BigInt('0x' + owners[0].trace_id), 1202n)
        assert.strictEqual(BigInt('0x' + owners[0].parent_id), 5602n)
        assert.strictEqual(spans.filter(s => s.name === 'customer' && s.parent_id === owners[0].span_id).length, 1)
      }
    })
  }
})
