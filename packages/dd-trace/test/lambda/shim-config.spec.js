'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { afterEach, beforeEach, describe, it } = require('mocha')

const { getConfig } = require('../../src/lambda/config')
const sourceDefaults = require('./fixtures/shim-config.json')

/**
 * @param {string} name Source environment name.
 * @param {string} fallback Undefined fallback.
 */
function rawEnvironment (name, fallback) {
  return process.env[name] === undefined ? fallback : process.env[name]
}

describe('Lambda shim configuration', () => {
  let oldEnv
  let defaults
  beforeEach(() => {
    oldEnv = process.env
    process.env = Object.fromEntries(Object.entries(oldEnv).filter(([name]) =>
      !name.startsWith('DD_') && !name.startsWith('DATADOG_')))
    defaults = { ...sourceDefaults }
  })
  afterEach(() => { process.env = oldEnv })

  it('mutates the exported defaults only for omitted options, retaining nonempty key and site values', () => {
    process.env.DD_API_KEY = 'first'
    process.env.DD_SITE = 'first.example'
    const first = getConfig(undefined, defaults, rawEnvironment)
    assert.strictEqual(first, defaults)
    process.env.DD_API_KEY = 'second'
    process.env.DD_SITE = 'second.example'
    process.env.DD_ENHANCED_METRICS = 'false'
    const second = getConfig(undefined, defaults, rawEnvironment)
    assert.strictEqual(second, first)
    assert.strictEqual(first.apiKey, 'first')
    assert.strictEqual(first.siteURL, 'first.example')
    assert.strictEqual(first.enhancedMetrics, false)
    const user = { apiKey: '' }
    const explicit = getConfig(user, defaults, rawEnvironment)
    assert.notStrictEqual(explicit, defaults)
    assert.strictEqual(explicit.apiKey, 'second')
    assert.strictEqual(explicit.siteURL, 'first.example')
    assert.deepStrictEqual(user, { apiKey: '' })
  })

  it('keeps source empty-string fallbacks separate from explicit undefined and null', () => {
    process.env.DD_API_KEY = 'env'
    for (const apiKey of [undefined, null, '', 'caller']) {
      const config = getConfig({ apiKey }, defaults, rawEnvironment)
      assert.strictEqual(config.apiKey, apiKey === '' ? 'env' : apiKey)
    }
  })

  for (const [key, name] of Object.entries({
    injectLogContext: 'DD_LOGS_INJECTION',
    logForwarding: 'DD_FLUSH_TO_LOG',
    enhancedMetrics: 'DD_ENHANCED_METRICS',
    mergeDatadogXrayTraces: 'DD_MERGE_XRAY_TRACES',
    captureLambdaPayload: 'DD_CAPTURE_LAMBDA_PAYLOAD',
    createInferredSpan: 'DD_TRACE_MANAGED_SERVICES',
    encodeAuthorizerContext: 'DD_ENCODE_AUTHORIZER_CONTEXT',
    decodeAuthorizerContext: 'DD_DECODE_AUTHORIZER_CONTEXT',
    addSpanPointers: 'DD_TRACE_AWS_ADD_SPAN_POINTERS',
  })) {
    it(`retains true-only legacy parsing and undefined-only overrides for ${key}`, () => {
      for (const value of ['true', 'TrUe', 'false', '1', 'yes', '0', '', ' true ']) {
        process.env[name] = value
        assert.strictEqual(getConfig({}, defaults, rawEnvironment)[key], value.toLowerCase() === 'true')
        assert.strictEqual(getConfig({ [key]: false }, defaults, rawEnvironment)[key], false)
        assert.strictEqual(getConfig({ [key]: null }, defaults, rawEnvironment)[key], null)
      }
    })
  }

  it('preserves legacy log-level precedence and ignores the tracer-only API key alias', () => {
    process.env.DATADOG_API_KEY = 'core-alias'
    process.env.DD_TRACE_LOG_LEVEL = 'debug'
    process.env.DD_LOG_LEVEL = 'error'
    let config = getConfig({}, defaults, rawEnvironment)
    assert.strictEqual(config.apiKey, '')
    assert.strictEqual(getConfig({}, defaults).apiKey, 'core-alias')
    assert.strictEqual(config.debugLogging, false)
    process.env.DD_LOG_LEVEL = 'DeBuG'
    config = getConfig({}, defaults, rawEnvironment)
    assert.strictEqual(config.debugLogging, true)
    assert.strictEqual(getConfig({ debugLogging: false }, defaults, rawEnvironment).debugLogging, false)
  })

  it('preserves source numeric conversion and the coupled min-duration/skip-library guard', () => {
    process.env.DD_MIN_COLD_START_DURATION = '0'
    process.env.DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH = ''
    process.env.DD_COLD_START_TRACE_SKIP_LIB = 'environment'
    let config = getConfig({ coldStartTraceSkipLib: 'caller' }, defaults, rawEnvironment)
    assert.strictEqual(config.minColdStartTraceDuration, 0)
    assert.strictEqual(config.captureLambdaPayloadMaxDepth, 0)
    assert.strictEqual(config.coldStartTraceSkipLib, 'environment')
    config = getConfig({ minColdStartTraceDuration: 3, coldStartTraceSkipLib: 'caller' }, defaults, rawEnvironment)
    assert.strictEqual(config.coldStartTraceSkipLib, 'caller')
    assert.strictEqual(getConfig({ minColdStartTraceDuration: 3 }, defaults, rawEnvironment).coldStartTraceSkipLib, '')
    process.env.DD_MIN_COLD_START_DURATION = 'invalid'
    assert.ok(Number.isNaN(getConfig({}, defaults, rawEnvironment).minColdStartTraceDuration))
  })

  it('keeps the retired local-testing switch inert', () => {
    process.env.DD_LOCAL_TESTING = 'true'
    assert.strictEqual(getConfig({}, defaults, rawEnvironment).localTesting, false)
  })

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
      const binding = { defaultConfig: defaults, datadogLambdaVersion: '12.144.0',
        getEnvValue: (name, fallback) => process.env[name] === undefined ? fallback : process.env[name] }
      const handler = facade.wrap(() => 42, user, binding)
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
      const binding = { defaultConfig: ${JSON.stringify(sourceDefaults)}, datadogLambdaVersion: '12.144.0',
        getEnvValue: (name, fallback) => process.env[name] === undefined ? fallback : process.env[name] }
      const messages = []
      console.log = (...args) => messages.push(args)
      const handler = facade.wrap(() => { console.log('customer'); return { statusCode: 200 } }, {
        createInferredSpan: null, injectLogContext: null, captureLambdaPayload: null,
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
