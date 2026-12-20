'use strict'

const assert = require('node:assert/strict')
const dgram = require('node:dgram')

/**
 * @param {object} api Real source shim adapter or native facade.
 * @param {object} tracer Selected core tracer.
 * @param {object} clock Source timestamp clock.
 * @param {object} options Init-failure scenario.
 */
async function runInitFailure (api, tracer, clock, options) {
  const spans = []
  const packets = []
  const order = []
  const channels = { prepare: 0, start: 0, end: 0 }
  const dc = require('dc-polyfill')
  for (const key of Object.keys(channels)) {
    dc.channel(`datadog:aws-lambda:invocation:${key}`).subscribe(() => { channels[key]++ })
  }
  if (tracer._tracer._exporter) {
    tracer._tracer._exporter.export = trace => {
      if (trace.some(span => span.name === 'aws.lambda')) order.push('span')
      spans.push(...JSON.parse(JSON.stringify(trace)))
    }
  }
  const write = process.stdout.write
  process.stdout.write = function (chunk, ...args) {
    try {
      if (JSON.parse(String(chunk)).m === 'aws.lambda.enhanced.errors') order.push('metric')
    } catch {}
    return Reflect.apply(write, this, [chunk, ...args])
  }
  const active = tracer.scope().active()
  let socket, received
  if (options.extension) {
    socket = dgram.createSocket('udp4')
    received = new Promise(resolve => socket.once('message', packet => { packets.push(packet.toString()); resolve() }))
    const { storage } = require('../../../../datadog-core')
    await storage('legacy').run({ noop: true },
      () => new Promise(resolve => socket.bind(8125, '127.0.0.1', resolve)))
  }
  const error = new ReferenceError('customer import failed')
  error.stack = 'ReferenceError: customer import failed\n    at customer.js:1:1'
  let rejected
  let renderedChannels
  try {
    if (options.queue) api.sendDistributionMetric('startup.customer', 1)
    const pending = api.reportInitFailure({
      error,
      functionName: 'nested/index.handler',
      startTime: Date.now() - 100,
      datadogLambdaVersion: options.shimVersion,
    })
    if (options.settlementOrder) {
      pending.then(() => order.push('settled'))
      Promise.resolve().then(() => order.push('microtask'))
    }
    await pending
    renderedChannels = { ...channels }
    order.push('rendered')
    if (socket) await received
    assert.strictEqual(tracer.scope().active(), active)
    if (options.queue) {
      clock.tick(1)
      const wrapped = api.wrap(() => 42, {
        logForwarding: true,
        injectLogContext: false,
        datadogLambdaVersion: options.shimVersion,
      })
      assert.strictEqual(await wrapped({}, { functionName: 'after-init', getRemainingTimeInMillis: () => 30000 }), 42)
      order.push('invoked')
    }
  } catch (caught) {
    rejected = { name: caught.name, message: caught.message }
  } finally {
    process.stdout.write = write
    socket?.close()
  }
  return { spans, packets, order, channels: renderedChannels || channels, rejected }
}

module.exports = { runInitFailure }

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
  if (options.initialize !== false) {
    tracer.init({
      startupLogs: false,
      runtimeMetrics: false,
      remoteConfig: { enabled: false },
      flushInterval: 0,
      experimental: { exporter: 'log' },
    })
  }
  runInitFailure(api, tracer, clock, options).then(report => {
    clock.restore()
    fs.promises.access = access
    process.stdout.write(JSON.stringify({ lambdaInitFailure: report }) + '\n')
  }, error => {
    clock.restore()
    fs.promises.access = access
    process.stderr.write(error.stack + '\n')
    process.exitCode = 1
  })
}
