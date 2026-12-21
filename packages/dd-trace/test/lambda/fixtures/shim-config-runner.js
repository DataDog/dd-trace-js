'use strict'

const assert = require('node:assert/strict')

/**
 * @param {{ wrap: Function, defaultConfig: object }} api Source shim or facade adapter.
 * @param {object} tracer Initialized selected tracer.
 */
async function runDefaultMutation (api, tracer) {
  const spans = []
  const defaultSnapshots = []
  tracer._tracer._exporter.export = trace => spans.push(...JSON.parse(JSON.stringify(trace)))
  process.env.DD_ENHANCED_METRICS = 'false'
  process.env.DD_CAPTURE_LAMBDA_PAYLOAD = 'false'
  process.env.DD_FLUSH_TO_LOG = 'true'
  process.env.DD_LOGS_INJECTION = 'false'
  const defaults = api.defaultConfig
  const wrapped = api.wrap(event => tracer.trace('customer', () => ({ value: event.value })))
  process.env.DD_ENHANCED_METRICS = 'true'
  process.env.DD_CAPTURE_LAMBDA_PAYLOAD = 'true'
  api.wrap(() => 42)
  for (let i = 0; i < 4; i++) {
    if (i === 1) {
      process.env.DD_ENHANCED_METRICS = 'false'
      process.env.DD_CAPTURE_LAMBDA_PAYLOAD = 'false'
    }
    if (i === 2) api.wrap(() => 42, { enhancedMetrics: false, captureLambdaPayload: false })
    if (i === 3) api.wrap(() => 42)
    assert.strictEqual(api.defaultConfig, defaults)
    defaultSnapshots.push([defaults.enhancedMetrics, defaults.captureLambdaPayload])
    const event = {
      value: 'payload',
      headers: {
        'x-datadog-trace-id': String(1200 + i),
        'x-datadog-parent-id': String(5600 + i),
        'x-datadog-sampling-priority': '2',
      },
    }
    assert.deepStrictEqual(await wrapped(event, {
      functionName: 'config-alias', awsRequestId: String(i), getRemainingTimeInMillis: () => 5000,
    }), { value: 'payload' })
    assert.strictEqual(tracer.scope().active(), null)
  }
  const owners = spans.filter(span => span.name === 'aws.lambda')
  assert.strictEqual(owners.length, 4)
  const payload = owners.map(span => span.meta['function.request.value'])
  assert.deepStrictEqual(payload, ['payload', 'payload', 'payload', undefined])
  for (let i = 0; i < 4; i++) {
    const owner = owners.find(span => span.meta.request_id === String(i))
    assert.strictEqual(BigInt('0x' + owner.trace_id).toString(), String(1200 + i))
    assert.strictEqual(BigInt('0x' + owner.parent_id).toString(), String(5600 + i))
    const child = spans.find(span => span.name === 'customer' && span.parent_id === owner.span_id)
    assert.ok(child)
    assert.strictEqual(child.trace_id, owner.trace_id)
  }
  return { spans, payload, defaultSnapshots }
}

module.exports = { runDefaultMutation }

if (require.main === module) {
  const facade = require('../../../src/lambda/facade')
  const tracer = require('../../../../..').init({
    startupLogs: false,
    runtimeMetrics: false,
    remoteConfig: { enabled: false },
    flushInterval: 0,
    experimental: { exporter: 'log' },
  })
  const defaults = { ...require('./shim-config.json') }
  const api = {
    defaultConfig: defaults,
    wrap (handler, overrides) {
    // Supply resolved values at this native consumer boundary; real shim parsing is compared separately.
      const config = overrides === undefined ? defaults : { ...defaults, ...overrides }
      if (overrides?.enhancedMetrics === undefined) config.enhancedMetrics = process.env.DD_ENHANCED_METRICS === 'true'
      if (overrides?.captureLambdaPayload === undefined) {
        config.captureLambdaPayload = process.env.DD_CAPTURE_LAMBDA_PAYLOAD === 'true'
      }
      config.logForwarding = true
      config.injectLogContext = false
      return facade.wrap(handler, config, {
        datadogLambdaVersion: '12.144.0',
        userConfig: overrides,
        getConfig: () => defaults,
      })
    },
  }
  runDefaultMutation(api, tracer)
    .then(report => process.stdout.write(JSON.stringify({ shimDefaultMutation: report }) + '\n'), error => {
      process.stderr.write(error.stack + '\n')
      process.exitCode = 1
    })
}
