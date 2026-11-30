'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const dc = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('./setup/core')

const READY = '/aws/lambda-microvms/runtime/v1/ready'
const RUN = '/aws/lambda-microvms/runtime/v1/run'

describe('microvm-lifecycle', () => {
  let lifecycle
  let onFreeze
  let onThaw

  beforeEach(() => {
    const load = proxyquire.noPreserveCache()
    lifecycle = load('../src/microvm-lifecycle', {})
    onFreeze = sinon.stub()
    onThaw = sinon.stub()
    dc.channel('datadog:microvm:freeze').subscribe(onFreeze)
    dc.channel('datadog:microvm:thaw').subscribe(onThaw)
  })

  afterEach(() => {
    dc.channel('datadog:microvm:freeze').unsubscribe(onFreeze)
    dc.channel('datadog:microvm:thaw').unsubscribe(onThaw)
  })

  it('starts sending', () => {
    assert.strictEqual(lifecycle.isFrozen(), false)
  })

  it('freezes once and thaws once', () => {
    lifecycle.freeze()
    lifecycle.freeze()

    assert.strictEqual(lifecycle.isFrozen(), true)
    sinon.assert.calledOnce(onFreeze)

    lifecycle.thaw()
    lifecycle.thaw()

    assert.strictEqual(lifecycle.isFrozen(), false)
    sinon.assert.calledOnce(onThaw)
  })

  it('reports frozen to freeze subscribers', () => {
    onFreeze.callsFake(() => assert.strictEqual(lifecycle.isFrozen(), true))
    onThaw.callsFake(() => assert.strictEqual(lifecycle.isFrozen(), false))

    lifecycle.freeze()
    lifecycle.thaw()

    sinon.assert.calledOnce(onFreeze)
    sinon.assert.calledOnce(onThaw)
  })

  it('ignores a thaw without a freeze', () => {
    lifecycle.thaw()

    assert.strictEqual(lifecycle.isFrozen(), false)
    sinon.assert.notCalled(onThaw)
  })

  it('does not freeze again after a thaw', () => {
    lifecycle.freeze()
    lifecycle.thaw()
    lifecycle.freeze()

    assert.strictEqual(lifecycle.isFrozen(), false)
    sinon.assert.calledOnce(onFreeze)
  })

  it('runs every cancel and freezes even when one throws', () => {
    const log = { error: sinon.spy() }
    const load = proxyquire.noPreserveCache()
    const microVmLifecycle = load('../src/microvm-lifecycle', {
      './log': log,
      './serverless': { IS_AWS_LAMBDA_MICROVM: true },
    })
    const error = new Error('cancel failed')
    const after = sinon.spy()
    microVmLifecycle.registerCancel(() => { throw error })
    microVmLifecycle.registerCancel(after)

    microVmLifecycle.freeze()

    assert.strictEqual(microVmLifecycle.isFrozen(), true)
    sinon.assert.calledOnce(after)
    sinon.assert.calledOnce(onFreeze)
    sinon.assert.calledOnceWithExactly(log.error, 'Error cancelling a send at the MicroVM freeze', error)
  })

  it('does not load the log module or the async storage on require', () => {
    const script = `
      const assert = require('node:assert/strict')
      const logPath = ${JSON.stringify(require.resolve('../src/log'))}
      const storagePath = ${JSON.stringify(require.resolve('../../datadog-core/src/storage'))}
      const lifecycle = require(${JSON.stringify(require.resolve('../src/microvm-lifecycle'))})
      assert.strictEqual(Object.hasOwn(require.cache, logPath), false, 'require loaded the log module')
      assert.strictEqual(Object.hasOwn(require.cache, storagePath), false, 'require loaded async storage')
      lifecycle.freeze()
      lifecycle.thaw()
      assert.strictEqual(Object.hasOwn(require.cache, logPath), false, 'freeze loaded the log module')
    `
    const result = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8' })

    assert.strictEqual(result.status, 0, result.stderr)
  })

  it('creates the frozen error with the log module loaded on demand', () => {
    const error = lifecycle.createFrozenError()

    assert.ok(error instanceof require('../src/log').NoTransmitError)
    assert.strictEqual(error.code, 'ERR_DD_MICROVM_FROZEN')
    assert.strictEqual(lifecycle.isFrozenError(error), true)
    assert.strictEqual(lifecycle.isFrozenError(new Error('other')), false)
  })
})

describe('MicroVM /ready and /run hooks', function () {
  this.timeout(30_000)

  const repoRoot = path.resolve(__dirname, '../../..')
  const lifecyclePath = require.resolve('../src/microvm-lifecycle')

  /**
   * Initializes the real tracer in a child process, replays the given lifecycle requests on the
   * HTTP server start channel, and returns the lifecycle events and frozen state after each one.
   * @param {Array<[string, string]>} requests - [method, url] pairs
   * @param {boolean} [microVm]
   * @returns {Array<{ request: string, events: string[], frozen: boolean }>}
   */
  function replay (requests, microVm = true) {
    const script = `
      const dc = require('dc-polyfill')
      const tracer = require(${JSON.stringify(repoRoot)})
      const { isFrozen } = require(${JSON.stringify(lifecyclePath)})
      let events = []
      for (const name of [
        'datadog:microvm:freeze', 'datadog:identity:update', 'datadog:identity:refresh', 'datadog:microvm:thaw',
      ]) {
        dc.channel(name).subscribe(() => events.push(name.split(':').pop()))
      }
      tracer.init({ telemetry: { enabled: false }, remoteConfig: { enabled: false } })
      const start = dc.channel('http.server.request.start')
      const results = []
      for (const [method, url] of ${JSON.stringify(requests)}) {
        start.publish({ request: { method, url } })
        results.push({ request: method + ' ' + url, events, frozen: isFrozen() })
        events = []
      }
      process.stdout.write(JSON.stringify(results), () => process.exit(0))
    `
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DD_|_DD_|OTEL_)/.test(name)))
    delete env.AWS_LAMBDA_MICROVM_IMAGE_ARN
    if (microVm) env.AWS_LAMBDA_MICROVM_IMAGE_ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:test'
    env.DD_TRACE_AGENT_URL = 'http://127.0.0.1:1'
    const result = spawnSync(process.execPath, ['--eval', script], { encoding: 'utf8', timeout: 20_000, env })

    assert.strictEqual(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }

  it('freezes on /ready, stays frozen until /run, then refreshes before thawing', () => {
    assert.deepStrictEqual(replay([['POST', READY], ['POST', READY], ['GET', RUN], ['POST', RUN]]), [
      { request: `POST ${READY}`, events: ['freeze'], frozen: true },
      { request: `POST ${READY}`, events: [], frozen: true },
      { request: `GET ${RUN}`, events: [], frozen: true },
      { request: `POST ${RUN}`, events: ['update', 'refresh', 'thaw'], frozen: false },
    ])
  })

  it('aborts in-flight sends before the refresh on a /run without /ready', () => {
    assert.deepStrictEqual(replay([['POST', RUN]]), [
      { request: `POST ${RUN}`, events: ['freeze', 'update', 'refresh', 'thaw'], frozen: false },
    ])
  })

  it('ignores /ready and /run after the first /run', () => {
    assert.deepStrictEqual(replay([['POST', RUN], ['POST', READY], ['POST', RUN]]).slice(1), [
      { request: `POST ${READY}`, events: [], frozen: false },
      { request: `POST ${RUN}`, events: [], frozen: false },
    ])
  })

  it('never freezes outside a MicroVM', () => {
    assert.deepStrictEqual(replay([['POST', READY], ['POST', RUN]], false), [
      { request: `POST ${READY}`, events: [], frozen: false },
      { request: `POST ${RUN}`, events: [], frozen: false },
    ])
  })
})
