'use strict'

const assert = require('node:assert/strict')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../setup/core')

const load = proxyquire.noPreserveCache().noCallThru()

describe('profiler while the MicroVM is frozen', () => {
  const flushInterval = 65 * 1000
  let clock
  let exporter
  let lifecycle
  let profiler
  let profilers

  /**
   * @param {string} type
   */
  function createSubProfiler (type) {
    /** @type {string[]} */
    let samples = []
    return {
      type,
      record: sample => samples.push(sample),
      start: sinon.stub(),
      stop: sinon.stub(),
      profile: sinon.spy(restart => {
        const profile = samples
        if (restart) samples = []
        return profile
      }),
      getInfo: sinon.stub().returns({}),
      encode: sinon.spy(profile => Promise.resolve(Buffer.from(profile.join(',')))),
    }
  }

  beforeEach(() => {
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    exporter = { export: sinon.stub().resolves() }
    profilers = [createSubProfiler('wall'), createSubProfiler('space')]
    lifecycle = load('../../src/microvm-lifecycle', {})

    const { Profiler } = load('../../src/profiling/profiler', {
      '../microvm-lifecycle': lifecycle,
      '../log': { debug: sinon.spy(), info: sinon.spy(), warn: sinon.spy(), error: sinon.spy() },
      './config': {
        buildProfilingRuntime: config => ({
          tags: { ...config.tags },
          exporters: [exporter],
          flushInterval,
          profilers,
          uploadCompression: { method: 'off' },
          systemInfoReport: { oomMonitoring: { enabled: false } },
        }),
        getProfilingTags: config => ({ ...config.tags }),
      },
      '@datadog/pprof': { SourceMapper: sinon.stub(), setLogger: sinon.stub() },
      'node:timers/promises': { setImmediate: sinon.stub().resolves() },
    })
    profiler = new Profiler()
  })

  afterEach(() => {
    profiler.stop()
    clock.restore()
  })

  /**
   * @param {object} [overrides]
   */
  function start (overrides) {
    return profiler.start({
      url: 'http://127.0.0.1:8126',
      DD_PROFILING_UPLOAD_PERIOD: flushInterval / 1000,
      ...overrides,
    })
  }

  it('stops collecting at the freeze and resumes at the thaw', async () => {
    await start()

    lifecycle.freeze()
    await clock.tickAsync(flushInterval * 3)

    sinon.assert.notCalled(profilers[0].profile)
    sinon.assert.notCalled(exporter.export)

    lifecycle.thaw()
    await clock.tickAsync(flushInterval)

    sinon.assert.calledOnce(exporter.export)
  })

  it('exports no sample or time window from before the snapshot after the thaw', async () => {
    await start()

    profilers[0].record('before-freeze')
    lifecycle.freeze()
    await clock.tickAsync(flushInterval * 3)
    const thawedAt = Date.now()
    lifecycle.thaw()
    profilers[0].record('after-thaw')
    await clock.tickAsync(flushInterval)

    sinon.assert.calledOnce(exporter.export)
    const { profiles, start: profileStart } = exporter.export.firstCall.args[0]
    assert.strictEqual(profiles.wall.toString(), 'after-thaw')
    assert.ok(profileStart.getTime() >= thawedAt, `profile starts at ${profileStart.toISOString()}, before the thaw`)
  })

  it('does not take a heap profile at the thaw', async () => {
    await start()

    lifecycle.freeze()
    lifecycle.thaw()

    sinon.assert.calledOnce(profilers[0].profile)
    sinon.assert.notCalled(profilers[1].profile)
  })

  it('submits no profile from a collection that spans the snapshot', async () => {
    await start()
    let finishEncoding
    profilers[0].encode = () => new Promise(resolve => {
      finishEncoding = () => resolve(Buffer.from('before-freeze'))
    })
    profilers[0].record('before-freeze')

    const collection = profiler._collect('periodic')
    await clock.tickAsync(0)
    lifecycle.freeze()
    lifecycle.thaw()
    finishEncoding()
    await collection

    sinon.assert.notCalled(exporter.export)
  })

  it('tags the first profile after the thaw with the refreshed runtime id', async () => {
    const config = {
      url: 'http://127.0.0.1:8126',
      DD_PROFILING_UPLOAD_PERIOD: flushInterval / 1000,
      tags: { 'runtime-id': 'before-snapshot' },
    }
    await profiler.start(config)

    lifecycle.freeze()
    config.tags['runtime-id'] = 'clone'
    lifecycle.thaw()
    await clock.tickAsync(flushInterval)

    sinon.assert.calledOnce(exporter.export)
    assert.strictEqual(exporter.export.firstCall.args[0].tags['runtime-id'], 'clone')
  })
})
