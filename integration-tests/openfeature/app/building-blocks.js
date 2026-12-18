'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const path = require('node:path')
const zlib = require('node:zlib')

// The same scenario can exercise a checkout or an independently installed packed tracer.
const packagePath = process.env.DD_TRACE_PACKAGE_PATH || path.resolve(__dirname, '../../..')
const load = createRequire(path.join(packagePath, 'package.json'))
const { OpenFeature, ProviderStatus } = load('@openfeature/server-sdk')
const {
  configurationFromString,
  DatadogCoreProvider,
  createDatadogExposureLoggingHook,
  createDatadogEvaluationLoggingHook,
  composeDatadogTrackingHooks,
} = load('./openfeature/rules-based')
const fixture = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../../../packages/dd-trace/test/openfeature/fixtures/rules-wire.json'), 'utf8'))

process.env.DD_AGENTLESS_ENABLED = 'false'
process.env.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE = 'remote_config'
process.env.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED = 'true'
process.env.DD_FLAGGING_EVALUATION_COUNTS_ENABLED = 'true'
process.env.DD_INSTRUMENTATION_TELEMETRY_ENABLED = 'false'

const remoteConfigEnabled = process.env.DD_REMOTE_CONFIG_ENABLED === 'true'
const requests = []
const received = new EventEmitter()
const server = http.createServer((request, response) => {
  if (request.url === '/info') {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ endpoints: ['/evp_proxy/v2/', '/v0.7/config'] }))
    return
  }
  const chunks = []
  request.on('data', chunk => chunks.push(chunk))
  request.on('end', () => {
    let bytes = Buffer.concat(chunks)
    if (request.headers['content-encoding'] === 'gzip') bytes = zlib.gunzipSync(bytes)
    requests.push({ path: request.url, body: bytes.toString() })
    response.writeHead(202).end()
    if (request.url === '/v0.7/config') received.emit('configuration')
    if (request.url.endsWith('/exposures')) received.emit('exposure')
    if (request.url.endsWith('/flagevaluation')) received.emit('evaluation')
  })
})

async function main () {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const tracer = load('./index')
  tracer.init({
    service: 'offline-building-blocks',
    url: `http://127.0.0.1:${server.address().port}`,
    apmTracingEnabled: false,
    remoteConfig: { enabled: remoteConfigEnabled },
    startupLogs: false,
    telemetry: { enabled: false },
    experimental: { flaggingProvider: { enabled: false } },
  })
  const configuration = configurationFromString(JSON.stringify(fixture))
  configuration.rules.response.observeFullEvaluationData = true
  const pure = new DatadogCoreProvider({ configuration })
  OpenFeature.setProvider('pure', pure)
  const client = OpenFeature.getClient('pure')
  assert.strictEqual(client.providerStatus, ProviderStatus.READY)
  const context = { targetingKey: 'subject', country: 'US', dd_assignment_token: 'credential-canary' }
  const first = await client.getBooleanDetails('test-flag', false, context)
  assert.strictEqual(first.errorCode, undefined)
  assert.strictEqual(requests.length, 0)

  const tracking = composeDatadogTrackingHooks(
    createDatadogExposureLoggingHook(), createDatadogEvaluationLoggingHook()
  )
  try {
    tracking.initialize()
    const provider = new DatadogCoreProvider({ configuration, ...tracking.providerOptions })
    provider.hooks.push(...tracking.hooks)
    OpenFeature.setProvider('tracked', provider)
    const tracked = OpenFeature.getClient('tracked')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      const exposure = once(received, 'exposure', { signal: controller.signal })
      const evaluation = once(received, 'evaluation', { signal: controller.signal })
      const configurationRequest = remoteConfigEnabled
        ? once(received, 'configuration', { signal: controller.signal })
        : undefined
      // Attach the drain to discovery evidence before starting evaluations; observe both promises together.
      const delivery = Promise.all([exposure.then(() => tracking.shutdown()), evaluation, configurationRequest])
      for (let index = 0; index < 10; index++) {
        const result = await tracked.getBooleanDetails('test-flag', false, context)
        assert.strictEqual(result.value, first.value)
        assert.strictEqual(result.errorCode, undefined)
      }
      await delivery
    } finally {
      clearTimeout(timeout)
    }
    assert.ok(!JSON.stringify(requests).includes('credential-canary'))
    const configurationRequests = requests.filter(request => request.path.startsWith('/v0.7/config') ||
      request.path.includes('/config/') || request.path.includes('remoteconfig'))
    assert.deepStrictEqual(configurationRequests, [])
    const exposures = requests.filter(request => request.path.endsWith('/exposures'))
      .flatMap(request => JSON.parse(request.body).exposures)
    const evaluations = requests.filter(request => request.path.endsWith('/flagevaluation'))
      .flatMap(request => JSON.parse(request.body).flagEvaluations)
    assert.strictEqual(exposures.length, 1)
    assert.ok(Number.isSafeInteger(exposures[0].timestamp))
    assert.strictEqual(exposures[0].flag.key, 'test-flag')
    assert.strictEqual(exposures[0].subject.id, 'subject')
    const evaluationCount = evaluations.reduce((total, event) => total + event.evaluation_count, 0)
    assert.strictEqual(evaluationCount, 10)
    for (const event of evaluations) {
      assert.deepStrictEqual(event.context.evaluation, { country: 'US' })
      assert.strictEqual(event.targeting_key, 'subject')
    }
    process.stdout.write(JSON.stringify({
      status: client.providerStatus,
      exposures: exposures.length,
      evaluationCount,
      configurationRequests: configurationRequests.length,
    }))
  } finally {
    tracking.shutdown()
    await OpenFeature.clearProviders()
    // Node.js 18 leaves idle keep-alive sockets open after server.close().
    server.close()
    server.closeAllConnections()
  }
}

main().catch(error => {
  process.stderr.write(error.stack + '\n')
  server.close()
  server.closeAllConnections()
  process.exitCode = 1
})
