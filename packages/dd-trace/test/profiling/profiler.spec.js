'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { inspect } = require('node:util')

const dc = require('dc-polyfill')
const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noCallThru()
const sinon = require('sinon')

require('../setup/core')
const realShared = require('../../src/profiling/profilers/shared')

const spanFinishedChannel = dc.channel('dd-trace:span:finish')

describe('profiler', function () {
  let Profiler
  let profiler
  let wallProfiler
  let wallProfile
  let wallProfilePromise
  let spaceProfiler
  let spaceProfile
  let spaceProfilePromise
  let clock
  let exporter
  let exporterPromise
  let exporters
  let profilers
  let consoleLogger
  let logger
  let SourceMapperStub
  let mapperInstance
  let interval
  let flushInterval
  let buildProfilingRuntimeError
  let otlp
  let yieldToEventLoop
  // Encoding of the wall and space profiles' pprof
  let encodeWall
  let encodeSpace

  /**
   * A captured profile, whose visit tells a FakePprofProfileBuilder which profile it built.
   *
   * @param {string} type
   * @param {boolean} [hasMissingMapFiles]
   */
  function makeCaptured (type, hasMissingMapFiles = false) {
    return {
      visit: sinon.spy(visitor => {
        visitor.profileType = type
        return { hasMissingMapFiles }
      }),
    }
  }

  class FakePprofProfileBuilder {
    #visitor = {}

    constructor (options) {
      this.options = options
    }

    visitor () {
      return this.#visitor
    }

    build () {
      return { profileType: this.#visitor.profileType }
    }
  }

  // Fake builds are encoded by their stubs, real ones (e.g. OTLP requests) for real
  const encodeProfileAsync = profile => {
    switch (profile.profileType) {
      case 'wall': return encodeWall(profile)
      case 'space': return encodeSpace(profile)
      default: return realShared.encodeProfileAsync(profile)
    }
  }

  // Stubs the profiling config assembly so the lifecycle tests run against the test's
  // profiler/exporter doubles instead of real native profilers, while still exercising
  // the compression and tag derivation.
  const configStub = {
    buildProfilingRuntime: (config) => {
      if (buildProfilingRuntimeError) {
        const error = buildProfilingRuntimeError
        buildProfilingRuntimeError = undefined
        throw error
      }
      const compression = process.env.DD_PROFILING_DEBUG_UPLOAD_COMPRESSION ?? 'off'
      const [method, level0] = compression.split('-')
      const level = level0 ? Number.parseInt(level0, 10) : undefined
      return {
        tags: { ...config.tags },
        exporters,
        flushInterval: config.DD_PROFILING_UPLOAD_PERIOD * 1000,
        profilers,
        uploadCompression: { method, level: Number.isNaN(level) ? undefined : level },
        systemInfoReport: { oomMonitoring: { enabled: false } },
        otlp,
      }
    },
    getProfilingTags: (config) => ({ ...config.tags }),
  }

  async function waitForExport () {
    await Promise.all([
      wallProfilePromise,
      spaceProfilePromise,
      exporterPromise,
    ])
    // Drain the fake scheduler and microtasks through encoding, yielding, and submission.
    await clock.tickAsync(0)
  }

  function waitForStopped () {
    return new Promise(resolve => profiler.once('stopped', resolve))
  }

  function setUpProfiler () {
    buildProfilingRuntimeError = undefined
    otlp = false
    yieldToEventLoop = sinon.stub().resolves()
    flushInterval = 65 * 1000
    interval = flushInterval
    clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    exporterPromise = Promise.resolve()
    exporter = {
      export: sinon.stub().returns(exporterPromise),
    }
    consoleLogger = {
      debug: sinon.spy(),
      info: sinon.spy(),
      warn: sinon.spy(),
      error: sinon.spy(),
    }

    wallProfile = {}
    wallProfilePromise = Promise.resolve(wallProfile)
    encodeWall = sinon.stub().returns(wallProfilePromise)
    wallProfiler = {
      type: 'wall',
      start: sinon.stub(),
      stop: sinon.stub(),
      capture: sinon.stub().returns(makeCaptured('wall')),
      pprofBuilderOptions: { columnNumbers: 'emit' },
      getInfo: sinon.stub().returns({}),
    }

    spaceProfile = {}
    spaceProfilePromise = Promise.resolve(spaceProfile)
    encodeSpace = sinon.stub().returns(spaceProfilePromise)
    spaceProfiler = {
      type: 'space',
      start: sinon.stub(),
      stop: sinon.stub(),
      capture: sinon.stub().returns(makeCaptured('space')),
      pprofBuilderOptions: { columnNumbers: 'pack' },
      getInfo: sinon.stub().returns({}),
    }

    logger = consoleLogger
    exporters = [exporter]
    profilers = [wallProfiler, spaceProfiler]

    mapperInstance = {
      infoMap: new Map(),
      loadDirectory: sinon.stub().resolves(),
    }
    SourceMapperStub = sinon.stub().returns(mapperInstance)
  }

  function makeStartOptions (overrides) {
    return {
      profilers,
      exporters,
      url: 'http://127.0.0.1:8126',
      DD_PROFILING_UPLOAD_PERIOD: flushInterval / 1000,
      ...overrides,
    }
  }

  describe('not serverless', function () {
    /**
     * @param {Record<string, object>} [stubs]
     */
    function initProfiler (stubs = {}) {
      Profiler = proxyquire('../../src/profiling/profiler', {
        '../log': consoleLogger,
        './config': configStub,
        '@datadog/pprof': {
          SourceMapper: SourceMapperStub,
          setLogger: sinon.stub(),
          PprofProfileBuilder: FakePprofProfileBuilder,
        },
        'node:timers/promises': { setImmediate: yieldToEventLoop },
        './profilers/shared': { ...realShared, encodeProfileAsync },
        ...stubs,
      }).Profiler

      profiler = new Profiler()
    }

    beforeEach(() => {
      setUpProfiler()
      initProfiler()
    })

    afterEach(() => {
      profiler.stop()
      clock.restore()
    })

    it('updates Agent exporters and the OOM command without restarting samplers', () => {
      const config = makeStartOptions({ tags: {} })
      config.url = new URL('http://original:8126')
      let destination = config.url
      exporter.getExportUrl = () => destination
      exporter.configure = sinon.spy(config => { destination = config.url })
      spaceProfiler.refreshExportConfiguration = sinon.spy()
      profiler.start(config)
      config.url = new URL('unix:///tmp/updated-agent.socket')
      profiler.configure(config)
      config.tags['runtime-id'] = 'resumed-runtime'
      profiler.configure(config)

      sinon.assert.calledOnce(wallProfiler.start)
      sinon.assert.calledOnce(spaceProfiler.start)
      sinon.assert.notCalled(wallProfiler.stop)
      sinon.assert.notCalled(spaceProfiler.stop)
      sinon.assert.calledOnce(exporter.configure)
      sinon.assert.calledTwice(spaceProfiler.refreshExportConfiguration)
      assert.strictEqual(destination, config.url)
    })

    it('keeps a stopped profiler inactive on configuration updates', () => {
      profiler.configure(makeStartOptions())

      sinon.assert.notCalled(wallProfiler.start)
      sinon.assert.notCalled(spaceProfiler.start)
    })

    it('should start the internal time profilers', async () => {
      await profiler.start(makeStartOptions())

      sinon.assert.calledOnce(wallProfiler.start)
      sinon.assert.calledOnce(spaceProfiler.start)
    })

    it('should start only once', async () => {
      await profiler.start(makeStartOptions())
      await profiler.start(makeStartOptions())

      sinon.assert.calledOnce(wallProfiler.start)
      sinon.assert.calledOnce(spaceProfiler.start)
    })

    it('should stop the internal profilers', async () => {
      await profiler.start(makeStartOptions())
      profiler.stop()

      sinon.assert.calledOnce(wallProfiler.stop)
      sinon.assert.calledOnce(spaceProfiler.stop)
    })

    it('should report the types of the running profilers only while running', async () => {
      assert.deepStrictEqual(profiler.getRunningTypes(), [])

      await profiler.start(makeStartOptions())
      assert.deepStrictEqual(profiler.getRunningTypes(), ['wall', 'space'])

      profiler.stop()
      assert.deepStrictEqual(profiler.getRunningTypes(), [])
    })

    it('should announce each change of its running state', () => {
      const states = []
      profiler.on('enabledChanged', () => states.push(profiler.enabled))

      profiler.start(makeStartOptions())
      profiler.start(makeStartOptions())
      profiler.stop()
      profiler.stop()

      assert.deepStrictEqual(states, [true, false])
    })

    it('should announce stopping itself when capturing failed', () => {
      const states = []
      profiler.on('enabledChanged', () => states.push(profiler.enabled))
      wallProfiler.capture.throws(new Error('boom'))

      profiler.start(makeStartOptions({ logger }))
      clock.tick(interval)

      assert.deepStrictEqual(states, [true, false])
    })

    it('should announce only the cleanup stop of a failed partial start', () => {
      const states = []
      profiler.on('enabledChanged', () => states.push(profiler.enabled))
      spaceProfiler.start.throws()

      profiler.start(makeStartOptions({ logger }))

      assert.deepStrictEqual(states, [false])
    })

    it('should report allocations when the space profiler collects them', async () => {
      spaceProfiler.collectsAllocations = true
      await profiler.start(makeStartOptions())

      assert.deepStrictEqual(profiler.getRunningTypes(), ['wall', 'space', 'allocations'])
    })

    it('should report CPU time when the wall profiler collects it', async () => {
      wallProfiler.collectsCpuTime = true
      await profiler.start(makeStartOptions())

      assert.deepStrictEqual(profiler.getRunningTypes(), ['wall', 'cpu', 'space'])
    })

    it('should propagate custom label keys to the started profilers', async () => {
      wallProfiler.setCustomLabelKeys = sinon.stub()
      await profiler.start(makeStartOptions())

      profiler.setCustomLabelKeys(['endpoint', 'resource'])

      sinon.assert.calledOnce(wallProfiler.setCustomLabelKeys)
      assert.deepStrictEqual(
        [...wallProfiler.setCustomLabelKeys.firstCall.args[0]],
        ['endpoint', 'resource']
      )
    })

    it('should apply custom label keys set before start to the started profilers', async () => {
      wallProfiler.setCustomLabelKeys = sinon.stub()
      profiler.setCustomLabelKeys(['endpoint', 'resource'])

      await profiler.start(makeStartOptions())

      sinon.assert.calledOnce(wallProfiler.setCustomLabelKeys)
      assert.deepStrictEqual(
        [...wallProfiler.setCustomLabelKeys.firstCall.args[0]],
        ['endpoint', 'resource']
      )
    })

    it('should reapply custom label keys to profilers created by a later start', async () => {
      wallProfiler.setCustomLabelKeys = sinon.stub()
      await profiler.start(makeStartOptions())
      profiler.setCustomLabelKeys(['endpoint', 'resource'])
      profiler.stop()

      wallProfiler.setCustomLabelKeys.resetHistory()

      // stop()'s shutdown collection is still in flight, and the profiler refuses to start again
      // until it settles.
      const stopped = waitForStopped()
      await waitForExport()
      await stopped
      profiler.start(makeStartOptions())

      sinon.assert.calledOnce(wallProfiler.setCustomLabelKeys)
      assert.deepStrictEqual(
        [...wallProfiler.setCustomLabelKeys.firstCall.args[0]],
        ['endpoint', 'resource']
      )
    })

    it('should delegate runWithLabels to the first profiler that supports it', async () => {
      wallProfiler.runWithLabels = sinon.stub().callsFake((labels, fn) => fn())
      await profiler.start(makeStartOptions())

      const result = profiler.runWithLabels({ endpoint: '/foo' }, () => 'wrapped')

      assert.strictEqual(result, 'wrapped')
      sinon.assert.calledOnce(wallProfiler.runWithLabels)
    })

    it('should run the callback directly when no profiler supports runWithLabels', async () => {
      await profiler.start(makeStartOptions())

      assert.strictEqual(profiler.runWithLabels({}, () => 'plain'), 'plain')
    })

    it('should run the callback directly when called before start', () => {
      assert.strictEqual(profiler.runWithLabels({}, () => 'early'), 'early')
    })

    it('should subscribe to span finishes when endpoint collection is enabled', async () => {
      await profiler.start(makeStartOptions({ DD_PROFILING_ENDPOINT_COLLECTION_ENABLED: true }))

      sinon.assert.calledOnce(wallProfiler.start)
      profiler.stop()
    })

    it('should not retain endpoint counts across a restart when shutdown encoding fails', async () => {
      await profiler.start(makeStartOptions({ DD_PROFILING_ENDPOINT_COLLECTION_ENABLED: true }))

      const context = {
        _parentId: undefined,
        _trace: { started: [] },
        getTags: () => ({
          'span.type': 'web',
          'resource.name': 'GET /before-restart',
        }),
      }
      spanFinishedChannel.publish({ context: () => context })

      encodeWall.rejects(new Error('wall encoding failed'))
      encodeSpace.rejects(new Error('space encoding failed'))
      const stopped = waitForStopped()
      profiler.stop()
      await stopped

      profiler.start(makeStartOptions({ DD_PROFILING_ENDPOINT_COLLECTION_ENABLED: false }))
      assert.strictEqual(profiler.enabled, true)

      encodeWall.resolves(wallProfile)
      encodeSpace.resolves(spaceProfile)
      const exported = new Promise(resolve => {
        exporter.export.callsFake(exportSpec => {
          resolve(exportSpec)
          return Promise.resolve()
        })
      })
      clock.tick(interval)

      assert.deepStrictEqual((await exported).endpointCounts, {})
    })

    it('should log an error when collecting with no profile types configured', async () => {
      profilers = []
      await profiler.start(makeStartOptions({ logger }))

      await profiler._collect('on_shutdown', false)

      sinon.assert.calledOnce(consoleLogger.error)
      assert.match(consoleLogger.error.firstCall.args[0].message, /No profile types configured/)
    })

    it('should stop a partial start and not retry when starting failed', async () => {
      spaceProfiler.start.throws()

      const firstResult = await profiler.start(makeStartOptions({ logger }))
      const secondResult = await profiler.start(makeStartOptions({ logger }))

      assert.strictEqual(firstResult, false)
      assert.strictEqual(secondResult, false)
      assert.strictEqual(profiler.enabled, false)
      sinon.assert.calledOnce(wallProfiler.start)
      sinon.assert.calledOnce(spaceProfiler.start)
      sinon.assert.calledOnce(wallProfiler.stop)
      sinon.assert.calledOnce(spaceProfiler.stop)
      sinon.assert.calledOnce(consoleLogger.error)
    })

    it('should report an early setup failure as stopped and not retry', () => {
      const setupError = new Error('boom')
      buildProfilingRuntimeError = setupError

      const firstResult = profiler.start(makeStartOptions({ logger }))
      const secondResult = profiler.start(makeStartOptions({ logger }))

      assert.strictEqual(firstResult, false)
      assert.strictEqual(secondResult, false)
      assert.strictEqual(profiler.enabled, false)
      sinon.assert.notCalled(wallProfiler.start)
      sinon.assert.notCalled(spaceProfiler.start)
      sinon.assert.calledOnceWithExactly(consoleLogger.error, setupError)
    })

    it('should contain cleanup errors after a partial start failure', () => {
      const startError = new Error('start failed')
      const stopError = new Error('stop failed')
      spaceProfiler.start.throws(startError)
      wallProfiler.stop.throws(stopError)

      const result = profiler.start(makeStartOptions({ logger }))

      assert.strictEqual(result, false)
      assert.strictEqual(profiler.enabled, false)
      sinon.assert.calledTwice(consoleLogger.error)
      assert.strictEqual(consoleLogger.error.firstCall.args[0], startError)
      assert.strictEqual(consoleLogger.error.secondCall.args[0], stopError)
    })

    it('should stop when capturing failed', async () => {
      wallProfiler.capture.throws(new Error('boom'))

      await profiler.start(makeStartOptions({ logger }))

      clock.tick(interval)

      sinon.assert.calledOnce(wallProfiler.stop)
      sinon.assert.calledOnce(spaceProfiler.stop)
      sinon.assert.calledOnce(consoleLogger.error)
      sinon.assert.notCalled(encodeWall)
      sinon.assert.notCalled(encodeSpace)
      sinon.assert.notCalled(exporter.export)
    })

    it('should not stop when encoding failed', async () => {
      const rejected = Promise.reject(new Error('boom'))
      encodeWall.returns(rejected)

      await profiler.start(makeStartOptions({ logger }))

      clock.tick(interval)

      await rejected.catch(() => {})
      await clock.tickAsync(1)

      sinon.assert.notCalled(wallProfiler.stop)
      sinon.assert.notCalled(spaceProfiler.stop)
      sinon.assert.calledOnce(consoleLogger.error)
      sinon.assert.calledOnce(exporter.export)
    })

    it('should not stop when exporting failed', async () => {
      const rejected = Promise.reject(new Error('boom'))
      exporter.export.returns(rejected)

      await profiler.start(makeStartOptions({ logger }))

      clock.tick(interval)

      await rejected.catch(() => {})
      await clock.tickAsync(1)

      sinon.assert.notCalled(wallProfiler.stop)
      sinon.assert.notCalled(spaceProfiler.stop)
      sinon.assert.calledOnce(exporter.export)
    })

    it('captures and restarts every profiler before yielding outside the serialization guard', async () => {
      let serializing = false
      let resume
      initProfiler({
        '../crashtracking': {
          withProfilerSerializing: fn => {
            serializing = true
            try { fn() } finally { serializing = false }
          },
        },
      })
      yieldToEventLoop.onFirstCall().callsFake(() => {
        assert.strictEqual(serializing, false)
        return new Promise(resolve => { resume = resolve })
      })
      await profiler.start(makeStartOptions())
      const capture = sinon.spy(profiler, '_capture')

      const collection = profiler._collect('periodic')

      sinon.assert.calledOnceWithMatch(wallProfiler.capture, true)
      sinon.assert.calledOnceWithMatch(spaceProfiler.capture, true)
      sinon.assert.calledOnce(capture)
      sinon.assert.notCalled(encodeWall)
      sinon.assert.notCalled(encodeSpace)
      resume()
      await collection
      sinon.assert.calledOnce(exporter.export)
    })

    it('staggers encoder starts without waiting for the previous encoding to finish', async () => {
      let resumeNext
      let resolveWall
      // Each profile is visited, and its encoder started, after a yield: the third yield comes before
      // the space profile's visit, once the wall profile's encoder started
      yieldToEventLoop.onThirdCall().callsFake(() => new Promise(resolve => { resumeNext = resolve }))
      encodeWall.returns(new Promise(resolve => { resolveWall = resolve }))
      await profiler.start(makeStartOptions())
      const flushMicrotasks = async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve()
      }

      const collection = profiler._collect('periodic')
      await flushMicrotasks()
      sinon.assert.calledOnce(encodeWall)
      sinon.assert.notCalled(encodeSpace)

      resumeNext()
      await flushMicrotasks()
      sinon.assert.calledOnce(encodeSpace)
      sinon.assert.notCalled(exporter.export)
      resolveWall(wallProfile)
      await collection
      sinon.assert.calledOnce(exporter.export)
    })

    it('should submit the other pprof profiles when visiting one fails', async () => {
      wallProfiler.capture.returns({ visit: sinon.stub().throws(new Error('wall visit failed')) })
      await profiler.start(makeStartOptions())

      await profiler._collect('periodic')

      sinon.assert.notCalled(encodeWall)
      sinon.assert.calledOnce(exporter.export)
      assert.deepStrictEqual(Object.keys(exporter.export.firstCall.args[0].profiles), ['space'])
    })

    it('should submit the other OTLP profiles when visiting one fails', async () => {
      initProfiler({
        '@datadog/pprof': {
          SourceMapper: SourceMapperStub,
          setLogger: sinon.stub(),
          PprofProfileBuilder: FakePprofProfileBuilder,
          OtelProfilesBuilder: FakePprofProfileBuilder,
        },
      })
      otlp = true
      wallProfiler.capture.returns({ visit: sinon.stub().throws(new Error('wall visit failed')) })
      wallProfiler.getInfo.returns({ wall: true })
      spaceProfiler.getInfo.returns({ space: true })
      await profiler.start(makeStartOptions({ tags: { service: 'otlp-service' } }))

      await profiler._collect('periodic')

      // The OTLP builder only adds a visit's profiles when it completes, so the request has the others
      sinon.assert.calledOnce(spaceProfiler.capture.firstCall.returnValue.visit)
      sinon.assert.calledOnce(exporter.export)
      const { infos } = exporter.export.firstCall.args[0]
      assert.deepStrictEqual(infos.space, { space: true })
      assert.strictEqual(infos.wall, undefined)
    })

    it('keeps compression concurrent while staggering encoder starts', async () => {
      const callbacks = []
      const gzip = sinon.stub().callsFake((data, options, callback) => { callbacks.push(callback) })
      initProfiler({ zlib: { gzip } })
      encodeWall.resolves(Buffer.from('wall'))
      encodeSpace.resolves(Buffer.from('space'))
      const env = process.env
      process.env = { ...env, DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'gzip' }
      try {
        await profiler.start(makeStartOptions())
      } finally {
        process.env = env
      }

      const collection = profiler._collect('periodic')
      await clock.tickAsync(0)

      sinon.assert.calledOnce(encodeWall)
      sinon.assert.calledOnce(encodeSpace)
      sinon.assert.calledTwice(gzip)
      sinon.assert.notCalled(exporter.export)
      for (const callback of callbacks) callback(null, Buffer.from('compressed'))
      await collection
      sinon.assert.calledOnce(exporter.export)
    })

    for (const failure of ['throws', 'rejects']) {
      it(`continues encoding later profiles when an earlier encoder ${failure}`, async () => {
        const error = new Error('wall encoding failed')
        encodeWall[failure](error)
        await profiler.start(makeStartOptions())

        await profiler._collect('periodic')

        sinon.assert.calledOnce(encodeWall)
        sinon.assert.calledOnce(encodeSpace)
        sinon.assert.calledOnce(exporter.export)
        sinon.assert.calledOnceWithExactly(consoleLogger.error, error)
        assert.deepStrictEqual(exporter.export.firstCall.args[0].profiles, { space: spaceProfile })
        sinon.assert.notCalled(wallProfiler.stop)
        sinon.assert.notCalled(spaceProfiler.stop)
      })
    }

    it('captures shutdown synchronously and waits for export across the initial yield', async () => {
      let resume
      yieldToEventLoop.onFirstCall().callsFake(() => new Promise(resolve => { resume = resolve }))
      await profiler.start(makeStartOptions())
      const stopped = waitForStopped()

      profiler.stop()

      sinon.assert.calledOnceWithMatch(wallProfiler.capture, false)
      sinon.assert.calledOnceWithMatch(spaceProfiler.capture, false)
      sinon.assert.callOrder(wallProfiler.capture, spaceProfiler.capture, wallProfiler.stop, spaceProfiler.stop)
      sinon.assert.notCalled(encodeWall)
      sinon.assert.notCalled(encodeSpace)
      assert.strictEqual(profiler.enabled, false)
      assert.strictEqual(profiler.isStopping(), true)
      assert.throws(() => profiler.start(makeStartOptions()), {
        message: 'Cannot start the profiler while a shutdown collection is still in flight',
      })
      resume()
      await stopped
      sinon.assert.calledOnce(exporter.export)
      assert.strictEqual(profiler.isStopping(), false)
    })

    it('can stop while a periodic collection is paused before encoding', async () => {
      let resumePeriodic
      yieldToEventLoop.onFirstCall().callsFake(() => new Promise(resolve => { resumePeriodic = resolve }))
      await profiler.start(makeStartOptions())
      const collection = profiler._collect('periodic')
      const stopped = waitForStopped()

      profiler.stop()
      await stopped

      sinon.assert.calledTwice(wallProfiler.capture)
      sinon.assert.calledTwice(spaceProfiler.capture)
      assert.strictEqual(profiler.enabled, false)
      resumePeriodic()
      await collection
      sinon.assert.calledTwice(exporter.export)
      sinon.assert.calledOnce(wallProfiler.stop)
      sinon.assert.calledOnce(spaceProfiler.stop)
    })

    it('should flush when the interval is reached', async () => {
      await profiler.start(makeStartOptions())

      clock.tick(interval)

      await waitForExport()

      sinon.assert.calledOnce(exporter.export)
    })

    it('should keep the configured source code, function and Azure resource attributes in OTLP profiles', async () => {
      const pprof = require('@datadog/pprof')
      initProfiler({
        '@datadog/pprof': {
          SourceMapper: SourceMapperStub,
          setLogger: sinon.stub(),
          PprofProfileBuilder: FakePprofProfileBuilder,
          OtelProfilesBuilder: pprof.OtelProfilesBuilder,
        },
        '../git_metadata': () => ({ commitSHA: 'abc123', repositoryUrl: 'https://github.com/org/repo' }),
      })
      otlp = true
      const wall = { type: 'wall', unit: 'nanoseconds' }
      wallProfiler.capture.returns({
        visit (visitor) {
          visitor.metadata({ sampleTypes: [wall], periodType: wall, period: 10_000_000, timeNanos: 0n })
          visitor.end({ hasMissingMapFiles: false })
          return { hasMissingMapFiles: false }
        },
      })
      profilers = [wallProfiler]
      // As OTEL_RESOURCE_ATTRIBUTES or DD_TAGS configure them, for every OTLP signal
      const tags = {
        service: 'otlp-service',
        'faas.name': 'configured-function',
        'vcs.ref.head.revision': 'def456',
        'cloud.account.id': 'configured-subscription',
      }

      process.env.AWS_LAMBDA_FUNCTION_NAME = 'lambda-function'
      // An Azure App Service app
      process.env.WEBSITE_SITE_NAME = 'website_name'
      process.env.WEBSITE_OWNER_NAME = 'subscription_id+resource_group-regionwebspace'
      try {
        await profiler.start(makeStartOptions({ service: 'otlp-service', tags }))
        clock.tick(interval)
        for (let i = 0; i < 100 && exporter.export.notCalled; i++) {
          await new Promise(resolve => setImmediate(resolve))
        }
      } finally {
        delete process.env.AWS_LAMBDA_FUNCTION_NAME
        delete process.env.WEBSITE_SITE_NAME
        delete process.env.WEBSITE_OWNER_NAME
      }

      sinon.assert.calledOnce(exporter.export)
      const { ExportProfilesServiceRequest } = require(
        require.resolve('pprof-format/otel', { paths: [path.dirname(require.resolve('@datadog/pprof'))] })
      )
      const request = ExportProfilesServiceRequest.decode(exporter.export.firstCall.args[0].otlp)
      const resource = Object.fromEntries(request.resourceProfiles[0].resource.attributes.map(a => [a.key, a.value]))
      assert.strictEqual(resource['faas.name'].stringValue, 'configured-function')
      assert.strictEqual(resource['vcs.ref.head.revision'].stringValue, 'def456')
      // The resolved Git metadata isn't mixed into the configured source code
      assert.strictEqual(resource['vcs.repository.url.full'], undefined)
      // The Azure metadata, except where configured
      assert.strictEqual(resource['cloud.platform'].stringValue, 'azure.app_service')
      assert.strictEqual(
        resource['cloud.resource_id'].stringValue,
        '/subscriptions/subscription_id/resourcegroups/resource_group/providers/microsoft.web/sites/website_name'
      )
      assert.strictEqual(resource['cloud.account.id'].stringValue, 'configured-subscription')
    })

    it('should export a cycle as one OTLP request with OTLP export enabled', async () => {
      const pprof = require('@datadog/pprof')
      initProfiler({
        '@datadog/pprof': {
          SourceMapper: SourceMapperStub,
          setLogger: sinon.stub(),
          PprofProfileBuilder: FakePprofProfileBuilder,
          OtelProfilesBuilder: pprof.OtelProfilesBuilder,
        },
        '../git_metadata': () => ({ commitSHA: 'abc123', repositoryUrl: 'https://github.com/org/repo' }),
      })
      otlp = true
      const wall = { type: 'wall', unit: 'nanoseconds' }
      const cpu = { type: 'cpu', unit: 'nanoseconds' }
      const captured = {
        visit: sinon.spy(visitor => {
          visitor.metadata({ sampleTypes: [wall, cpu], periodType: wall, period: 10_000_000, timeNanos: 0n })
          const stackId = visitor.stack([visitor.frame({ name: 'work', file: 'app.js', missingMapFile: false })])
          visitor.sample({
            stackId,
            values: [10_000_000, 2_000_000],
            labels: [['thread name', 'Main Event Loop']],
            timestamp: 1n,
          })
          visitor.end({ hasMissingMapFiles: false })
          return { hasMissingMapFiles: false }
        }),
      }
      wallProfiler.capture.returns(captured)
      profilers = [wallProfiler]

      process.env.AWS_LAMBDA_FUNCTION_NAME = 'otlp-function'
      try {
        await profiler.start(makeStartOptions({ service: 'otlp-service', tags: { service: 'otlp-service' } }))
        clock.tick(interval)
        // Encoding the request yields to the event loop
        for (let i = 0; i < 100 && exporter.export.notCalled; i++) {
          await new Promise(resolve => setImmediate(resolve))
        }
      } finally {
        delete process.env.AWS_LAMBDA_FUNCTION_NAME
      }

      sinon.assert.calledOnce(exporter.export)
      sinon.assert.calledWith(wallProfiler.capture, true)
      sinon.assert.calledOnce(captured.visit)
      // The visit, and building and encoding the request, each start after a yield to the event loop
      sinon.assert.calledTwice(yieldToEventLoop)
      sinon.assert.callOrder(wallProfiler.capture, yieldToEventLoop, captured.visit, yieldToEventLoop, exporter.export)
      const [exportSpec] = exporter.export.firstCall.args
      assert.deepStrictEqual(exportSpec.profiles, {})
      const { ExportProfilesServiceRequest } = require(
        require.resolve('pprof-format/otel', { paths: [path.dirname(require.resolve('@datadog/pprof'))] })
      )
      const request = ExportProfilesServiceRequest.decode(exportSpec.otlp)
      const [resourceProfiles] = request.resourceProfiles
      const resource = Object.fromEntries(resourceProfiles.resource.attributes.map(a => [a.key, a.value]))
      // Vanilla OTLP: semantic-convention attributes only; the SDK's name and language tell the backend the family
      assert.strictEqual(resource['telemetry.sdk.name'].stringValue, 'datadog')
      assert.strictEqual(resource['telemetry.sdk.language'].stringValue, 'nodejs')
      assert.strictEqual(Number(resource['process.pid'].intValue), process.pid)
      assert.strictEqual(resource['process.runtime.name'].stringValue, 'nodejs')
      assert.strictEqual(resource['process.runtime.version'].stringValue, process.versions.node)
      // The source code's Git metadata and the Lambda function's name, which pprof uploads have as tags
      assert.strictEqual(resource['vcs.ref.head.revision'].stringValue, 'abc123')
      assert.strictEqual(resource['vcs.repository.url.full'].stringValue, 'https://github.com/org/repo')
      assert.strictEqual(resource['faas.name'].stringValue, 'otlp-function')
      assert.ok(!Object.keys(resource).some(key => key.startsWith('git.')), Object.keys(resource).join())
      assert.ok(!Object.keys(resource).some(key => key.startsWith('datadog.')), Object.keys(resource).join())
      assert.strictEqual(resource['service.name'].stringValue, 'otlp-service')
      const { profiles } = resourceProfiles.scopeProfiles[0]
      // Sample types have the eBPF profiler's names, and wall time, which it doesn't have, one in the same style
      const { strings } = request.dictionary.stringTable
      assert.deepStrictEqual(profiles.map(p => strings[p.sampleType.typeStrindex]), ['wall-time', 'cpu-time'])
      assert.deepStrictEqual(profiles.map(p => strings[p.periodType.typeStrindex]), ['wall-time', 'wall-time'])
      const [profile] = profiles
      assert.strictEqual(profile.originalPayloadFormat, '')
      assert.strictEqual(profile.originalPayload.length, 0)
      assert.deepStrictEqual(profile.attributeIndices, [])
    })

    it('should flush when the profiler is stopped', async () => {
      await profiler.start(makeStartOptions())

      profiler.stop()

      await waitForExport()

      sinon.assert.calledOnce(exporter.export)
    })

    it('should refuse a start while a shutdown collection is in flight', async () => {
      await profiler.start(makeStartOptions())

      let resolveEncode
      wallProfilePromise = new Promise((resolve) => { resolveEncode = resolve })
      encodeWall.returns(wallProfilePromise)

      profiler.stop()
      wallProfiler.start.resetHistory()
      spaceProfiler.start.resetHistory()
      assert.strictEqual(profiler.isStopping(), true)

      assert.throws(() => profiler.start(makeStartOptions()), {
        message: 'Cannot start the profiler while a shutdown collection is still in flight',
      })
      await Promise.resolve()

      sinon.assert.notCalled(wallProfiler.start)
      sinon.assert.notCalled(spaceProfiler.start)

      const stopped = waitForStopped()
      resolveEncode(wallProfile)
      await waitForExport()
      await stopped

      // The refusal is not a permanent failure: the profiler is startable again as soon as the
      // shutdown export has settled.
      assert.strictEqual(profiler.isStopping(), false)
      assert.strictEqual(profiler.start(makeStartOptions()), true)
      sinon.assert.calledOnce(wallProfiler.start)
      sinon.assert.calledOnce(spaceProfiler.start)
    })

    it('should announce a settled shutdown once even when the collection fails', async () => {
      await profiler.start(makeStartOptions())

      let rejectEncode
      wallProfilePromise = new Promise((resolve, reject) => { rejectEncode = reject })
      encodeWall.returns(wallProfilePromise)

      const stoppedListener = sinon.spy()
      profiler.on('stopped', stoppedListener)
      profiler.stop()
      assert.strictEqual(profiler.isStopping(), true)

      rejectEncode(new Error('encoding failed'))
      await wallProfilePromise.catch(() => {})
      for (let i = 0; i < 20; i++) await Promise.resolve()

      sinon.assert.calledOnce(stoppedListener)
      assert.strictEqual(profiler.isStopping(), false)
    })

    it('logs and does not crash when a listener throws on a settled shutdown', async () => {
      await profiler.start(makeStartOptions())

      const listenerError = new Error('boom')
      profiler.on('stopped', () => { throw listenerError })

      profiler.stop()
      await waitForExport()
      for (let i = 0; i < 20; i++) await Promise.resolve()

      sinon.assert.calledOnce(consoleLogger.error)
      assert.strictEqual(consoleLogger.error.firstCall.args[0], listenerError)
      assert.strictEqual(profiler.isStopping(), false)
    })

    it('logs shutdown cleanup failures without leaking a rejection', async () => {
      await profiler.start(makeStartOptions())

      const collectionError = new Error('collection failed')
      const stopError = new Error('stop failed')
      wallProfiler.capture.throws(collectionError)
      wallProfiler.stop.throws(stopError)

      profiler.stop()
      for (let i = 0; i < 5; i++) await Promise.resolve()

      sinon.assert.calledTwice(consoleLogger.error)
      assert.strictEqual(consoleLogger.error.firstCall.args[0], collectionError)
      assert.strictEqual(consoleLogger.error.secondCall.args[0], stopError)
      assert.strictEqual(profiler.enabled, false)
    })

    async function shouldExportProfiles (compression, magicBytes) {
      wallProfile = Buffer.from('uncompressed profile - wall')
      wallProfilePromise = Promise.resolve(wallProfile)
      encodeWall.returns(wallProfilePromise)
      spaceProfile = Buffer.from('uncompressed profile - space')
      spaceProfilePromise = Promise.resolve(spaceProfile)
      encodeSpace.returns(spaceProfilePromise)

      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return exporterPromise
        }
      })

      const env = process.env
      process.env = {
        DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: compression,
      }
      await profiler.start(makeStartOptions({ tags: { foo: 'foo' } }))
      process.env = env

      clock.tick(interval)

      const { profiles, start, end, tags } = await exporterPromise

      assert.ok(Object.hasOwn(profiles, 'wall'), `Available keys: ${inspect(Object.keys(profiles))}`)
      assert.ok(profiles.wall instanceof Buffer)
      assert.strictEqual(profiles.wall.indexOf(magicBytes), 0)
      assert.ok(Object.hasOwn(profiles, 'space'), `Available keys: ${inspect(Object.keys(profiles))}`)
      assert.ok(profiles.space instanceof Buffer)
      assert.strictEqual(profiles.space.indexOf(magicBytes), 0)
      assert.ok(start instanceof Date)
      assert.ok(end instanceof Date)
      assert.strictEqual(end.getTime() - start.getTime(), 65000)
      assert.strictEqual(tags.foo, 'foo')
    }

    it('should export uncompressed profiles', async () => {
      await shouldExportProfiles('off', Buffer.from('uncompressed profile - '))
    })

    it('should export gzip profiles', async () => {
      await shouldExportProfiles('gzip', Buffer.from([0x1f, 0x8b]))
    })

    it('should export zstd profiles', async function () {
      await shouldExportProfiles('zstd', Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
    })

    it('should export gzip profiles with a level', async () => {
      await shouldExportProfiles('gzip-3', Buffer.from([0x1f, 0x8b]))
    })

    it('should export zstd profiles with a level', async function () {
      await shouldExportProfiles('zstd-4', Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
    })

    it('should refresh the compression method after a restart', async () => {
      wallProfile = Buffer.from('uncompressed profile - wall')
      wallProfilePromise = Promise.resolve(wallProfile)
      encodeWall.returns(wallProfilePromise)
      spaceProfile = Buffer.from('uncompressed profile - space')
      spaceProfilePromise = Promise.resolve(spaceProfile)
      encodeSpace.returns(spaceProfilePromise)

      const nextExport = () => new Promise(resolve => {
        exporter.export.callsFake(exportSpec => {
          resolve(exportSpec)
          return Promise.resolve()
        })
      })

      const env = process.env
      try {
        process.env = { DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'off' }
        profiler.start(makeStartOptions())
        let exported = nextExport()
        let stopped
        clock.tick(interval)
        assert.strictEqual((await exported).profiles.wall.indexOf(wallProfile), 0)

        process.env = { DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'gzip' }
        exported = nextExport()
        stopped = waitForStopped()
        profiler.stop()
        await exported
        await stopped

        profiler.start(makeStartOptions())
        assert.strictEqual(profiler.enabled, true)
        exported = nextExport()
        clock.tick(interval)
        assert.strictEqual((await exported).profiles.wall.indexOf(Buffer.from([0x1f, 0x8b])), 0)

        process.env = { DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'off' }
        exported = nextExport()
        stopped = waitForStopped()
        profiler.stop()
        await exported
        await stopped

        profiler.start(makeStartOptions())
        assert.strictEqual(profiler.enabled, true)
        exported = nextExport()
        clock.tick(interval)
        assert.strictEqual((await exported).profiles.wall.indexOf(wallProfile), 0)
      } finally {
        process.env = env
      }
    })

    it('should refresh compression options after a restart', async () => {
      const gzip = sinon.stub().callsFake((buffer, options, callback) => callback(undefined, buffer))
      profiler.stop()
      initProfiler({ zlib: { gzip } })

      wallProfile = Buffer.from('profile - wall')
      wallProfilePromise = Promise.resolve(wallProfile)
      encodeWall.returns(wallProfilePromise)
      spaceProfile = Buffer.from('profile - space')
      spaceProfilePromise = Promise.resolve(spaceProfile)
      encodeSpace.returns(spaceProfilePromise)

      const env = process.env
      try {
        process.env = { DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'gzip-3' }
        profiler.start(makeStartOptions())
        clock.tick(interval)
        await waitForExport()
        assert.deepStrictEqual(gzip.lastCall.args[1], { level: 3 })

        const stopped = waitForStopped()
        profiler.stop()
        await waitForExport()
        await stopped

        gzip.resetHistory()
        process.env = { DD_PROFILING_DEBUG_UPLOAD_COMPRESSION: 'gzip' }
        profiler.start(makeStartOptions())
        clock.tick(interval)
        await waitForExport()

        sinon.assert.calledTwice(gzip)
        assert.strictEqual(gzip.firstCall.args[1], undefined)
        assert.strictEqual(gzip.secondCall.args[1], undefined)
      } finally {
        process.env = env
      }
    })

    it('should use the libdatadog zstd fallback', async () => {
      profiler.stop()
      const compressed = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
      const zstdCompress = sinon.stub().returns(compressed)
      initProfiler({
        '@datadog/libdatadog': { zstd_compress: zstdCompress },
        zlib: { zstdCompress: undefined },
      })

      await shouldExportProfiles('zstd-4', compressed)

      sinon.assert.callCount(zstdCompress, 2)
      sinon.assert.alwaysCalledWithExactly(zstdCompress, sinon.match.instanceOf(Buffer), 4)
    })

    it('should log exporter errors', async () => {
      exporter.export.rejects(new Error('boom'))

      await profiler.start(makeStartOptions({ logger }))

      clock.tick(interval)

      await waitForExport()

      sinon.assert.calledOnce(consoleLogger.warn)
    })

    it('should log encoded profile', async () => {
      exporter.export.rejects(new Error('boom'))

      await profiler.start(makeStartOptions({ logger }))

      clock.tick(interval)

      await waitForExport()
      await clock.tickAsync(1)

      const [
        startWall,
        startSpace,
        collectWall,
        collectSpace,
        submit,
      ] = consoleLogger.debug.getCalls()

      sinon.assert.calledWithExactly(startWall, 'Started %s profiler in %s thread', 'wall', 'Main')
      sinon.assert.calledWithExactly(startSpace, 'Started %s profiler in %s thread', 'space', 'Main')

      assert.match(collectWall.args[0](), /^Collected wall profile: /)
      assert.match(collectSpace.args[0](), /^Collected space profile: /)

      sinon.assert.calledWithExactly(submit, 'Submitted profiles')
    })

    it('should publish lifecycle debug messages to the central log debug channel', async () => {
      // Re-proxyquire without stubbing ../log so log.debug actually publishes
      // to the real debugChannel.
      const RealLogProfiler = proxyquire('../../src/profiling/profiler', {
        './config': configStub,
        '@datadog/pprof': {
          SourceMapper: SourceMapperStub,
          setLogger: sinon.stub(),
          PprofProfileBuilder: FakePprofProfileBuilder,
        },
        'node:timers/promises': { setImmediate: yieldToEventLoop },
        './profilers/shared': { ...realShared, encodeProfileAsync },
      }).Profiler
      const realProfiler = new RealLogProfiler()
      const { debugChannel } = require('../../src/log/channels')
      const messages = []
      const subscriber = msg => messages.push(msg)
      debugChannel.subscribe(subscriber)

      try {
        await realProfiler.start(makeStartOptions())
        clock.tick(interval)
        await waitForExport()
        await clock.tickAsync(1)

        assert.ok(
          messages.includes('Started wall profiler in Main thread'),
          `Expected 'Started wall profiler in Main thread' in: ${inspect(messages)}`
        )
        assert.ok(messages.includes('Submitted profiles'))
      } finally {
        debugChannel.unsubscribe(subscriber)
        realProfiler.stop()
      }
    })

    it('should have a new start time for each capture', async () => {
      await profiler.start(makeStartOptions())

      clock.tick(interval)
      await waitForExport()

      const { start, end } = exporter.export.args[0][0]
      assert.ok(start instanceof Date)
      assert.ok(end instanceof Date)
      assert.strictEqual(end.getTime() - start.getTime(), 65000)

      sinon.assert.calledOnce(exporter.export)

      exporter.export.resetHistory()

      clock.tick(interval)
      await waitForExport()

      const { start: start2, end: end2 } = exporter.export.args[0][0]
      assert.ok(start2 >= end, `Expected ${start2} >= ${end}`)
      assert.ok(start2 instanceof Date)
      assert.ok(end2 instanceof Date)
      assert.strictEqual(end2.getTime() - start2.getTime(), 65000)

      sinon.assert.calledOnce(exporter.export)
    })

    it('should not pass source mapper to profilers when disabled', async () => {
      await profiler.start(makeStartOptions({ DD_PROFILING_SOURCE_MAP: false }))

      const options = profilers[0].start.args[0][0]
      assert.strictEqual(options.mapper, undefined)
    })

    it('should pass source mapper to profilers when enabled', async () => {
      profiler.start(makeStartOptions({ DD_PROFILING_SOURCE_MAP: true }))

      const options = profilers[0].start.args[0][0]
      assert.ok(Object.hasOwn(options, 'mapper'), `Available keys: ${inspect(Object.keys(options))}`)
      assert.strictEqual(mapperInstance, options.mapper)
    })

    it('should log loaded source maps when debug source maps are on', async () => {
      consoleLogger.debug = sinon.stub().callsFake(arg => { if (typeof arg === 'function') arg() })
      mapperInstance.infoMap = new Map([['a', {}]])
      profiler.start(makeStartOptions({ DD_PROFILING_SOURCE_MAP: true, DD_PROFILING_DEBUG_SOURCE_MAPS: true }))
      await Promise.resolve() // let loadDirectory().then() run
      await Promise.resolve()

      assert.strictEqual(profiler.enabled, true)
      sinon.assert.called(consoleLogger.debug)
    })

    it('should work with a root working dir and source maps on', async () => {
      const error = new Error('fail')
      mapperInstance.loadDirectory.rejects(error)
      profiler.start(makeStartOptions({ logger, DD_PROFILING_SOURCE_MAP: true }))
      await Promise.resolve() // let .then() propagate the rejection
      await Promise.resolve() // let .catch() callback run
      assert.strictEqual(consoleLogger.error.args[0][0], error)
      assert.strictEqual(profiler.enabled, true)
    })

    it('should have serverless property set to false', () => {
      assert.strictEqual(profiler.serverless, false)
    })

    it('should include serverless: false in export infos', async () => {
      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return Promise.resolve()
        }
      })

      await profiler.start(makeStartOptions())

      clock.tick(interval)

      const { infos } = await exporterPromise

      assert.strictEqual(infos.serverless, false)
    })

    it('should set hasMissingSourceMaps to true when any profile has frames with missing source maps', async () => {
      wallProfiler.capture.returns(makeCaptured('wall', true))

      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return Promise.resolve()
        }
      })

      await profiler.start(makeStartOptions())

      clock.tick(interval)

      const { infos } = await exporterPromise

      assert.strictEqual(infos.hasMissingSourceMaps, true)
    })

    it('should set hasMissingSourceMaps to false when no profile has frames with missing source maps', async () => {
      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return Promise.resolve()
        }
      })

      await profiler.start(makeStartOptions())

      clock.tick(interval)

      const { infos } = await exporterPromise

      assert.strictEqual(infos.hasMissingSourceMaps, false)
    })

    it('uses the tags captured at each snapshot start', async () => {
      const exportSpecs = []
      exporter.export = sinon.stub().callsFake((exportSpec) => {
        exportSpecs.push(exportSpec)
        return Promise.resolve()
      })
      const startOptions = makeStartOptions({ tags: { 'runtime-id': 'initial-id' } })
      await profiler.start(startOptions)

      startOptions.tags['runtime-id'] = 'refreshed-id'

      await clock.tickAsync(interval)

      assert.strictEqual(exportSpecs.length, 1)
      assert.strictEqual(exportSpecs[0].tags['runtime-id'], 'initial-id')

      await clock.tickAsync(interval)

      assert.strictEqual(exportSpecs.length, 2)
      assert.strictEqual(exportSpecs[1].tags['runtime-id'], 'refreshed-id')
    })

    it('uses the current snapshot tags for near-OOM exports', async () => {
      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return Promise.resolve()
        }
      })
      const startOptions = makeStartOptions({ tags: { 'runtime-id': 'initial-id' } })
      await profiler.start(startOptions)

      startOptions.tags['runtime-id'] = 'refreshed-id'
      wallProfiler.start.firstCall.args[0].nearOOMCallback('wall', wallProfile, {})

      const { tags } = await exporterPromise
      assert.strictEqual(tags['runtime-id'], 'initial-id')
    })
  })

  describe('serverless', function () {
    const flushAfterIntervals = 65

    function initServerlessProfiler () {
      Profiler = proxyquire('../../src/profiling/profiler', {
        '../log': consoleLogger,
        './config': configStub,
        '@datadog/pprof': {
          SourceMapper: SourceMapperStub,
          setLogger: sinon.stub(),
          PprofProfileBuilder: FakePprofProfileBuilder,
        },
        'node:timers/promises': { setImmediate: yieldToEventLoop },
        './profilers/shared': { ...realShared, encodeProfileAsync },
      }).ServerlessProfiler

      interval = 1 * 1000

      profiler = new Profiler()
    }

    beforeEach(() => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'foobar'
      setUpProfiler()
      initServerlessProfiler()
    })

    afterEach(() => {
      profiler.stop()
      clock.restore()
      delete process.env.AWS_LAMBDA_FUNCTION_NAME
    })

    it('should increment profiled intervals after one interval elapses', async () => {
      await profiler.start(makeStartOptions())
      assert.strictEqual(profiler.profiledIntervals, 0)

      clock.tick(interval)

      assert.strictEqual(profiler.profiledIntervals, 1)
      sinon.assert.notCalled(exporter.export)
    })

    it('should flush when flush after intervals is reached', async () => {
      await profiler.start(makeStartOptions())

      // flushAfterIntervals + 1 because it flushes after last interval
      for (let i = 0; i < flushAfterIntervals + 1; i++) {
        clock.tick(interval)
      }

      await waitForExport()

      sinon.assert.calledOnce(exporter.export)
    })

    it('should have serverless property set to true', () => {
      assert.strictEqual(profiler.serverless, true)
    })

    it('should include serverless: true in export infos', async () => {
      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return Promise.resolve()
        }
      })

      await profiler.start(makeStartOptions())

      // flushAfterIntervals + 1 because it flushes after last interval
      for (let i = 0; i < flushAfterIntervals + 1; i++) {
        clock.tick(interval)
      }

      const { infos } = await exporterPromise

      assert.strictEqual(infos.serverless, true)
    })

    it('should set hasMissingSourceMaps to true when any profile has frames with missing source maps', async () => {
      wallProfiler.capture.returns(makeCaptured('wall', true))

      exporterPromise = new Promise(resolve => {
        exporter.export = (exportSpec) => {
          resolve(exportSpec)
          return Promise.resolve()
        }
      })

      profiler.start(makeStartOptions())

      // flushAfterIntervals + 1 because it flushes after last interval
      for (let i = 0; i < flushAfterIntervals + 1; i++) {
        clock.tick(interval)
      }

      const { infos } = await exporterPromise

      assert.strictEqual(infos.hasMissingSourceMaps, true)
    })
  })
})
