'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { describe, it } = require('mocha')

const sourceDefaults = require('./fixtures/shim-config.json')

describe('Lambda resolved shim configuration', () => {
  it('uses shim version metadata without adding it to the live defaults or customer options', () => {
    const script = `
      const assert = require('node:assert/strict')
      const tracer = require(${JSON.stringify(require.resolve('../../../..'))}).init({
        startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false },
        flushInterval: 0, experimental: { exporter: 'log' }
      })
      const spans = []
      tracer._tracer._exporter.export = trace => spans.push(...JSON.parse(JSON.stringify(trace)))
      const facade = require(${JSON.stringify(require.resolve('../../src/lambda/facade'))})
      const defaults = ${JSON.stringify(sourceDefaults)}
      const user = { enhancedMetrics: true, logForwarding: true, injectLogContext: false,
        datadogLambdaVersion: 'caller-value' }
      const binding = { datadogLambdaVersion: '12.144.0', userConfig: user, getConfig: () => defaults }
      const handler = facade.wrap(() => 42, { ...defaults, ...user }, binding)
      handler({}, { functionName: 'config-version', getRemainingTimeInMillis: () => 5000 }).then(value => {
        assert.strictEqual(value, 42)
        assert.strictEqual(spans.filter(span => span.name === 'aws.lambda').length, 1)
        assert.strictEqual(spans.find(span => span.name === 'aws.lambda').meta.datadog_lambda, '12.144.0')
        assert.strictEqual('datadogLambdaVersion' in defaults, false)
        assert.strictEqual(user.datadogLambdaVersion, 'caller-value')
      }).catch(error => { console.error(error); process.exitCode = 1 })
    `
    const result = spawnSync(process.execPath, ['--eval', script], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        AWS_LAMBDA_FUNCTION_NAME: 'config-version',
        DD_TRACE_ENABLED: 'true',
        DD_INJECT_FORCE: 'true',
        DD_COLD_START_TRACING: 'false',
      },
    })
    assert.strictEqual(result.status, 0, result.stderr || result.stdout)
    const metrics = result.stdout.split('\n').flatMap(line => {
      try { const metric = JSON.parse(line); return metric.m ? [metric] : [] } catch { return [] }
    })
    assert.strictEqual(metrics.length, 1)
    assert.ok(metrics[0].t.includes('datadog_lambda:v12.144.0'))
  })

  it('retains explicit null inference, logging and payload gates over enabled core defaults', () => {
    const eventFile = require.resolve('../../../datadog-plugin-aws-lambda/test/fixtures/api-gateway-v2.json')
    const script = `
      const assert = require('node:assert/strict')
      const tracer = require(${JSON.stringify(require.resolve('../../../..'))}).init({
        startupLogs: false, runtimeMetrics: false, remoteConfig: { enabled: false },
        flushInterval: 0, experimental: { exporter: 'log' }
      })
      const spans = []
      tracer._tracer._exporter.export = trace => spans.push(...JSON.parse(JSON.stringify(trace)))
      const facade = require(${JSON.stringify(require.resolve('../../src/lambda/facade'))})
      const defaults = ${JSON.stringify(sourceDefaults)}
      const binding = { datadogLambdaVersion: '12.144.0', getConfig: () => defaults }
      const messages = []
      console.log = (...args) => messages.push(args)
      const handler = facade.wrap(() => { console.log('customer'); return { statusCode: 200 } }, {
        ...defaults, createInferredSpan: null, injectLogContext: null, captureLambdaPayload: null,
        enhancedMetrics: false, logForwarding: true
      }, binding)
      const event = require(${JSON.stringify(eventFile)})
      handler(event, { functionName: 'null-config', getRemainingTimeInMillis: () => 5000 }).then(() => {
        assert.deepStrictEqual(messages, [['customer']])
        assert.strictEqual(spans.filter(span => span.name === 'aws.httpapi').length, 0)
        const owners = spans.filter(span => span.name === 'aws.lambda')
        assert.strictEqual(owners.length, 1)
        assert.strictEqual(Object.keys({ ...owners[0].meta, ...owners[0].metrics })
          .filter(key => key.startsWith('function.request')).length, 0)
      }).catch(error => { console.error(error); process.exitCode = 1 })
    `
    const result = spawnSync(process.execPath, ['--eval', script], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        AWS_LAMBDA_FUNCTION_NAME: 'null-config',
        DD_TRACE_ENABLED: 'true',
        DD_INJECT_FORCE: 'true',
        DD_COLD_START_TRACING: 'false',
        DD_CAPTURE_LAMBDA_PAYLOAD: 'true',
        DD_LOGS_INJECTION: 'true',
      },
    })
    assert.strictEqual(result.status, 0, result.stderr || result.stdout)
  })

  it('keeps later default-only wrapper changes live for an existing invocation and metrics listener', () => {
    const result = spawnSync(process.execPath, [require.resolve('./fixtures/shim-config-runner')], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        AWS_LAMBDA_FUNCTION_NAME: 'config-alias',
        DD_TRACE_ENABLED: 'true',
        DD_INJECT_FORCE: 'true',
        DD_COLD_START_TRACING: 'false',
      },
    })
    assert.strictEqual(result.status, 0, result.stderr || result.stdout)
    const records = result.stdout.split('\n').flatMap(line => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
    const report = records.find(record => record.shimDefaultMutation).shimDefaultMutation
    assert.deepStrictEqual(report.defaultSnapshots, [[true, true], [true, true], [true, true], [false, false]])
    assert.strictEqual(records.filter(record => record.m === 'aws.lambda.enhanced.invocations').length, 3)
  })
})
