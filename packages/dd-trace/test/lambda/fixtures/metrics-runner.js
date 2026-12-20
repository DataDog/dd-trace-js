'use strict'

const assert = require('node:assert/strict')
const dgram = require('node:dgram')
const { EventEmitter } = require('node:events')
const { promisify } = require('node:util')

/**
 * @param {object} api Real shim or native Lambda facade.
 * @param {object} tracer Initialized tracer, or uninitialized metrics-only proxy.
 * @param {object} clock Date/trace clock controlled by the calling process.
 * @param {object} options Invocation scenario.
 */
async function runMetrics (api, tracer, clock, options) {
  const order = []
  const rawSpans = new Map()
  const spans = []
  const batches = []
  const packets = []
  const outcomes = []
  const headers = []
  const thrownValues = {
    undefined,
    null: null,
    false: false,
    zero: 0,
    empty: '',
    string: 'customer failure',
    object: { reason: 'failure' },
    described: { name: 'CustomError', message: 'customer failure', stack: 'custom stack' },
  }
  const failure = options.throwValue ? thrownValues[options.throwValue] : new Error('customer failure')
  let call = 0
  let current = 0
  let socket
  let receiveMetrics
  let received

  if (options.tracing !== false) {
    tracer._tracer._exporter.export = trace => spans.push(...JSON.parse(JSON.stringify(trace)))
    const startSpan = tracer._tracer.startSpan
    tracer._tracer.startSpan = function (name, ...args) {
      const span = Reflect.apply(startSpan, this, [name, ...args])
      const context = span.context()
      const id = context.toSpanId()
      const parent = rawSpans.get(context._parentId?.toString(10))
      assert.ok(!parent?.finished, `${name} must not start under a finished ${parent?.name}`)
      const entry = { name, span, finished: false }
      rawSpans.set(id, entry)
      const finish = span.finish
      span.finish = function (...finishArgs) {
        if (!entry.finished) order.push(`${current}:${name}:finish`)
        entry.finished = true
        const result = Reflect.apply(finish, this, finishArgs)
        if (name === 'aws.httpapi' && options.lateCompletionMetric) {
          queueMicrotask(() => api.sendDistributionMetric('late.completion', current))
        }
        return result
      }
      return span
    }
  }
  const publicClient = tracer.dogstatsd
  const flush = publicClient.flush
  publicClient.flush = function (...args) {
    order.push(`${current}:public-flush`)
    const owners = [...rawSpans.values()].filter(entry => entry.name === 'aws.lambda')
    if (owners.length) assert.ok(owners.at(-1).finished, 'invocation finishes before metrics flush')
    const inferred = [...rawSpans.values()].filter(entry => entry.name === 'aws.httpapi')
    if (inferred.length) assert.ok(!inferred.at(-1).finished, 'inferred span waits for metrics flush')
    return Reflect.apply(flush, this, args)
  }

  if (options.extension) {
    socket = dgram.createSocket('udp4')
    const expected = (options.overflow ? 2 : 3) + 1 + 4 + (options.enhanced === false ? 0 : 2) +
      (options.streaming ? 2 : 0) + (options.batch ? 2 : 0) +
      (['throw', 'undefined'].includes(options.outcome) && options.enhanced !== false ? 2 : 0) +
      (options.inferred && (options.status >= 500 || ['throw', 'undefined'].includes(options.outcome)) ? 2 : 0)
    received = new Promise(resolve => { receiveMetrics = resolve })
    socket.on('message', packet => {
      packets.push(packet.toString())
      const privateCount = packets.filter(message => /^(queued\.|between:|during[:.]|aws\.lambda\.)/.test(message)).length
      const publicCount = packets.filter(message => message.includes('public.customer:')).length
      if (privateCount === expected && publicCount === (options.publicMetric ? 2 : 0)) receiveMetrics()
    })
    // The receiving socket belongs to the test harness; leave the actual sending clients instrumented.
    const { storage } = require('../../../../datadog-core')
    await storage('legacy').run({ noop: true },
      () => new Promise(resolve => socket.bind(8125, '127.0.0.1', resolve)))
  }
  if (options.apiClient) {
    options.apiClient.prototype.sendMetrics = async points => {
      order.push(`${current}:private-send`)
      clock.tick(5)
      batches.push(points)
      if (options.privateFailure) throw new Error('private API unavailable')
    }
  }

  const queueCount = options.overflow ? 1025 : 2
  for (let i = 0; i < queueCount; i++) api.sendDistributionMetric(`queued.${i}`, i, 'caller:queue')
  api.sendDistributionMetricWithDate('queued.dated', 3, new Date(Date.now() - 1000), 'caller:dated')
  const lookup = promisify(require('node:dns').lookup)
  const handlerBody = async stream => tracer.trace('customer', async () => {
    order.push(`${current}:handler`)
    headers.push(api.getTraceHeaders())
    await lookup('localhost', { family: 4 })
    clock.tick(4)
    if (options.streaming) {
      stream.emit('drain')
      clock.tick(2)
      stream.emit('drain')
    }
    api.sendDistributionMetric('during', ++call, 'caller:during')
    api.sendDistributionMetricWithDate('during.dated', call, new Date(), 'caller:dated')
    if (options.publicMetric) tracer.dogstatsd.distribution('public.customer', call)
    if (options.outcome === 'throw') throw failure
    // eslint-disable-next-line no-throw-literal -- Falsy throws are part of the source completion contract.
    if (options.outcome === 'undefined') throw undefined
    if (options.batch) {
      return {
        batchItemFailures: Array.from({ length: options.batchCount ?? 2 },
          (_, i) => ({ itemIdentifier: String(i) })),
      }
    }
    return { statusCode: options.status ?? 200 }
  })
  const handler = options.streaming
    ? (event, stream, context) => handlerBody(stream)
    : options.outcome === 'callback'
      ? (event, context, callback) => { handlerBody().then(value => callback(null, value), callback) }
      : () => handlerBody()
  if (options.streaming) handler[Symbol.for('aws.lambda.runtime.handler.streaming')] = 'response'
  const wrapped = api.wrap(handler, {
    logForwarding: !options.extension && !options.directAPI,
    enhancedMetrics: options.enhanced !== false,
    datadogLambdaVersion: options.shimVersion,
    apiKey: 'test-key',
    injectLogContext: false,
    createInferredSpan: !!options.inferred,
    ...(options.asyncExtraction
      ? {
          traceExtractor: async event => {
            order.push(`${current}:extract-start`)
            await Promise.resolve()
            if (current === 0 && options.extractionDelay) clock.tick(options.extractionDelay)
            if (options.metricFromExtractor) api.sendDistributionMetric('extractor', current)
            order.push(`${current}:extract-end`)
            return {
              traceId: event.headers['x-datadog-trace-id'],
              parentId: event.headers['x-datadog-parent-id'],
              sampleMode: 2,
              source: 'event',
            }
          },
        }
      : {}),
  })
  assert.strictEqual(api.wrap(wrapped), wrapped)

  if (options.startDelay) clock.tick(options.startDelay)
  try {
    for (let i = 0; i < 2; i++) {
      current = i
      const event = structuredClone(require('../../../../datadog-plugin-aws-lambda/test/fixtures/api-gateway-v2.json'))
      event.headers = {
        host: 'example.test',
        'x-datadog-trace-id': String(1200 + i),
        'x-datadog-parent-id': String(5600 + i),
        'x-datadog-sampling-priority': '2',
      }
      event.requestContext.timeEpoch = Date.now() - 1
      const context = {
        functionName: 'MixedCase',
        memoryLimitInMB: '128',
        functionVersion: '7',
        invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:MixedCase:prod',
        awsRequestId: String(i),
        getRemainingTimeInMillis: () => 30000,
      }
      let didThrow = false
      try {
        const pending = options.streaming
          ? wrapped(event, new EventEmitter(), context)
          : wrapped(event, context)
        if (options.metricAfterCall) api.sendDistributionMetric('after.call', current)
        outcomes.push(await pending)
      } catch (error) {
        didThrow = true
        assert.strictEqual(error, options.outcome === 'undefined' ? undefined : failure)
        outcomes.push({ failed: true })
      }
      assert.strictEqual(didThrow, ['throw', 'undefined'].includes(options.outcome))
      assert.strictEqual(tracer.scope().active(), null)
      api.sendDistributionMetric('between', i)
      clock.tick(1)
    }
    // Await actual receipts; the parent process bounds a missing-packet failure.
    if (socket) await received
  } finally {
    socket?.close()
  }
  return { order, outcomes, headers, spans, batches, packets }
}

/**
 * @param {object} api Real Lambda wrapper API.
 * @param {{ prototype: { decrypt: Function } }} KMSService Source-shaped KMS service.
 */
async function runConfigCache (api, KMSService) {
  const ciphertexts = []
  const outcomes = []
  const decrypt = KMSService.prototype.decrypt
  KMSService.prototype.decrypt = async ciphertext => { ciphertexts.push(ciphertext); return 'test-key' }
  process.env.DD_API_KEY = ''
  process.env.DD_API_KEY_SECRET_ARN = ''
  process.env.DD_ENHANCED_METRICS = 'false'
  process.env.DD_FLUSH_TO_LOG = 'false'
  try {
    for (let i = 0; i < 3; i++) {
      process.env.DD_KMS_API_KEY = i === 0 ? 'first-key' : 'second-key'
      const wrapped = api.wrap(() => 42, i === 2 ? {} : undefined)
      outcomes.push(await wrapped({}, { functionName: 'config-cache', getRemainingTimeInMillis: () => 30000 }))
    }
  } finally {
    KMSService.prototype.decrypt = decrypt
  }
  return { ciphertexts, outcomes, order: [], headers: [], spans: [], batches: [], packets: [] }
}

module.exports = { runMetrics, runConfigCache }

if (require.main === module) {
  const options = JSON.parse(process.argv[2])
  const clock = require('sinon').useFakeTimers({ now: 1_700_000_000_000, toFake: ['Date', 'hrtime', 'performance'] })
  const fs = require('node:fs')
  const access = fs.promises.access
  fs.promises.access = (filename, ...args) => filename === '/opt/extensions/datadog-agent'
    ? options.extension ? Promise.resolve() : Promise.reject(new Error('extension absent'))
    : Reflect.apply(access, fs.promises, [filename, ...args])
  const api = require('../../../src/lambda/facade')
  const tracer = require('../../../../..')
  if (options.tracing !== false) {
    tracer.init({
      startupLogs: false,
      runtimeMetrics: false,
      remoteConfig: { enabled: false },
      flushInterval: 0,
      experimental: { exporter: 'log' },
    })
  }
  options.apiClient = require('../../../../datadog-plugin-aws-lambda/src/metrics/api').APIClient
  const result = options.configCache
    ? runConfigCache(api, require('../../../../datadog-plugin-aws-lambda/src/metrics/kms-service').KMSService)
    : runMetrics(api, tracer, clock, options)
  result.then(report => {
    clock.restore()
    fs.promises.access = access
    process.stdout.write(JSON.stringify({ lambdaMetrics: report }) + '\n')
  }, error => {
    clock.restore()
    fs.promises.access = access
    process.stderr.write(error.stack + '\n')
    process.exitCode = 1
  })
}
