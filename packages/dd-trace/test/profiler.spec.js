'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Module = require('node:module')

const { afterEach, before, beforeEach, describe, it } = require('mocha')
const dc = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const configUpdateChannel = dc.channel('datadog:config:update')

// Node's module loader, which gets the requests proxyquire doesn't stub.
const loader = /** @type {typeof Module & { _load: (request: string) => unknown }} */ (Module)

// Running-state reports are scheduled as microtasks; this resolves after they have run.
function flushReports () {
  return new Promise(resolve => setImmediate(resolve))
}

describe('profiler', () => {
  let profiler
  let profilingModule
  let ssiHeuristics
  let FakeSSIHeuristics
  let log
  let telemetry

  function publishConfig (enabled) {
    configUpdateChannel.publish({ profiling: { DD_PROFILING_ENABLED: enabled } })
  }

  // Like the real profiling layer, the fakes announce every change of their running state.
  function setEnabled (enabled) {
    if (profilingModule.profiler.enabled === enabled) return
    profilingModule.profiler.enabled = enabled
    profilingModule.profiler.emit('enabledChanged')
  }

  before(() => {
    // profiler.js subscribes to the shared config-update channel once at module load, like it
    // would in production, so it is proxyquired once for the whole suite rather than per test.
    profilingModule = {
      // The real profiler is an EventEmitter that announces a settled shutdown, and profiler.js
      // subscribes to that when it first loads the profiling layer.
      profiler: Object.assign(new EventEmitter(), {
        enabled: false,
        stopping: false,
        isStopping () { return this.stopping },
        getRunningTypes: sinon.stub().returns([]),
        start: sinon.stub(),
        stop: sinon.stub(),
        setCustomLabelKeys: sinon.spy(),
        runWithLabels: sinon.stub().callsFake((labels, fn) => fn()),
      }),
    }

    FakeSSIHeuristics = sinon.stub().callsFake((config) => {
      ssiHeuristics = {
        config,
        start: sinon.spy(),
        disable: sinon.stub().callsFake(() => {
          ssiHeuristics.triggeredCallback = undefined
        }),
        onTriggered: sinon.stub().callsFake((callback) => {
          ssiHeuristics.triggeredCallback = callback
        }),
      }
      return ssiHeuristics
    })

    log = {
      debug: sinon.spy(),
      error: sinon.spy(),
      warn: sinon.spy(),
    }

    telemetry = { updateProfilerEnabled: sinon.spy() }

    profiler = proxyquire('../src/profiler', {
      './profiling': profilingModule,
      './profiling/ssi-heuristics': { SSIHeuristics: FakeSSIHeuristics },
      './log': log,
      './telemetry': telemetry,
    })
  })

  beforeEach(async () => {
    // profiler.js reads `enabled` straight off the profiling layer rather than caching it, so the
    // fakes mirror the real Profiler class's start()/stop() by flipping it themselves.
    profilingModule.profiler.start.reset()
    profilingModule.profiler.start.callsFake(() => {
      setEnabled(true)
      return true
    })
    profilingModule.profiler.stop.reset()
    profilingModule.profiler.stop.callsFake(() => {
      setEnabled(false)
    })
    FakeSSIHeuristics.resetHistory()
    log.debug.resetHistory()
    log.error.resetHistory()
    log.warn.resetHistory()

    // profiler.js tracks active heuristics at module scope; reset it so a prior test's state
    // doesn't leak in. Disabling here calls the fake's disable() against whichever
    // `ssiHeuristics` instance is still current, so null the test-local variable only afterwards.
    publishConfig('false')
    ssiHeuristics = undefined
    profilingModule.profiler.stop.resetHistory()
    await flushReports()
    telemetry.updateProfilerEnabled.resetHistory()
  })

  describe('config update', () => {
    it('does not start or stop the profiler on an initial disabled publish', () => {
      publishConfig('false')

      sinon.assert.notCalled(profilingModule.profiler.start)
      sinon.assert.notCalled(profilingModule.profiler.stop)
      assert.strictEqual(profiler.isStarted(), false)
      assert.deepStrictEqual(profiler.getRunningProfileTypes(), [])
      sinon.assert.notCalled(profilingModule.profiler.getRunningTypes)
    })

    it('starts the profiler when enabled', () => {
      publishConfig('true')

      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)
    })

    it('reflects the profiling layer self-stopping outside of profiler.stop()', () => {
      publishConfig('true')
      assert.strictEqual(profiler.isStarted(), true)

      // e.g. a collection error stopping the native profilers directly, bypassing profiler.stop()
      profilingModule.profiler.enabled = false

      assert.strictEqual(profiler.isStarted(), false)

      publishConfig('true')

      sinon.assert.calledTwice(profilingModule.profiler.start)
    })

    it('does not re-start an already-running profiler on a repeated enabled publish', () => {
      publishConfig('true')
      publishConfig('true')

      sinon.assert.calledOnce(profilingModule.profiler.start)
    })

    it('stops a running profiler when a later publish disables it', () => {
      publishConfig('true')
      sinon.assert.notCalled(profilingModule.profiler.stop)

      publishConfig('false')

      sinon.assert.calledOnce(profilingModule.profiler.stop)
      assert.strictEqual(profiler.isStarted(), false)
    })

    it('logs and does not propagate when stopping the profiler throws', () => {
      publishConfig('true')
      // The real Profiler clears its enabled flag before the native stop call that could throw.
      profilingModule.profiler.stop.callsFake(() => {
        profilingModule.profiler.enabled = false
        throw new Error('boom')
      })

      publishConfig('false')

      assert.strictEqual(profiler.isStarted(), false)
      sinon.assert.calledOnce(log.error)
    })

    it('enables the SSI heuristics when set to auto, and starts on trigger', () => {
      publishConfig('auto')

      sinon.assert.notCalled(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), false)
      sinon.assert.calledOnceWithExactly(FakeSSIHeuristics, { profiling: { DD_PROFILING_ENABLED: 'auto' } })
      sinon.assert.calledOnce(ssiHeuristics.start)

      ssiHeuristics.triggeredCallback()

      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)
      sinon.assert.calledOnce(ssiHeuristics.disable)
      assert.strictEqual(ssiHeuristics.triggeredCallback, undefined)
    })

    it('warns and does not treat an unexpected value as auto', () => {
      publishConfig('unexpected')

      sinon.assert.notCalled(FakeSSIHeuristics)
      sinon.assert.notCalled(profilingModule.profiler.start)
      sinon.assert.notCalled(profilingModule.profiler.stop)
      sinon.assert.calledOnceWithExactly(
        log.warn,
        'Unexpected DD_PROFILING_ENABLED value: %o',
        'unexpected'
      )
    })

    it('preserves an active auto heuristic when an unexpected value is published', () => {
      publishConfig('auto')
      const activeHeuristics = ssiHeuristics

      publishConfig('unexpected')

      sinon.assert.notCalled(activeHeuristics.disable)
      assert.strictEqual(typeof activeHeuristics.triggeredCallback, 'function')

      activeHeuristics.triggeredCallback()

      sinon.assert.calledOnce(profilingModule.profiler.start)
    })

    it('disables the SSI heuristics when a later publish disables the profiler', () => {
      publishConfig('auto')
      sinon.assert.calledOnce(FakeSSIHeuristics)

      publishConfig('false')

      sinon.assert.calledOnce(ssiHeuristics.disable)
      assert.strictEqual(ssiHeuristics.triggeredCallback, undefined)
    })

    it('disables the SSI heuristics when a later publish unconditionally enables the profiler', () => {
      publishConfig('auto')
      sinon.assert.calledOnce(FakeSSIHeuristics)

      publishConfig('true')

      sinon.assert.calledOnce(ssiHeuristics.disable)
      assert.strictEqual(ssiHeuristics.triggeredCallback, undefined)
      // the profiler was already started by the unconditional 'true' publish
      sinon.assert.calledOnce(profilingModule.profiler.start)
    })

    it('does not re-enable the SSI heuristics on a repeated auto publish before it triggers', () => {
      publishConfig('auto')
      sinon.assert.calledOnce(FakeSSIHeuristics)

      publishConfig('auto')
      sinon.assert.calledOnce(FakeSSIHeuristics)

      ssiHeuristics.triggeredCallback()
      sinon.assert.calledOnce(profilingModule.profiler.start)
    })

    it('does not stop a profiler already started by SSI heuristics on a repeated auto publish', () => {
      publishConfig('auto')
      ssiHeuristics.triggeredCallback()
      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)

      publishConfig('auto')

      sinon.assert.notCalled(profilingModule.profiler.stop)
      assert.strictEqual(profiler.isStarted(), true)
    })

    it('does not stop or restart a profiler unconditionally enabled before an auto publish', () => {
      publishConfig('true')
      sinon.assert.calledOnce(profilingModule.profiler.start)

      publishConfig('auto')

      sinon.assert.notCalled(profilingModule.profiler.stop)
      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)
    })

    it('re-enables the SSI heuristics after a prior instance has already triggered', () => {
      publishConfig('auto')
      ssiHeuristics.triggeredCallback()
      sinon.assert.calledOnce(FakeSSIHeuristics)

      publishConfig('false')
      publishConfig('auto')

      sinon.assert.calledTwice(FakeSSIHeuristics)
    })

    it('logs and treats the profiler as not started when starting throws', () => {
      profilingModule.profiler.start.throws(new Error('boom'))

      publishConfig('true')

      assert.strictEqual(profiler.isStarted(), false)
      sinon.assert.calledOnce(log.error)
    })
  })

  describe('shutdown in flight', () => {
    // A stop() keeps exporting one final profile after the profiler has gone quiet. During that
    // window the real profiler refuses to start, so the fakes model both halves of it.
    beforeEach(() => {
      profilingModule.profiler.start.callsFake(() => {
        if (profilingModule.profiler.stopping) {
          throw new Error('Cannot start the profiler while a shutdown collection is still in flight')
        }
        setEnabled(true)
        return true
      })
      profilingModule.profiler.stop.callsFake(() => {
        if (!profilingModule.profiler.enabled) return
        profilingModule.profiler.stopping = true
        setEnabled(false)
      })
    })

    afterEach(() => {
      profilingModule.profiler.stopping = false
    })

    function settleShutdown () {
      profilingModule.profiler.stopping = false
      profilingModule.profiler.emit('stopped')
      // Deferring must keep the coordinator from ever attempting a start the profiler would
      // refuse; the coordinator's start() would log that refusal as an error.
      sinon.assert.notCalled(log.error)
    }

    it('applies a start published during the shutdown once it has settled', () => {
      publishConfig('true')
      publishConfig('false')
      publishConfig('true')

      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), false)

      settleShutdown()

      sinon.assert.calledTwice(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)
    })

    it('applies only the last configuration published during the shutdown', () => {
      publishConfig('true')
      publishConfig('false')
      publishConfig('true')
      publishConfig('false')

      settleShutdown()

      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), false)
    })

    it('hands a start published during the shutdown back to the heuristics when auto follows it', () => {
      publishConfig('true')
      publishConfig('false')
      publishConfig('true')
      publishConfig('auto')

      sinon.assert.notCalled(FakeSSIHeuristics)

      settleShutdown()

      // The intervening 'true' must not survive the 'auto' that superseded it: the start decision
      // belongs to the heuristics again.
      sinon.assert.calledOnce(profilingModule.profiler.start)
      sinon.assert.calledOnce(FakeSSIHeuristics)
      assert.strictEqual(profiler.isStarted(), false)

      ssiHeuristics.triggeredCallback()

      sinon.assert.calledTwice(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)
    })

    it('retracts the deferred configuration when the profiler is stopped explicitly', () => {
      publishConfig('true')
      publishConfig('false')
      publishConfig('true')

      // e.g. the beforeExit handler, which supersedes anything published earlier
      profiler.stop()
      settleShutdown()

      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), false)
    })

    it('makes no decision when a shutdown settles with nothing published during it', () => {
      publishConfig('true')
      publishConfig('false')

      settleShutdown()

      sinon.assert.calledOnce(profilingModule.profiler.start)
      sinon.assert.notCalled(FakeSSIHeuristics)
      assert.strictEqual(profiler.isStarted(), false)
    })

    describe('restart for changed settings', () => {
      /**
       * @param {string} enabled
       * @param {Record<string, unknown>} [settings]
       */
      function publishSettings (enabled, settings = {}) {
        const config = { profiling: { DD_PROFILING_ENABLED: enabled }, ...settings }
        configUpdateChannel.publish(config)
        return config
      }

      it('restarts a running profiler with the changed settings once the shutdown has settled', () => {
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: undefined })
        const changed = publishSettings('true', { DD_PROFILING_HEAP_ENABLED: false })

        sinon.assert.calledOnce(profilingModule.profiler.stop)
        sinon.assert.calledOnce(profilingModule.profiler.start)

        settleShutdown()

        sinon.assert.calledTwice(profilingModule.profiler.start)
        assert.strictEqual(profilingModule.profiler.start.secondCall.args[0], changed)
        assert.strictEqual(profiler.isStarted(), true)
      })

      it('restarts for each remotely configurable setting', () => {
        const settings = {
          DD_PROFILING_CPU_ENABLED: true,
          DD_PROFILING_WALLTIME_ENABLED: true,
          DD_PROFILING_HEAP_ENABLED: true,
          DD_PROFILING_ALLOCATION_ENABLED: true,
          DD_PROFILING_UPLOAD_PERIOD: 65,
        }
        publishSettings('true', settings)

        const changes = {
          DD_PROFILING_CPU_ENABLED: false,
          DD_PROFILING_WALLTIME_ENABLED: false,
          DD_PROFILING_HEAP_ENABLED: false,
          DD_PROFILING_ALLOCATION_ENABLED: false,
          DD_PROFILING_UPLOAD_PERIOD: 15,
        }
        for (const [name, value] of Object.entries(changes)) {
          settings[name] = value
          profilingModule.profiler.stop.resetHistory()

          publishSettings('true', settings)
          sinon.assert.calledOnce(profilingModule.profiler.stop)
          settleShutdown()
        }

        sinon.assert.callCount(profilingModule.profiler.start, 6)
      })

      it('does not restart a running profiler for unrelated changes', () => {
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: true, sampleRate: 0.5 })
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: true, sampleRate: 1 })

        sinon.assert.notCalled(profilingModule.profiler.stop)
        sinon.assert.calledOnce(profilingModule.profiler.start)
      })

      it('restarts a profiler started by the heuristics without handing it back to them', () => {
        publishSettings('auto', { DD_PROFILING_HEAP_ENABLED: undefined })
        ssiHeuristics.triggeredCallback()
        sinon.assert.calledOnce(profilingModule.profiler.start)

        const changed = publishSettings('auto', { DD_PROFILING_HEAP_ENABLED: true })
        settleShutdown()

        sinon.assert.calledTwice(profilingModule.profiler.start)
        assert.strictEqual(profilingModule.profiler.start.secondCall.args[0], changed)
        sinon.assert.calledOnce(FakeSSIHeuristics)
      })

      it('lets a disable published during the restart win', () => {
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: undefined })
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: true })
        publishSettings('false', { DD_PROFILING_HEAP_ENABLED: true })

        settleShutdown()

        sinon.assert.calledOnce(profilingModule.profiler.start)
        assert.strictEqual(profiler.isStarted(), false)
      })

      it('lets an explicit stop retract a pending restart, even under auto', () => {
        publishSettings('auto', { DD_PROFILING_HEAP_ENABLED: undefined })
        ssiHeuristics.triggeredCallback()
        const changed = publishSettings('auto', { DD_PROFILING_HEAP_ENABLED: true })

        profiler.stop()
        // After an explicit stop, a new auto update must go through the heuristics.
        configUpdateChannel.publish(changed)
        settleShutdown()

        sinon.assert.calledOnce(profilingModule.profiler.start)
        sinon.assert.calledTwice(FakeSSIHeuristics)
        assert.strictEqual(profiler.isStarted(), false)
      })

      it('keeps reporting a profiler that restarts for changed settings as running', async () => {
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: undefined })
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: false })
        await flushReports()
        settleShutdown()
        await flushReports()

        sinon.assert.alwaysCalledWithExactly(telemetry.updateProfilerEnabled, true)
      })

      it('reports a stopped profiler when an explicit stop retracts a pending restart', async () => {
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: undefined })
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: false })
        await flushReports()
        telemetry.updateProfilerEnabled.resetHistory()

        profiler.stop()
        await flushReports()

        sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, false)
      })

      it('reports a stopped profiler when a disable published during the restart wins', async () => {
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: undefined })
        publishSettings('true', { DD_PROFILING_HEAP_ENABLED: true })
        publishSettings('false', { DD_PROFILING_HEAP_ENABLED: true })
        await flushReports()
        telemetry.updateProfilerEnabled.resetHistory()

        settleShutdown()
        await flushReports()

        sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, false)
      })
    })
  })

  describe('armed', () => {
    it('does not start the profiler', () => {
      publishConfig('armed')

      sinon.assert.notCalled(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), false)
    })

    it('stops a running profiler', () => {
      publishConfig('true')

      publishConfig('armed')

      sinon.assert.calledOnce(profilingModule.profiler.stop)
      assert.strictEqual(profiler.isStarted(), false)
    })

    it('disables the SSI heuristics', () => {
      publishConfig('auto')
      const heuristics = ssiHeuristics

      publishConfig('armed')

      sinon.assert.called(heuristics.disable)
      assert.strictEqual(heuristics.triggeredCallback, undefined)
    })

    it('starts the profiler once a later configuration enables it', () => {
      publishConfig('armed')

      publishConfig('true')

      sinon.assert.calledOnce(profilingModule.profiler.start)
      assert.strictEqual(profiler.isStarted(), true)
    })
  })

  // profiler.js loads the profiler once per process, so these tests each load a profiler.js of their own, with a
  // config channel of its own.
  describe('armed loading', () => {
    /** @type {Array<() => void>} */
    let cleanups

    beforeEach(() => {
      cleanups = []
    })

    afterEach(() => {
      for (const cleanup of cleanups) cleanup()
    })

    function loadProfiler () {
      /** @type {(config: object) => void} */
      let subscriber = () => {}
      const ownLog = { debug: sinon.spy(), error: sinon.spy(), warn: sinon.spy() }
      const own = proxyquire('../src/profiler', {
        'dc-polyfill': { channel: () => ({ subscribe (fn) { subscriber = fn } }) },
        './profiling': {
          profiler: Object.assign(new EventEmitter(), { enabled: false, isStopping: () => false, stop: sinon.stub() }),
        },
        './log': ownLog,
        './telemetry': { updateProfilerEnabled () {} },
      })
      cleanups.push(() => globalThis[Symbol.for('dd-trace')].beforeExitHandlers.delete(own.stop))
      return {
        log: ownLog,
        /** @param {string} enabled */
        publish (enabled) { subscriber({ profiling: { DD_PROFILING_ENABLED: enabled } }) },
      }
    }

    /**
     * Counts the loads of the native binding, and makes them throw loadError when given.
     *
     * @param {Error} [loadError]
     */
    function watchLoads (loadError) {
      const load = sinon.stub(loader, '_load').callThrough()
      if (loadError) load.withArgs('@datadog/pprof').throws(loadError)
      cleanups.push(() => load.restore())
      return () => load.getCalls().filter(call => call.args[0] === '@datadog/pprof').length
    }

    it('loads the native binding once, unlike a disabled profiler', () => {
      const { publish } = loadProfiler()
      const pprofLoads = watchLoads()

      publish('false')
      assert.strictEqual(pprofLoads(), 0)

      publish('armed')
      publish('armed')
      assert.strictEqual(pprofLoads(), 1)
    })

    it('logs a native binding that fails to load once, without throwing', () => {
      const { log: ownLog, publish } = loadProfiler()
      const error = new Error('No native binding')
      const pprofLoads = watchLoads(error)

      publish('armed')
      publish('armed')

      assert.strictEqual(pprofLoads(), 1)
      sinon.assert.calledOnceWithExactly(ownLog.error, sinon.match.string, error)
    })
  })

  describe('restart without a shutdown export', () => {
    it('restarts right away when stopping leaves nothing to settle', () => {
      configUpdateChannel.publish({ profiling: { DD_PROFILING_ENABLED: 'true' }, DD_PROFILING_HEAP_ENABLED: true })
      const changed = { profiling: { DD_PROFILING_ENABLED: 'true' }, DD_PROFILING_HEAP_ENABLED: false }
      configUpdateChannel.publish(changed)

      sinon.assert.calledOnce(profilingModule.profiler.stop)
      sinon.assert.calledTwice(profilingModule.profiler.start)
      assert.strictEqual(profilingModule.profiler.start.secondCall.args[0], changed)
      assert.strictEqual(profiler.isStarted(), true)
    })
  })

  describe('running state telemetry', () => {
    it('reports a started profiler', async () => {
      publishConfig('true')
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, true)
    })

    it('reports a stopped profiler', async () => {
      publishConfig('true')
      await flushReports()
      telemetry.updateProfilerEnabled.resetHistory()

      publishConfig('false')
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, false)
    })

    it('reports a profiler started by the SSI heuristics only once they start it', async () => {
      publishConfig('auto')
      await flushReports()
      sinon.assert.notCalled(telemetry.updateProfilerEnabled)

      ssiHeuristics.triggeredCallback()
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, true)
    })

    it('reports a profiler that fails to start as stopped', async () => {
      profilingModule.profiler.start.returns(false)

      publishConfig('true')
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, false)
    })

    it('reports a profiler whose start throws as stopped', async () => {
      profilingModule.profiler.start.throws(new Error('No native binding'))

      publishConfig('true')
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, false)
    })

    it('reports a profiler that stopped itself', async () => {
      publishConfig('true')
      await flushReports()
      telemetry.updateProfilerEnabled.resetHistory()

      setEnabled(false)
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, false)
    })

    it('reports a restart without a shutdown export once, as running', async () => {
      configUpdateChannel.publish({ profiling: { DD_PROFILING_ENABLED: 'true' }, DD_PROFILING_HEAP_ENABLED: true })
      await flushReports()
      telemetry.updateProfilerEnabled.resetHistory()

      configUpdateChannel.publish({ profiling: { DD_PROFILING_ENABLED: 'true' }, DD_PROFILING_HEAP_ENABLED: false })
      await flushReports()

      sinon.assert.calledOnceWithExactly(telemetry.updateProfilerEnabled, true)
    })
  })

  describe('running profile types', () => {
    it('reports the types the profiling layer runs', () => {
      publishConfig('true')
      profilingModule.profiler.getRunningTypes.returns(['wall', 'cpu', 'space'])

      assert.deepStrictEqual(profiler.getRunningProfileTypes(), ['wall', 'cpu', 'space'])
    })
  })

  describe('start/stop/label passthroughs', () => {
    it('start attempts a profiler start and returns its result', () => {
      const config = { profiling: { DD_PROFILING_ENABLED: 'true' } }

      const result = profiler.start(config)

      assert.strictEqual(result, true)
      sinon.assert.calledOnceWithExactly(profilingModule.profiler.start, config)
    })

    it('stop delegates to a loaded profiling layer', () => {
      profiler.start({})

      profiler.stop()

      sinon.assert.calledOnce(profilingModule.profiler.stop)
    })

    it('setCustomLabelKeys delegates to the profiling layer', () => {
      profiler.setCustomLabelKeys(['foo'])

      sinon.assert.calledOnceWithExactly(profilingModule.profiler.setCustomLabelKeys, ['foo'])
    })

    it('runWithLabels delegates to the profiling layer', () => {
      const fn = () => 'result'

      const result = profiler.runWithLabels({ foo: 'bar' }, fn)

      assert.strictEqual(result, 'result')
      sinon.assert.calledOnceWithExactly(profilingModule.profiler.runWithLabels, { foo: 'bar' }, fn)
    })
  })
})
