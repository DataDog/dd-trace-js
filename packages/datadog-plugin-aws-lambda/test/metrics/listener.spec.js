'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noCallThru()
const sinon = require('sinon')

const log = require('../../../dd-trace/src/log')

const config = {
  apiKey: 'key',
  apiKeyKMS: '',
  apiKeySecretARN: '',
  siteURL: 'example.com',
  logForwarding: false,
  enhancedMetrics: true,
  shouldRetryMetrics: false,
  datadogLambdaVersion: '12.145.0',
}
const context = { functionName: 'test', memoryLimitInMB: '128' }

function setup ({ extension = false, fips = false, options = {}, tracer } = {}) {
  const order = []
  const processor = {
    startProcessing: sinon.spy(),
    addMetric: sinon.spy(),
    flush: sinon.stub().callsFake(async () => {
      order.push('private')
    }),
  }
  const statsd = { distribution: sinon.spy(), flush: sinon.stub().callsFake(async () => { order.push('udp') }) }
  const detect = sinon.stub().resolves(extension)
  const apiKey = sinon.stub().resolves('key')
  const stdout = sinon.spy()
  const clients = []
  const Processor = sinon.stub().returns(processor)
  const { MetricsListener } = proxyquire('../../src/metrics/listener', {
    './extension': { isExtensionRunning: detect },
    './api-key': { getAPIKey: apiKey },
    './dogstatsd': { LambdaDogStatsD: sinon.stub().returns(statsd) },
    './metric-log': { writeMetricToStdout: stdout },
    './api': { APIClient: class { constructor (...args) { clients.push(args) } } },
    './processor': { Processor },
    '../fips': { FIPS_MODE_ENABLED: fips },
  })
  const kmsClient = { decrypt: sinon.stub().resolves('kms') }
  const listener = new MetricsListener(kmsClient, { ...config, ...options }, tracer)
  return { listener, order, processor, statsd, detect, apiKey, stdout, clients, Processor, kmsClient }
}

describe('Lambda metrics listener source contracts', () => {
  beforeEach(() => {
    sinon.useFakeTimers({ now: 1_487_076_708_000, toFake: ['Date'] })
    sinon.stub(log, 'error')
    sinon.stub(log, 'warn')
  })
  afterEach(() => sinon.restore())

  for (const throws of [false, true]) {
    it(`flushes public metrics before UDP, preserving private completion when public throws=${throws}`, async () => {
      const order = []
      const tracer = { dogstatsd: { flush () { order.push('public'); if (throws) throw Error('public') } } }
      const s = setup({ extension: true, tracer })
      s.statsd.flush.callsFake(async () => { order.push('udp') })
      await s.listener.onStartInvocation({}, context)
      await s.listener.onCompleteInvocation()
      assert.deepStrictEqual(order, ['public', 'udp'])
      sinon.assert.notCalled(s.apiKey)
    })
  }

  it('uses the public client through its normal lazy getter, as the source does', async () => {
    const flush = sinon.spy()
    const get = sinon.spy(() => ({ flush }))
    const tracer = Object.defineProperty({}, 'dogstatsd', { get })
    const s = setup({ options: { logForwarding: true }, tracer })
    await s.listener.onStartInvocation({})
    await s.listener.onCompleteInvocation()
    sinon.assert.calledOnce(get)
    sinon.assert.calledOnce(flush)
  })

  it('flushes public metrics without the extension or any private API processor', async () => {
    const flush = sinon.spy()
    const s = setup({ options: { logForwarding: true }, tracer: { dogstatsd: { flush } } })
    await s.listener.onStartInvocation({})
    await s.listener.onCompleteInvocation()
    sinon.assert.calledOnce(flush)
    sinon.assert.notCalled(s.statsd.flush)
    sinon.assert.notCalled(s.apiKey)
  })

  it('contains a private UDP flush failure and supports a later warm invocation', async () => {
    const s = setup({ extension: true })
    s.statsd.flush.onFirstCall().rejects(Error('udp'))
    await s.listener.onStartInvocation({})
    await s.listener.onCompleteInvocation()
    await s.listener.onStartInvocation({})
    await s.listener.onCompleteInvocation()
    sinon.assert.calledOnce(s.detect)
    sinon.assert.calledTwice(s.statsd.flush)
    sinon.assert.calledOnce(log.error)
  })

  it('starts key resolution on invocation, caches it and creates one processor per warm call', async () => {
    const s = setup()
    sinon.assert.notCalled(s.apiKey)
    for (let i = 0; i < 2; i++) {
      await s.listener.onStartInvocation({}, context)
      s.listener.sendDistributionMetric('test', i, false, 'tag:a')
      await s.listener.onCompleteInvocation()
    }
    sinon.assert.calledOnce(s.apiKey)
    assert.strictEqual(s.apiKey.firstCall.args[1], s.kmsClient, 'retain wrapper-time KMS context')
    sinon.assert.calledOnce(s.detect)
    sinon.assert.calledTwice(s.Processor)
    sinon.assert.calledTwice(s.processor.startProcessing)
    sinon.assert.calledTwice(s.processor.flush)
    assert.deepStrictEqual(s.clients, [['key', 'https://api.example.com'], ['key', 'https://api.example.com']])
    assert.deepStrictEqual(s.processor.addMetric.args.map(([d]) => d.points[0].value), [0, 1])
  })

  it('waits for a pending key and distribution callbacks before collecting the final batch', async () => {
    const s = setup()
    let resolveKey
    s.apiKey.returns(new Promise(resolve => { resolveKey = resolve }))
    await s.listener.onStartInvocation({})
    s.listener.sendDistributionMetric('test', 1, false)
    let complete = false
    const pending = s.listener.onCompleteInvocation().then(() => { complete = true })
    await Promise.resolve()
    assert.strictEqual(complete, false)
    resolveKey('late')
    await pending
    sinon.assert.calledOnce(s.processor.addMetric)
    sinon.assert.calledOnce(s.processor.flush)
    assert.strictEqual(complete, true)
  })

  it('contains final API flush failure and clears the invocation processor', async () => {
    const s = setup()
    s.processor.flush.rejects(Error('API'))
    await s.listener.onStartInvocation({})
    await s.listener.onCompleteInvocation()
    s.listener.sendDistributionMetric('late', 1, false)
    sinon.assert.calledWithExactly(log.error, "can't send metrics, datadog lambda handler not set up.")
  })

  for (const logForwarding of [false, true]) {
    it(`uses extension UDP ahead of stdout/API with logForwarding=${logForwarding}`, async () => {
      const s = setup({ extension: true, options: { logForwarding } })
      await s.listener.onStartInvocation({}, context)
      s.listener.sendDistributionMetric('test', 1, true, 'tag:a')
      sinon.assert.calledOnceWithExactly(s.statsd.distribution, 'test', 1, 1_487_076_708, ['tag:a'])
      sinon.assert.notCalled(s.stdout)
      sinon.assert.notCalled(s.apiKey)
    })
  }

  for (const age of [14_399_999, 14_400_000, 14_400_001]) {
    it(`preserves the extension timestamp boundary at age ${age}ms`, async () => {
      const s = setup({ extension: true })
      await s.listener.onStartInvocation({})
      s.listener.sendDistributionMetricWithDate('test', 1, new Date(Date.now() - age), false, 'tag:a')
      assert.strictEqual(s.statsd.distribution.callCount, age > 14_400_000 ? 0 : 1)
      assert.strictEqual(log.warn.callCount, age > 14_400_000 ? 1 : 0)
    })
  }

  for (const [logForwarding, forceAsync] of [[true, false], [false, true]]) {
    it(`writes exact dated metrics with forwarding=${logForwarding}, forced=${forceAsync}`, async () => {
      const s = setup({ options: { logForwarding } })
      await s.listener.onStartInvocation({})
      const date = new Date(1_300_000_000_000)
      s.listener.sendDistributionMetricWithDate('test', 13, date, forceAsync, 'tag:a')
      sinon.assert.calledOnceWithExactly(s.stdout, 'test', 13, date, ['tag:a'])
      sinon.assert.notCalled(s.statsd.distribution)
      await s.listener.onCompleteInvocation()
    })
  }

  it('keeps forced stdout metrics available in FIPS mode and suppresses direct API metrics', async () => {
    const s = setup({ fips: true })
    await s.listener.onStartInvocation({})
    s.listener.sendDistributionMetric('direct', 1, false)
    s.listener.sendDistributionMetric('enhanced', 1, true)
    sinon.assert.notCalled(s.processor.addMetric)
    sinon.assert.calledOnce(s.stdout)
    await s.listener.onCompleteInvocation()
  })

  it('reports metrics submitted without a started listener instead of creating a second processor', () => {
    const s = setup()
    s.listener.sendDistributionMetric('test', 1, false)
    sinon.assert.calledWithExactly(log.error, 'api key not configured, see https://dtdg.co/sls-node-metrics')
    sinon.assert.notCalled(s.Processor)
  })
})
