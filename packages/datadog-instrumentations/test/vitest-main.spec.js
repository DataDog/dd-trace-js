'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const proxyquire = require('proxyquire').noPreserveCache()

const { createEfdRetryPolicy } = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const testSource = require('../../dd-trace/src/ci-visibility/test-source')
const {
  getProvidedContext,
  getVitestTestProperties,
  libraryConfigurationCh,
  parseProvidedContextValue,
  setProvidedContext,
} = require('../src/vitest-util')

describe('vitest utilities', () => {
  describe('browser-safe provided context', () => {
    it('leaves safe values unchanged', () => {
      const context = { knownTests: ['safe test'] }
      const providedContext = {}
      const ctx = {
        getRootProject () {
          return { _provided: providedContext }
        },
      }

      setProvidedContext(ctx, {
        _ddUndefined: undefined,
        _ddNull: null,
        _ddBoolean: false,
        _ddNumber: 42,
        _ddString: 'safe test',
        _ddContext: context,
      }, 'Could not set provided context.')

      assert.strictEqual(providedContext._ddUndefined, undefined)
      assert.strictEqual(providedContext._ddNull, null)
      assert.strictEqual(providedContext._ddBoolean, false)
      assert.strictEqual(providedContext._ddNumber, 42)
      assert.strictEqual(providedContext._ddString, 'safe test')
      assert.strictEqual(providedContext._ddContext, context)
      assert.strictEqual(parseProvidedContextValue('safe test'), 'safe test')
      assert.strictEqual(parseProvidedContextValue(context), context)
    })

    it('rejects malformed serialized context', () => {
      const providedContext = {}
      const ctx = {
        getRootProject () {
          return { _provided: providedContext }
        },
      }

      setProvidedContext(ctx, {
        _ddTestPropertiesByFilepath: { knownTests: ['test containing </script>'] },
      }, 'Could not set provided context.')

      assert.strictEqual(parseProvidedContextValue(providedContext._ddTestPropertiesByFilepath.slice(0, -1)), undefined)
    })

    it('escapes every Datadog-provided value without changing user context', () => {
      const providedContext = {}
      const userContext = { testName: '</script>' }
      const testCommand = 'vitest --testNamePattern=</script>'
      const ctx = {
        getRootProject () {
          return { _provided: providedContext }
        },
      }

      setProvidedContext(ctx, {
        _ddIsKnownTestsEnabled: true,
        _ddTestCommand: testCommand,
        userContext,
      }, 'Could not set provided context.')

      assert.strictEqual(providedContext._ddIsKnownTestsEnabled, true)
      assert.ok(!providedContext._ddTestCommand.includes('<'))
      assert.strictEqual(parseProvidedContextValue(providedContext._ddTestCommand), testCommand)
      assert.strictEqual(providedContext.userContext, userContext)
    })

    it('restores every Datadog-provided value for workers', () => {
      const providedContext = {}
      const testCommand = 'vitest --testNamePattern=</script>'
      const testPropertiesByFilepath = {
        'test.mjs': { knownTests: ['test containing </ScRiPt> and <markup>'] },
      }
      const ctx = {
        getRootProject () {
          return { _provided: providedContext }
        },
      }
      const previousWorker = globalThis.__vitest_worker__

      setProvidedContext(ctx, {
        _ddTestCommand: testCommand,
        _ddTestPropertiesByFilepath: testPropertiesByFilepath,
      }, 'Could not set provided context.')
      globalThis.__vitest_worker__ = { providedContext }

      try {
        assert.ok(!providedContext._ddTestCommand.includes('<'))
        assert.ok(!providedContext._ddTestPropertiesByFilepath.includes('<'))

        const restoredContext = getProvidedContext()

        assert.strictEqual(restoredContext.testCommand, testCommand)
        assert.deepStrictEqual(restoredContext.testPropertiesByFilepath, testPropertiesByFilepath)
      } finally {
        if (previousWorker === undefined) {
          delete globalThis.__vitest_worker__
        } else {
          globalThis.__vitest_worker__ = previousWorker
        }
      }
    })
  })
})

describe('vitest main instrumentation', () => {
  for (const method of ['startVitest', 'createVitest']) {
    for (const legacy of [false, true]) {
      for (const active of [false, true]) {
        const state = active ? 'active' : 'inactive'
        const signature = legacy ? 'legacy' : 'current'
        it(`preserves ${state} ${method} browser overrides (${signature})`, () => {
          const hooks = []
          const starts = []
          proxyquire('../src/vitest-main', {
            './helpers/instrument': {
              ...require('../src/helpers/instrument'),
              addHook (target, hook) { hooks.push({ target, hook }) },
            },
            './vitest-util': {
              ...require('../src/vitest-util'),
              testSessionStartCh: {
                hasSubscribers: active,
                publish (payload) { starts.push(payload) },
              },
            },
          })
          const api = {
            startVitest (...args) { return args },
            createVitest (...args) { return args },
          }
          const hook = hooks.find(({ target }) => target.filePattern === 'dist/chunks/cli-api.*').hook
          hook(api, legacy ? '3.2.6' : '5.0.1')

          // Repeated calls must still inject into active sessions after the start event was published.
          for (let call = 0; call < 2; call++) {
            const overrides = active ? { plugins: [] } : Object.freeze({ plugins: Object.freeze([]) })
            const args = legacy ? ['test', {}] : [{}]
            if (method === 'startVitest') args.splice(legacy ? 1 : 0, 0, [])
            args.push(overrides)
            const result = api[method](...args)
            assert.strictEqual(result[result.length - 1], overrides)
            assert.strictEqual(overrides.plugins.length, active ? 1 : 0)
            if (active) assert.strictEqual(overrides.plugins[0].name, 'datadog:vitest-browser-setup-file')
          }
          for (const descriptor of [
            { get: () => undefined },
            { value: undefined, writable: false },
            { value: null, writable: false },
          ]) {
            for (const inherited of [false, true]) {
              const readOnly = Object.defineProperty({}, 'plugins', { ...descriptor, enumerable: true })
              const overrides = inherited ? Object.create(readOnly) : readOnly
              const args = legacy ? ['test', {}] : [{}]
              if (method === 'startVitest') args.splice(legacy ? 1 : 0, 0, [])
              args.push(overrides)
              const result = api[method](...args)
              const supplied = result[result.length - 1]
              if (active) {
                assert.notStrictEqual(supplied, overrides)
                assert.strictEqual(supplied.plugins.length, 1)
                assert.strictEqual(supplied.plugins[0].name, 'datadog:vitest-browser-setup-file')
              } else {
                assert.strictEqual(supplied, overrides)
              }
              assert.strictEqual(overrides.plugins, 'value' in descriptor ? descriptor.value : undefined)
            }
          }
          assert.strictEqual(starts.length, active ? 1 : 0)
        })
      }
    }
  }

  for (const method of ['start', 'reportCoverage']) {
    it(`preserves ${method} results and synchronous errors without subscribers`, () => {
      const hooks = []
      proxyquire('../src/vitest-main', {
        './helpers/instrument': {
          ...require('../src/helpers/instrument'),
          addHook (target, hook) { hooks.push({ target, hook }) },
        },
        './vitest-util': {
          ...require('../src/vitest-util'),
          testSessionFinishCh: { hasSubscribers: false },
        },
      })
      let result
      class Vitest {
        /** @param {string} argument */
        start (argument) {
          assert.strictEqual(this, vitest)
          assert.strictEqual(argument, 'argument')
          if (result instanceof Error) throw result
          return result
        }

        /** @param {string} argument */
        reportCoverage (argument) { return this.start(argument) }
        runFiles () {}
      }
      const vitest = new Vitest()
      const hook = hooks.find(({ target }) => target.versions[0] === '>=5.0.0').hook
      hook({ Vitest }, '5.0.1')

      for (result of [undefined, {}, Promise.resolve('result')]) {
        assert.strictEqual(vitest[method]('argument'), result)
      }
      result = new Error('synchronous failure')
      assert.throws(() => vitest[method]('argument'), result)
    })
  }

  const scenarios = [
    { name: 'collected', tasks: [{ mode: 'run' }] },
    { name: 'result without state', tasks: [{ mode: 'run', result: {} }] },
    { name: 'queued', tasks: [{ mode: 'run', result: { state: 'queued' } }] },
    { name: 'running', tasks: [{ mode: 'run', result: { state: 'run' } }] },
    { name: 'skipped result', tasks: [{ mode: 'run', result: { state: 'skip' } }] },
    { name: 'todo result', tasks: [{ mode: 'run', result: { state: 'todo' } }] },
    { name: 'skipped mode', tasks: [{ mode: 'skip' }] },
    { name: 'todo mode', tasks: [{ mode: 'todo' }] },
    { name: 'passed', tasks: [{ mode: 'run', result: { state: 'pass' } }], status: 'pass' },
    { name: 'failed', tasks: [{ mode: 'run', result: { state: 'fail' } }], status: 'fail' },
    {
      name: 'mixed collected and passed',
      tasks: [{ mode: 'run' }, { mode: 'run', result: { state: 'pass' } }],
      status: 'pass',
    },
  ]
  for (const { name, tasks, status = 'skip' } of scenarios) {
    it(`reports ${name} tasks as ${status}`, async () => {
      const hooks = []
      const finishes = []
      const testSessionFinishCh = { hasSubscribers: true }
      proxyquire('../src/vitest-main', {
        './helpers/instrument': {
          ...require('../src/helpers/instrument'),
          addHook (target, hook) { hooks.push({ target, hook }) },
        },
        './helpers/channel': {
          getChannelPromise (channel, payload) {
            if (channel === testSessionFinishCh) finishes.push(payload)
            return Promise.resolve()
          },
        },
        './vitest-util': {
          ...require('../src/vitest-util'),
          testSessionFinishCh,
        },
      })
      class Vitest {
        config = { passWithNoTests: false }
        state = {
          pathsSet: new Set(['/repo/test.mjs']),
          getFailedFilepaths: () => status === 'fail' ? ['/repo/test.mjs'] : [],
          getFiles: () => [{ type: 'suite', tasks: tasks.map(task => ({ type: 'test', ...task })) }],
          getCountOfFailedTests: () => status === 'fail' ? 1 : 0,
          getUnhandledErrors: () => [],
        }

        start () { return Promise.resolve() }
        close () { return undefined }
        exit () { return undefined }
        reportCoverage () { return undefined }
        runFiles () { return undefined }
      }
      const hook = hooks.find(({ target }) => target.filePattern === 'dist/chunks/cli-api.*').hook
      hook({ Vitest, startVitest () { return undefined } })
      const vitest = new Vitest()

      await vitest.start()
      await vitest.close()

      assert.strictEqual(finishes.length, 1)
      assert.strictEqual(finishes[0].status, status)
      assert.strictEqual(finishes[0].testSessionEmptyReason, status === 'skip' ? 'all_tests_skipped' : undefined)
      if (status === 'fail') {
        assert.strictEqual(finishes[0].error.message, 'Test suites failed: 1.')
      } else {
        assert.strictEqual(finishes[0].error, undefined)
      }
    })
  }

  for (const { name, cachedSpecs, expectedReason, skipAssignedSuite, passWithNoTests = true } of [
    {
      name: 'empty sharded runs with cached specifications',
      cachedSpecs: new Map([['/repo/test.mjs', {}]]),
      expectedReason: 'zero_test_shard',
    },
    {
      name: 'empty sharded runs with cached specifications and passWithNoTests disabled',
      cachedSpecs: new Map([['/repo/test.mjs', {}]]),
      passWithNoTests: false,
    },
    {
      name: 'sharded runs with every assigned suite skipped by TIA',
      cachedSpecs: new Map([[__filename, {}]]),
      expectedReason: 'all_tests_skipped',
      skipAssignedSuite: true,
    },
    {
      name: 'sharded runs with no candidate specifications',
      cachedSpecs: new Map(),
      expectedReason: 'zero_tests',
    },
  ]) {
    it(`reports ${name} correctly`, async () => {
      const hooks = []
      const finishes = []
      const testSessionFinishCh = { hasSubscribers: true }
      proxyquire('../src/vitest-main', {
        './helpers/instrument': {
          ...require('../src/helpers/instrument'),
          addHook (target, hook) { hooks.push({ target, hook }) },
        },
        './helpers/channel': {
          getChannelPromise (channel, payload) {
            if (channel === testSessionFinishCh) finishes.push(payload)
            if (channel.name === 'ci:vitest:test-suite:skippable') {
              return Promise.resolve({ skippableSuites: [path.relative(process.cwd(), __filename)] })
            }
            if (channel === libraryConfigurationCh) {
              return Promise.resolve({ libraryConfig: { isItrEnabled: true, isSuitesSkippingEnabled: true } })
            }
            return Promise.resolve()
          },
        },
        './vitest-util': {
          ...require('../src/vitest-util'),
          testSessionFinishCh,
          testSessionConfigurationCh: { hasSubscribers: false },
        },
      })
      class Vitest {
        config = { passWithNoTests, shard: { index: 2, count: 2 } }
        specifications = { _cachedSpecs: cachedSpecs }
        state = {
          pathsSet: new Set(),
          getFailedFilepaths: () => [],
          getFiles: () => [],
          getCountOfFailedTests: () => 0,
          getUnhandledErrors: () => [],
        }

        start () { return Promise.resolve() }
        close () { return undefined }
        exit () { return undefined }
        reportCoverage () { return undefined }
        /** @param {string[]} specifications */
        runFiles (specifications) { assert.deepStrictEqual(specifications, []) }
      }
      const hook = hooks.find(({ target }) => target.filePattern === 'dist/chunks/cli-api.*').hook
      hook({ Vitest, startVitest () { return undefined } }, '5.1.1')
      const vitest = new Vitest()

      await vitest.start()
      if (skipAssignedSuite) await vitest.runFiles([__filename])
      await vitest.close()

      assert.strictEqual(finishes.length, 1)
      assert.strictEqual(finishes[0].status, passWithNoTests ? 'skip' : 'fail')
      assert.strictEqual(finishes[0].testSessionEmptyReason, expectedReason)
      assert.strictEqual(finishes[0].error?.message, passWithNoTests ? undefined : 'No test files were found.')
    })
  }

  for (const method of ['start', 'runFiles']) {
    for (const reason of [null, undefined, false, 0, '', 'startup failure', new Error('startup failure')]) {
      it(`preserves ${method} rejection ${String(reason) || 'empty string'} and reports a failed session`, async () => {
        const hooks = []
        const finishes = []
        const testSessionFinishCh = { hasSubscribers: true }
        proxyquire('../src/vitest-main', {
          './helpers/instrument': {
            ...require('../src/helpers/instrument'),
            addHook (target, hook) { hooks.push({ target, hook }) },
          },
          './helpers/channel': {
            getChannelPromise (channel, payload) {
              if (channel === testSessionFinishCh) finishes.push(payload)
              return Promise.resolve({ libraryConfig: {} })
            },
          },
          './vitest-util': {
            ...require('../src/vitest-util'),
            testSessionFinishCh,
            testSessionConfigurationCh: { hasSubscribers: false },
          },
        })
        class Vitest {
          config = { passWithNoTests: true }
          state = {
            pathsSet: new Set(),
            getFailedFilepaths: () => [],
            getFiles: () => [],
            getCountOfFailedTests: () => 0,
            getUnhandledErrors: () => [],
          }

          start () {
            // A framework or user hook can reject with any JavaScript value.
            return Promise.reject(reason)
          }

          runFiles () {
            return Promise.reject(reason)
          }

          close () {}
          exit () {}
          reportCoverage () {}
          getRootProject () { return { _provided: {} } }
        }
        const hook = hooks.find(({ target }) => target.versions[0] === '>=5.0.0').hook
        hook({ Vitest }, '5.0.1')
        const vitest = new Vitest()

        await assert.rejects(vitest[method]([]), error => {
          assert.strictEqual(error, reason)
          return true
        })
        await vitest.close()

        assert.strictEqual(finishes.length, 1)
        assert.strictEqual(finishes[0].status, 'fail')
        assert.strictEqual(finishes[0].testSessionEmptyReason, undefined)
        assert.strictEqual(finishes[0].error, reason)
      })
    }
  }

  it('keeps no-worker capabilities active and handles EFD admission boundaries', async () => {
    const hooks = []
    const libraryConfigurationRequests = []
    const libraryConfigurationCh = {}
    const knownTestsCh = {}
    const noWorkerInitStates = []
    const providedContexts = []
    const testSessionFinishPayloads = []
    const testSuiteFinishPayloads = []
    let reserveEarlyFlakeDetectionSuite
    let shouldUseNoWorkerInit = false
    const testSuiteFinishCh = {
      hasSubscribers: true,
    }
    const testSessionFinishCh = {
      hasSubscribers: true,
    }
    const testSessionConfigurationCh = {
      hasSubscribers: false,
    }
    const channel = {
      hasSubscribers: false,
      publish () {},
      runStores (store, callback) {
        store.currentStore = {}
        callback()
      },
    }
    const realInstrument = require('../src/helpers/instrument')
    const realNoWorkerInit = require('../src/vitest-main-no-worker-init')
    const realVitestUtil = require('../src/vitest-util')

    proxyquire('../src/vitest-main', {
      './helpers/channel': {
        getChannelPromise (currentChannel, data) {
          if (currentChannel === libraryConfigurationCh) {
            libraryConfigurationRequests.push(data)
            return Promise.resolve({
              libraryConfig: {
                earlyFlakeDetectionFaultyThreshold: 1,
                earlyFlakeDetectionRetryPolicy: {
                  durationRetryCounts: [
                    { durationLimitMs: 5000, retryCount: 2 },
                  ],
                  schedulingRetryCount: 2,
                },
                isEarlyFlakeDetectionEnabled: true,
                isKnownTestsEnabled: true,
              },
            })
          }
          if (currentChannel === knownTestsCh) {
            return Promise.resolve({ knownTests: { vitest: {} } })
          }
          if (currentChannel === testSuiteFinishCh) {
            testSuiteFinishPayloads.push(data)
          }
          if (currentChannel === testSessionFinishCh) {
            testSessionFinishPayloads.push(data)
          }
          return Promise.resolve()
        },
      },
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) {
          hooks.push({ hook, target })
        },
      },
      './vitest-main-no-worker-init': {
        ...realNoWorkerInit,
        configure (_ctx, _frameworkVersion, _testSpecifications, _setupData, options) {
          reserveEarlyFlakeDetectionSuite = options.reserveEarlyFlakeDetectionSuite
          noWorkerInitStates.push(options.state)
        },
        deactivate () {},
        isSupportedVersion () {
          return true
        },
        shouldUse () {
          return shouldUseNoWorkerInit
        },
      },
      './vitest-util': {
        ...realVitestUtil,
        codeCoverageReportCh: channel,
        findExportByName (vitestPackage, exportName) {
          for (const [key, value] of Object.entries(vitestPackage)) {
            if (value?.name === exportName) return { key, value }
          }
        },
        getWorkspaceProject () {
          return {
            getProvidedContext () {
              return {}
            },
          }
        },
        isEarlyFlakeDetectionFaultyCh: channel,
        knownTestsCh,
        libraryConfigurationCh,
        modifiedFilesCh: channel,
        setProvidedContext (_ctx, providedContext) {
          providedContexts.push(providedContext)
        },
        testManagementTestsCh: channel,
        testSessionConfigurationCh,
        testSessionFinishCh,
        testSuiteFinishCh,
      },
    })

    class BaseSequencer {
      async sort (specifications) {
        return specifications
      }
    }
    const sequencerHook = hooks.find(({ target }) => target.filePattern === 'dist/chunks/coverage.*').hook
    sequencerHook({ BaseSequencer }, '4.1.10')

    const ctx = {
      close () {},
      config: { passWithNoTests: false, shard: { index: 2, count: 2 } },
      exit () {},
      getTestFilepaths () {
        return []
      },
      state: {
        getFiles: () => [],
        getCountOfFailedTests: () => 0,
        getUnhandledErrors: () => [],
        getFailedFilepaths () {
          return []
        },
        pathsSet: new Set(),
      },
    }
    const sequencer = new BaseSequencer()
    sequencer.ctx = ctx
    await sequencer.sort([{ filepath: '/repo/browser.mjs', pool: 'browser' }])

    assert.strictEqual(reserveEarlyFlakeDetectionSuite('/repo/shared.mjs', false), true)
    assert.strictEqual(reserveEarlyFlakeDetectionSuite('/repo/shared.mjs', true), true)
    assert.strictEqual(reserveEarlyFlakeDetectionSuite('/repo/second.mjs', true), false)
    assert.strictEqual(reserveEarlyFlakeDetectionSuite('/repo/shared.mjs', false), false)

    class Typechecker {
      async prepareResults () {
        return {
          files: [{ filepath: '/repo/typecheck.ts', result: { state: 'pass' }, tasks: [] }],
        }
      }
    }
    const typecheckerHook = hooks.find(({ target }) => target.versions[0] === '>=4.0.0').hook
    typecheckerHook({ Typechecker }, '4.1.10')

    const typechecker = new Typechecker()
    typechecker.ctx = ctx
    await typechecker.prepareResults()
    assert.strictEqual(testSuiteFinishPayloads.length, 1)
    assert.strictEqual(testSuiteFinishPayloads[0].deferFlush, true)

    const typecheckFiles = [
      { filepath: '/repo/first-typecheck.ts', result: { state: 'pass' }, tasks: [] },
      { filepath: '/repo/second-typecheck.ts', result: { state: 'pass' }, tasks: [] },
    ]
    class TypecheckPoolWorker {
      constructor () {
        this.project = {
          typechecker: {
            getResult () {
              return { files: typecheckFiles }
            },
          },
          vitest: ctx,
        }
      }

      send () {}

      on (event, callback) {
        this[event] = callback
      }
    }
    class ForksPoolWorker {
      constructor () {
        this.env = { VITEST: 'true' }
      }

      start () {
        return this.env
      }

      on () { /* empty */ }
    }
    class ThreadsPoolWorker extends ForksPoolWorker {}
    const vitestV5IndexHook = hooks.find(({ target }) =>
      target.filePattern === 'dist/chunks/index.*' && target.versions[0] === '>=5.0.0'
    ).hook
    vitestV5IndexHook({ ForksPoolWorker, ThreadsPoolWorker, TypecheckPoolWorker }, '5.0.4')

    const forksPoolWorker = new ForksPoolWorker()
    assert.strictEqual(forksPoolWorker.start().DD_VITEST_WORKER, '1')
    const threadsPoolWorker = new ThreadsPoolWorker()
    assert.strictEqual(threadsPoolWorker.start().DD_VITEST_WORKER, '1')

    const typecheckPoolWorker = new TypecheckPoolWorker()
    typecheckPoolWorker.on('message', () => {})
    for (const file of typecheckFiles) {
      typecheckPoolWorker.send({ type: 'run', context: { files: [{ filepath: file.filepath }] } })
      await typecheckPoolWorker.message({ type: 'testfileFinished' })
    }
    assert.strictEqual(testSuiteFinishPayloads.length, 3)

    const customPoolTypechecker = new Typechecker()
    customPoolTypechecker.ctx = {
      ...ctx,
      config: { pool: './custom-pool.mjs' },
    }
    await customPoolTypechecker.prepareResults()
    const customPoolAdmissionContexts = providedContexts.filter(context => '_ddIsEfdSuiteAdmissionEnabled' in context)
    assert.strictEqual(
      customPoolAdmissionContexts[customPoolAdmissionContexts.length - 1]._ddIsEfdSuiteAdmissionEnabled,
      false
    )

    await sequencer.sort([[
      { config: { pool: 'forks' } },
      { filepath: '/repo/vm.mjs', pool: 'vmThreads' },
    ]])
    const vmAdmissionContexts = providedContexts.filter(context => '_ddIsEfdSuiteAdmissionEnabled' in context)
    assert.strictEqual(vmAdmissionContexts[vmAdmissionContexts.length - 1]._ddIsEfdSuiteAdmissionEnabled, false)

    await sequencer.sort([[
      { config: { pool: 'forks' } },
      { filepath: '/repo/typecheck.ts', pool: 'typescript' },
    ]])

    await sequencer.sort([[
      { config: { pool: 'forks' } },
      { filepath: '/repo/custom.mjs', pool: './custom-pool.mjs' },
    ]])

    shouldUseNoWorkerInit = true
    await sequencer.sort([[
      { config: { pool: 'forks' } },
      { filepath: '/repo/no-worker.mjs', pool: 'threads' },
    ]])
    assert.strictEqual(noWorkerInitStates[noWorkerInitStates.length - 1].isEfdSuiteAdmissionEnabled, false)

    class Vitest {
      /** @param {object[]} testSpecifications test specifications */
      async runFiles (testSpecifications) {
        return testSpecifications
      }
    }
    const cliApiHook = hooks.find(({ target }) => target.filePattern === 'dist/chunks/cli-api.*').hook
    cliApiHook({ async startVitest () {}, Vitest }, '4.1.10')
    await Vitest.prototype.runFiles.call(ctx, [[
      { config: { pool: 'forks' } },
      { filepath: '/repo/no-worker.mjs', pool: 'threads' },
    ]])

    class TinyPool {
      /** @param {{ env: Record<string, string>, filename: string }} options worker pool options */
      constructor (options) {
        this.options = options
      }
    }
    const tinyPoolHook = hooks.find(({ target }) => target.name === 'tinypool').hook
    const DatadogTinyPool = tinyPoolHook(TinyPool)
    const pool = new DatadogTinyPool({
      env: {
        NODE_OPTIONS: '--require dd-trace/ci/init --conditions "custom condition"',
        VITEST: 'true',
      },
      filename: '/repo/node_modules/vitest/dist/worker.js',
    })
    assert.strictEqual(pool.options.env.NODE_OPTIONS, '--conditions "custom condition"')
    assert.strictEqual(pool.options.env.DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE, '1')
    assert.strictEqual(pool.options.env.DD_VITEST_WORKER, '1')

    assert.deepStrictEqual(
      libraryConfigurationRequests.map(request => request.isVitestNoWorkerInitActive),
      [true, true, false, true, true, true, true]
    )
    const efdAdmissionContexts = providedContexts.filter(context => '_ddIsEfdSuiteAdmissionEnabled' in context)
    assert.ok(efdAdmissionContexts.some(context => context._ddIsEfdSuiteAdmissionEnabled === true))
    assert.strictEqual(efdAdmissionContexts[efdAdmissionContexts.length - 1]._ddIsEfdSuiteAdmissionEnabled, false)

    await sequencer.sort([])
    await ctx.close()
    assert.strictEqual(testSessionFinishPayloads.length, 1)
    assert.strictEqual(testSessionFinishPayloads[0].status, 'fail')
    assert.strictEqual(testSessionFinishPayloads[0].testSessionEmptyReason, undefined)
    assert.match(testSessionFinishPayloads[0].error.message, /No test files were found/)
  })

  describe('VM pool support (>=4.0.0)', () => {
    function createVitestMainHarness (options = {}) {
      const {
        hasSubscribers = true,
        libraryConfig = {},
        shouldUseNoWorkerInit = false,
        useRealNoWorkerInit = false,
        useRealShouldUse = false,
      } = options
      const hooks = []
      const configureCalls = []
      const deactivateCalls = []
      const libraryConfigurationRequests = []
      const modifiedFilesRequests = []
      const testSessionFinishPayloads = []
      const testStartPayloads = []
      const testSuiteStartPayloads = []
      const testSuiteFinishPayloads = []
      const warnCalls = []
      const providedContexts = new WeakMap()
      const realLog = require('../../dd-trace/src/log')
      const realVitestUtil = require('../src/vitest-util')
      const logMock = {
        ...realLog,
        warn (...args) {
          warnCalls.push(args)
        },
      }
      const noopChannel = { hasSubscribers: false, publish () {}, runStores () {} }
      const createChannel = (records, buildResponse) => ({
        hasSubscribers,
        publish (payload) {
          records?.push(payload)
          if (payload.onDone) payload.onDone(buildResponse ? buildResponse(payload) : {})
        },
        runStores (payload, fn) {
          records?.push(payload)
          payload.currentStore = {}
          return fn()
        },
      })

      const vitestUtilMock = {
        ...realVitestUtil,
        codeCoverageReportCh: noopChannel,
        findExportByName (vitestPackage, exportName) {
          for (const [key, value] of Object.entries(vitestPackage)) {
            if (value?.name === exportName) return { key, value }
          }
        },
        getWorkspaceProject (ctx) {
          return {
            config: ctx?.config,
            getProvidedContext () {
              return providedContexts.get(ctx) || {}
            },
          }
        },
        knownTestsCh: createChannel(undefined, () => ({ knownTests: options.knownTests })),
        libraryConfigurationCh: createChannel(libraryConfigurationRequests, () => ({
          libraryConfig: typeof libraryConfig === 'function' ? libraryConfig() : libraryConfig,
          requestErrorTags: {},
        })),
        modifiedFilesCh: createChannel(modifiedFilesRequests, () => ({
          err: options.diffError,
          modifiedFiles: options.modifiedFiles,
        })),
        setProvidedContext (ctx, values) {
          const provided = providedContexts.get(ctx) || {}
          realVitestUtil.setProvidedContext({ getRootProject: () => ({ _provided: provided }) }, values)
          providedContexts.set(ctx, provided)
        },
        testErrorCh: noopChannel,
        testManagementTestsCh: noopChannel,
        testPassCh: noopChannel,
        testSessionConfigurationCh: createChannel(undefined, () => ({
          repositoryRoot: options.repositoryRoot || '/repo',
          testCommand: 'vitest',
          testModuleId: 'module-id',
          testSessionId: 'session-id',
        })),
        testSessionFinishCh: createChannel(testSessionFinishPayloads),
        testSkipCh: noopChannel,
        testStartCh: createChannel(testStartPayloads),
        testSuiteErrorCh: noopChannel,
        testSuiteFinishCh: createChannel(testSuiteFinishPayloads),
        testSuiteStartCh: createChannel(testSuiteStartPayloads),
      }
      const noWorkerInitTarget = proxyquire('../src/vitest-main-no-worker-init', {
        '../../dd-trace/src/log': logMock,
        './vitest-util': vitestUtilMock,
      })
      const shouldUse = useRealShouldUse
        ? noWorkerInitTarget.shouldUse
        : (typeof shouldUseNoWorkerInit === 'function' ? shouldUseNoWorkerInit : () => shouldUseNoWorkerInit)
      const noWorkerInitMock = useRealNoWorkerInit
        ? {
            ...noWorkerInitTarget,
            shouldUse,
          }
        : {
            ...noWorkerInitTarget,
            configure (ctx, frameworkVersion, testSpecifications, setupData, configureOptions) {
              configureCalls.push({ ctx, frameworkVersion, testSpecifications, setupData, options: configureOptions })
            },
            deactivate (ctx) {
              deactivateCalls.push(ctx)
            },
            shouldUse,
          }

      proxyquire('../src/vitest-main', {
        '../../dd-trace/src/ci-visibility/test-source': {
          ...testSource,
          getUnchangedTestTitles: options.getUnchangedTestTitles || testSource.getUnchangedTestTitles,
        },
        './helpers/instrument': {
          addHook (target, hook) {
            hooks.push({ target, hook })
          },
          channel () {
            return noopChannel
          },
        },
        './vitest-main-no-worker-init': noWorkerInitMock,
        './vitest-util': vitestUtilMock,
      })

      const cliApiHook = hooks.find(({ target }) => target.filePattern === 'dist/chunks/cli-api.*').hook
      const typecheckerHook = hooks.find(({ target }) => target.versions[0] === '>=4.0.0').hook
      const tinyPoolHook = hooks.find(({ target }) => target.name === 'tinypool').hook

      function createVitestContext (config = {}, overrides = {}) {
        return {
          close () {},
          config: { passWithNoTests: true, ...config },
          exit () {},
          getTestFilepaths () {
            return []
          },
          reporters: [],
          state: {
            getCountOfFailedTests: () => 0,
            getFailedFilepaths: () => [],
            getFiles: () => [],
            getUnhandledErrors: () => [],
            pathsSet: new Set(['/repo/test.mjs']),
          },
          ...overrides,
        }
      }

      return {
        cliApiHook,
        sequencerHook: hooks.find(({ target }) => target.versions[0] === '>=1.6.0 <2.0.0').hook,
        configureCalls,
        createVitestContext,
        deactivateCalls,
        libraryConfigurationRequests,
        modifiedFilesRequests,
        noWorkerInit: noWorkerInitTarget,
        providedContexts,
        testSessionFinishPayloads,
        testStartPayloads,
        testSuiteFinishPayloads,
        testSuiteStartPayloads,
        tinyPoolHook,
        typecheckerHook,
        warnCalls,
      }
    }

    it('routes VM pools to main-process reporting on vitest >=4.0.0 and ignores <4.0.0', async () => {
      const harness = createVitestMainHarness()
      const VitestOld = class Vitest {
        async runFiles (specs) {
          return specs
        }
      }
      const VitestNew = class Vitest {
        async runFiles (specs) {
          return specs
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest: VitestOld }, '3.9.9')
      harness.cliApiHook({ async startVitest () {}, Vitest: VitestNew }, '4.0.0')

      const vmProject = { config: { name: 'vm', pool: 'vmForks' }, name: 'vm' }
      const forksProject = { config: { name: 'node', pool: 'forks' }, name: 'node' }
      const vmSpec = { moduleId: '/repo/vm.test.mjs', project: vmProject, taskId: 'vm-task-1' }
      const forksSpec = { moduleId: '/repo/node.test.mjs', project: forksProject, taskId: 'node-task-1' }

      const oldForksCtx = harness.createVitestContext({ pool: 'forks' })
      await VitestOld.prototype.runFiles.call(oldForksCtx, [forksSpec])
      assert.strictEqual(harness.warnCalls.length, 0)

      const oldCtx = harness.createVitestContext({ pool: 'vmForks' })
      await VitestOld.prototype.runFiles.call(oldCtx, [vmSpec])
      await VitestOld.prototype.runFiles.call(oldCtx, [vmSpec])
      assert.strictEqual(harness.configureCalls.length, 0)
      assert.strictEqual(harness.libraryConfigurationRequests[1].isVitestNoWorkerInitActive, false)
      assert.strictEqual(harness.warnCalls.length, 1)
      assert.match(harness.warnCalls[0][0], /Vitest vmForks and vmThreads pools are only supported for vitest >=%s/)
      assert.strictEqual(harness.warnCalls[0][1], '4.0.0')
      assert.strictEqual(harness.warnCalls[0][2], '3.9.9')

      const newCtx = harness.createVitestContext({
        env: { NODE_OPTIONS: '--require dd-trace/ci/init --no-warnings' },
        pool: 'forks',
      })
      await VitestNew.prototype.runFiles.call(newCtx, [forksSpec, vmSpec])
      assert.strictEqual(harness.configureCalls.length, 1)
      assert.strictEqual(harness.libraryConfigurationRequests[2].isVitestNoWorkerInitActive, true)
      assert.strictEqual(harness.warnCalls.length, 1)
      assert.deepStrictEqual(harness.configureCalls[0].testSpecifications, [vmSpec])
      assert.strictEqual(newCtx.config.env.NODE_OPTIONS, '--require dd-trace/ci/init --no-warnings')
      assert.ok(!('DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE' in newCtx.config.env))

      const shouldReport = harness.configureCalls[0].options.shouldReportTestModule
      assert.strictEqual(shouldReport({ id: 'vm-task-1', moduleId: '/repo/other.mjs' }), true)
      assert.strictEqual(shouldReport({ moduleId: '/repo/vm.test.mjs', projectName: 'vm' }), true)
      assert.strictEqual(shouldReport({ moduleId: '/repo/dynamic.mjs', pool: 'vmThreads' }), true)
      assert.strictEqual(shouldReport({ moduleId: '/repo/browser.mjs', pool: 'browser' }), true)
      assert.strictEqual(shouldReport({ moduleId: '/repo/node.test.mjs', projectName: 'node', pool: 'forks' }), false)
      assert.strictEqual(shouldReport({ moduleId: '/repo/vm.test.mjs', projectName: 'vm', pool: 'typescript' }), false)
      assert.strictEqual(
        shouldReport({ moduleId: '/repo/vm.test.mjs', projectName: 'vm', meta: { typecheck: true } }),
        false
      )
    })

    it('warns once when rejecting VM pools on vitest <4.0.0 in no-worker-init mode', async () => {
      const previousEnv = process.env.DD_EXPERIMENTAL_TEST_OPT_VITEST_NO_WORKER_INIT
      process.env.DD_EXPERIMENTAL_TEST_OPT_VITEST_NO_WORKER_INIT = 'true'

      try {
        const harness = createVitestMainHarness({ useRealShouldUse: true })
        class Vitest {
          async runFiles (specs) {
            return specs
          }
        }
        harness.cliApiHook({ async startVitest () {}, Vitest }, '3.2.6')

        const vmProject = { config: { name: 'vm', pool: 'vmForks' }, name: 'vm' }
        const vmSpec = { moduleId: '/repo/vm.test.mjs', project: vmProject, taskId: 'vm-task-1' }
        const ctx = harness.createVitestContext({ pool: 'vmForks' })

        await Vitest.prototype.runFiles.call(ctx, [vmSpec])
        assert.strictEqual(harness.configureCalls.length, 0)
        assert.strictEqual(harness.libraryConfigurationRequests[0].isVitestNoWorkerInitActive, false)
        assert.strictEqual(harness.warnCalls.length, 1)
        assert.match(harness.warnCalls[0][0], /Vitest vmForks and vmThreads pools are only supported for vitest >=%s/)
        assert.strictEqual(harness.warnCalls[0][1], '4.0.0')
        assert.strictEqual(harness.warnCalls[0][2], '3.2.6')

        const rootConfigHarness = createVitestMainHarness({ useRealShouldUse: true })
        const isVitestWorkerPool = pool => ['forks', 'threads', 'vmForks', 'vmThreads'].includes(pool)
        assert.strictEqual(
          rootConfigHarness.noWorkerInit.shouldUse(
            { config: { pool: 'vmThreads' } },
            '3.2.6',
            undefined,
            { isVitestWorkerPool }
          ),
          false
        )
        assert.strictEqual(rootConfigHarness.warnCalls.length, 1)
        assert.strictEqual(rootConfigHarness.warnCalls[0][1], '4.0.0')
        assert.strictEqual(rootConfigHarness.warnCalls[0][2], '3.2.6')

        const vitest4Harness = createVitestMainHarness({ useRealShouldUse: true })
        assert.strictEqual(
          vitest4Harness.noWorkerInit.shouldUse(
            { config: { isolate: false, pool: 'vmForks' } },
            '4.0.0',
            undefined,
            { isVitestWorkerPool }
          ),
          true
        )
        assert.strictEqual(vitest4Harness.warnCalls.length, 0)
      } finally {
        if (previousEnv === undefined) delete process.env.DD_EXPERIMENTAL_TEST_OPT_VITEST_NO_WORKER_INIT
        else process.env.DD_EXPERIMENTAL_TEST_OPT_VITEST_NO_WORKER_INIT = previousEnv
      }
    })

    it('strips Datadog preloads per VM pool worker on >=4.0.0 and preserves forks, threads, and <4.0.0', async () => {
      const harness = createVitestMainHarness()
      const makeWorkerClass = () => class PoolWorker {
        constructor (name) {
          this.name = name
          this.env = {
            NODE_OPTIONS: '--no-warnings --import dd-trace/register.js --loader=dd-trace/loader-hook.mjs',
            VITEST: 'true',
          }
          this.execArgv = [
            '--experimental-vm-modules',
            '--import=dd-trace/register.js',
            '--loader',
            'dd-trace/loader-hook.mjs',
            '--loader=custom-loader.mjs',
          ]
        }

        start () {
          return this
        }

        on () {}
      }

      const ForksPoolWorker = makeWorkerClass()
      Object.defineProperty(ForksPoolWorker, 'name', { value: 'ForksPoolWorker' })
      const ThreadsPoolWorker = makeWorkerClass()
      Object.defineProperty(ThreadsPoolWorker, 'name', { value: 'ThreadsPoolWorker' })
      const OldForksPoolWorker = makeWorkerClass()
      Object.defineProperty(OldForksPoolWorker, 'name', { value: 'ForksPoolWorker' })

      harness.cliApiHook({ async startVitest () {}, ForksPoolWorker, ThreadsPoolWorker }, '4.0.0')
      harness.cliApiHook({ async startVitest () {}, ForksPoolWorker: OldForksPoolWorker }, '3.9.9')

      const vmForksWorker = new ForksPoolWorker('vmForks').start()
      assert.strictEqual(vmForksWorker.env.NODE_OPTIONS, '--no-warnings')
      assert.strictEqual(vmForksWorker.env.DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE, '1')
      assert.strictEqual(vmForksWorker.env.DD_VITEST_WORKER, '1')
      assert.deepStrictEqual(vmForksWorker.execArgv, ['--experimental-vm-modules', '--loader=custom-loader.mjs'])

      const vmThreadsWorker = new ThreadsPoolWorker('vmThreads').start()
      assert.strictEqual(vmThreadsWorker.env.NODE_OPTIONS, '--no-warnings')
      assert.strictEqual(vmThreadsWorker.env.DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE, '1')
      assert.deepStrictEqual(vmThreadsWorker.execArgv, ['--experimental-vm-modules', '--loader=custom-loader.mjs'])

      const forksWorker = new ForksPoolWorker('forks').start()
      assert.match(forksWorker.env.NODE_OPTIONS, /dd-trace\/register\.js/)
      assert.ok(!('DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE' in forksWorker.env))
      assert.ok(forksWorker.execArgv.includes('--import=dd-trace/register.js'))

      const threadsWorker = new ThreadsPoolWorker('threads').start()
      assert.match(threadsWorker.env.NODE_OPTIONS, /dd-trace\/register\.js/)
      assert.ok(!('DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE' in threadsWorker.env))

      const oldVmForksWorker = new OldForksPoolWorker('vmForks').start()
      assert.match(oldVmForksWorker.env.NODE_OPTIONS, /dd-trace\/register\.js/)
      assert.ok(!('DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE' in oldVmForksWorker.env))

      const unsubscribedHarness = createVitestMainHarness({ hasSubscribers: false })
      const UnsubscribedForksWorker = makeWorkerClass()
      Object.defineProperty(UnsubscribedForksWorker, 'name', { value: 'ForksPoolWorker' })
      unsubscribedHarness.cliApiHook({ async startVitest () {}, ForksPoolWorker: UnsubscribedForksWorker }, '4.0.0')
      const unsubscribedWorker = new UnsubscribedForksWorker('vmForks').start()
      assert.match(unsubscribedWorker.env.NODE_OPTIONS, /dd-trace\/register\.js/)
      assert.ok(!('DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE' in unsubscribedWorker.env))
    })

    it('restores config env on no-worker fallback and strips Tinypool execArgv when no-worker is active', async () => {
      let useNoWorker = true
      const harness = createVitestMainHarness({ shouldUseNoWorkerInit: () => useNoWorker })
      class Vitest {
        async runFiles (specs) {
          return specs
        }
      }
      class TinyPool {
        constructor (options) {
          this.options = options
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest }, '4.0.0')
      const DatadogTinyPool = harness.tinyPoolHook(TinyPool)

      const originalNodeOptions = '--no-warnings --import dd-trace/register.js'
      const ctx = harness.createVitestContext({
        env: { NODE_OPTIONS: originalNodeOptions },
        pool: 'forks',
      })
      const spec = { moduleId: '/repo/test.mjs', project: { config: { pool: 'forks' } } }

      await Vitest.prototype.runFiles.call(ctx, [spec])
      assert.strictEqual(ctx.config.env.NODE_OPTIONS, '--no-warnings')
      assert.strictEqual(ctx.config.env.DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE, '1')

      const pool = new DatadogTinyPool({
        env: { NODE_OPTIONS: originalNodeOptions, VITEST: 'true' },
        execArgv: ['--import=dd-trace/register.js', '--conditions=test'],
        filename: '/repo/node_modules/vitest/dist/worker.js',
      })
      assert.strictEqual(pool.options.env.NODE_OPTIONS, '--no-warnings')
      assert.deepStrictEqual(pool.options.execArgv, ['--conditions=test'])

      useNoWorker = false
      await Vitest.prototype.runFiles.call(ctx, [spec])
      assert.strictEqual(harness.deactivateCalls.length, 1)
      assert.strictEqual(ctx.config.env.NODE_OPTIONS, originalNodeOptions)
      assert.ok(!('DD_TEST_OPT_VITEST_NO_WORKER_INIT_ACTIVE' in ctx.config.env))
    })

    it('scopes main-process reporter and TIA-disabled state per Vitest context', async () => {
      const harness = createVitestMainHarness()
      class Vitest {
        async runFiles (specs) {
          return specs
        }
      }
      class Typechecker {
        async prepareResults () {
          return { files: [{ filepath: '/repo/types.test-d.ts', result: { state: 'pass' }, tasks: [] }] }
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest }, '4.0.0')
      harness.typecheckerHook({ Typechecker }, '4.0.0')

      const vmCtx = harness.createVitestContext({ pool: 'vmForks' })
      const forksCtx = harness.createVitestContext({ pool: 'forks' })
      await Vitest.prototype.runFiles.call(vmCtx, [
        { moduleId: '/repo/vm.test.mjs', project: { config: { pool: 'vmForks' } } },
      ])
      await Vitest.prototype.runFiles.call(forksCtx, [
        { moduleId: '/repo/node.test.mjs', project: { config: { pool: 'forks' } } },
      ])

      const typechecker = new Typechecker()
      typechecker.ctx = forksCtx
      await typechecker.prepareResults()
      assert.strictEqual(harness.testSuiteStartPayloads[0].disableTestImpactAnalysis, false)

      await vmCtx.close()
      await forksCtx.close()
      assert.strictEqual(harness.testSessionFinishPayloads[0].isVitestNoWorkerInitActive, true)
      assert.strictEqual(harness.testSessionFinishPayloads[1].isVitestNoWorkerInitActive, false)
    })

    it('reports per-test impact for typecheck tasks, falling back when a declaration is unknown', async () => {
      const inspected = []
      const harness = createVitestMainHarness({
        libraryConfig: { isImpactedTestsEnabled: true },
        modifiedFiles: { 'types.test-d.ts': [4], 'other.ts': [1] },
        getUnchangedTestTitles (file, lines, includeRows) {
          inspected.push([file, lines, includeRows])
          return { 7: 'unchanged', 8: { prefix: 'row ', start: 3, open: 16 }, changed: ['changed', 'row 3'] }
        },
      })
      class Typechecker {
        async prepareResults () {
          return {
            files: [{
              filepath: '/repo/types.test-d.ts',
              tasks: [
                { type: 'test', name: 'changed', location: { line: 3 } },
                { type: 'test', name: 'unchanged', location: { line: 7 } },
                { type: 'test', name: 'shifted', location: { line: 7 } },
                { type: 'test', name: 'row 1', location: { line: 8, column: 3 } },
                { type: 'test', name: 'row 2', location: { line: 8, column: 16 } },
                { type: 'test', name: 'row 3', location: { line: 8, column: 3 } },
                { type: 'test', name: 'other 1', location: { line: 8, column: 3 } },
                { type: 'test', name: 'row 4', location: { line: 8, column: 2 } },
                { type: 'test', name: 'row 5', location: { line: 8, column: 17 } },
                { type: 'test', name: 'row 6', each: true, location: { line: 8, column: 17 } },
                { type: 'test', name: 'row 7', each: true, location: { line: 8, column: 18 } },
                { type: 'test', name: 'row 8', location: { line: 8 } },
                { type: 'test', name: 'unknown declaration', location: { line: 10 } },
                { type: 'test', name: 'missing location' },
              ],
            }, {
              filepath: '/repo/untouched.test-d.ts',
              tasks: [{ type: 'test', name: 'unchanged file' }],
            }],
          }
        }
      }
      harness.typecheckerHook({ Typechecker }, '4.0.0')
      const typechecker = new Typechecker()
      typechecker.ctx = harness.createVitestContext()
      await typechecker.prepareResults()

      const [request] = harness.modifiedFilesRequests
      assert.deepStrictEqual(request.candidateFiles, ['types.test-d.ts', 'untouched.test-d.ts'])
      assert.deepStrictEqual(inspected, [['/repo/types.test-d.ts', [4], true]])
      assert.deepStrictEqual(harness.testStartPayloads.map(({ testName, isModified }) => [testName, isModified]), [
        ['changed', true],
        ['unchanged', false],
        ['shifted', true],
        ['row 1', false],
        ['row 2', false],
        ['row 3', true],
        ['other 1', true],
        ['row 4', true],
        ['row 5', true],
        ['row 6', false],
        ['row 7', true],
        ['row 8', true],
        ['unknown declaration', true],
        ['missing location', true],
        ['unchanged file', false],
      ])
    })

    it('refreshes browser EFD scheduling and reported impact on same-spec watch reruns', async () => {
      const repositoryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-vitest-watch-')))
      const suite = 'watch.test.mjs'
      const filepath = path.join(repositoryRoot, suite)
      // Force Vitest's browser-safe setup context to be a serialized snapshot, not a shared reference.
      const names = ['first', 'second', 'known </script>', 'new']
      const options = {
        repositoryRoot,
        useRealNoWorkerInit: true,
        libraryConfig: {
          isImpactedTestsEnabled: true,
          isKnownTestsEnabled: true,
          isEarlyFlakeDetectionEnabled: true,
          earlyFlakeDetectionRetryPolicy: createEfdRetryPolicy({ '5s': 2 }),
        },
        knownTests: { vitest: { [suite]: names.slice(0, 3) } },
      }
      const harness = createVitestMainHarness(options)
      const project = { config: { browser: { enabled: true } } }
      const specs = [{ moduleId: filepath, pool: 'browser', project }]
      let beforeAllHook
      let provided
      let setup
      const api = Symbol.for('dd-trace.vitest.api')
      const previousApi = globalThis[api]
      class Vitest {
        /** @param {typeof specs} specifications */
        async runFiles (specifications) {
          const [reporter] = this.reporters
          await reporter.onTestRunStart(specifications)
          provided = structuredClone(harness.providedContexts.get(this))
          setup()
          const file = { id: suite, filepath, pool: 'browser' }
          file.tasks = names.map((name, index) => ({
            file,
            name,
            id: name,
            type: 'test',
            location: { line: index + 1, column: 1 },
            meta: {},
            result: { state: 'pass' },
          }))
          await beforeAllHook({}, file)
          reporter.onTestModuleEnd({ id: suite, moduleId: filepath, project, task: file })
          reporter.onTestRunEnd()
          const reports = harness.testStartPayloads.splice(0)
          assert.deepStrictEqual(reports.map(test => test.testName), names)
          assert.deepStrictEqual(reports.filter(test => test.isNew).map(test => test.testName), ['new'])
          return {
            retries: file.tasks.map(task => task.repeats || 0),
            modified: reports.filter(test => test.isModified).map(test => test.testName),
          }
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest }, '3.2.6')
      const vitest = Object.assign(new Vitest(), harness.createVitestContext({ watch: true }))

      /** @param {number} changedLine */
      async function run (changedLine) {
        fs.writeFileSync(filepath, names.map((name, index) =>
          `test('${name}', () => ${index + 1 === changedLine ? 2 : 1})`).join('\n'))
        options.modifiedFiles = changedLine ? { [suite]: [changedLine] } : {}
        await vitest.reporters[0]?.onWatcherRerun([filepath])
        return vitest.runFiles(specs)
      }

      try {
        globalThis[api] = {
          afterEach () {},
          beforeEach () {},
          beforeAll (hook) { beforeAllHook = hook },
          inject: key => provided[key],
        }
        setup = (await import('../../../ci/vitest-no-worker-init-setup.mjs?watch')).setup
        assert.deepStrictEqual(await run(1), { retries: [2, 0, 0, 2], modified: ['first'] })
        assert.deepStrictEqual(await run(2), { retries: [0, 2, 0, 2], modified: ['second'] })
        options.diffError = new Error('Git unavailable')
        assert.deepStrictEqual(await run(1), { retries: [2, 2, 2, 2], modified: names })
        options.diffError = undefined
        assert.deepStrictEqual(await run(0), { retries: [0, 0, 0, 2], modified: [] })
        assert.deepStrictEqual(harness.modifiedFilesRequests.map(request => request.candidateFiles),
          [[suite], [suite], [suite], [suite]])
        assert.strictEqual(harness.libraryConfigurationRequests.length, 1)
        assert.strictEqual(harness.libraryConfigurationRequests[0].disableTestImpactAnalysis, true)
      } finally {
        if (previousApi === undefined) delete globalThis[api]
        else globalThis[api] = previousApi
        fs.rmSync(repositoryRoot, { recursive: true, force: true })
      }
    })

    for (const pool of ['forks', 'threads']) {
      it(`refreshes cached ${pool} impact before dispatch on watch reruns`, async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-vitest-worker-watch-')))
        const suite = 'watch.test.mjs'
        const filepath = path.join(root, suite)
        const options = {
          repositoryRoot: root,
          libraryConfig: { isImpactedTestsEnabled: true },
          diffError: pool === 'threads' ? new Error('Git unavailable') : undefined,
          modifiedFiles: { [suite]: [2] },
        }
        const harness = createVitestMainHarness(options)
        class Vitest {
          async runFiles () {
            const { _ddIsImpactedTestsEnabled, _ddTestPropertiesByFilepath } = harness.providedContexts.get(this)
            if (!_ddIsImpactedTestsEnabled) return []
            const provided = { testPropertiesByFilepath: parseProvidedContextValue(_ddTestPropertiesByFilepath) }
            return ['first', 'second'].filter((name, i) => getVitestTestProperties(
              provided, filepath, name, { name, location: { line: i + 1 } }
            ).isModified)
          }
        }
        harness.cliApiHook({ async startVitest () {}, Vitest }, '4.0.0')
        const vitest = Object.assign(new Vitest(), harness.createVitestContext({ watch: true, pool }))
        const specs = [{ moduleId: filepath, project: { config: { pool } } }]
        try {
          fs.writeFileSync(filepath, 'test("first", fn)\ntest("second", other)')
          assert.deepStrictEqual(await vitest.runFiles(specs), pool === 'threads' ? [] : ['second'])
          options.diffError = undefined
          options.modifiedFiles = { [suite]: [1] }
          assert.deepStrictEqual(await vitest.runFiles(specs), ['first'])
          options.modifiedFiles = { [suite]: [2] }
          assert.deepStrictEqual(await vitest.runFiles(specs), ['second'])
          fs.writeFileSync(filepath, 'test("first", fn)\ntest("second", () => {\n  check()\n})')
          options.modifiedFiles = { [suite]: [3] }
          assert.deepStrictEqual(await vitest.runFiles(specs), ['second'])
          options.modifiedFiles = {}
          assert.deepStrictEqual(await vitest.runFiles(specs), [])
          assert.strictEqual(harness.libraryConfigurationRequests.length, 1)
          assert.deepStrictEqual(harness.modifiedFilesRequests.map(request => request.candidateFiles),
            [[suite], [suite], [suite], [suite], [suite]])
        } finally {
          fs.rmSync(root, { recursive: true, force: true })
        }
      })
    }

    it('refreshes a cached watch diff when only the legacy sequencer is wrapped', async () => {
      const options = {
        libraryConfig: { isImpactedTestsEnabled: true },
        modifiedFiles: { 'node.mjs': [1] },
        getUnchangedTestTitles: (file, lines) => lines[0] === 1 ? { 2: 'second' } : { 1: 'first' },
      }
      const harness = createVitestMainHarness(options)
      const ctx = harness.createVitestContext({ watch: true, pool: 'threads' })
      class BaseSequencer {
        async sort () {
          return harness.providedContexts.get(ctx)._ddTestPropertiesByFilepath['/repo/node.mjs'].unchangedTitles
        }
      }
      harness.sequencerHook({ B: BaseSequencer }, '1.6.0')
      const sequencer = Object.assign(new BaseSequencer(), { ctx })
      const specs = [[{ config: ctx.config }, '/repo/node.mjs']]
      assert.deepStrictEqual(await sequencer.sort(specs), { 2: 'second' })
      options.modifiedFiles = { 'node.mjs': [2] }
      assert.deepStrictEqual(await sequencer.sort(specs), { 1: 'first' })
      assert.strictEqual(harness.modifiedFilesRequests.length, 2)
      assert.strictEqual(harness.libraryConfigurationRequests.length, 1)
    })

    it('enables standard workers and browser setup together after a failed initial watch diff', async () => {
      const options = {
        useRealNoWorkerInit: true,
        libraryConfig: {
          isImpactedTestsEnabled: true,
          isKnownTestsEnabled: true,
          earlyFlakeDetectionFaultyThreshold: 100,
        },
        knownTests: { vitest: { 'node.mjs': ['known'], 'browser.mjs': ['browser'] } },
        diffError: new Error('initial diff failed'),
        getUnchangedTestTitles: () => ({ 1: 'unchanged' }),
      }
      const harness = createVitestMainHarness(options)
      class Vitest {
        /** @param {object[]} specs */
        async runFiles (specs) {
          const [reporter] = this.reporters
          await reporter.onTestRunStart(specs)
          const provided = structuredClone(harness.providedContexts.get(this))
          reporter.onTestRunEnd()
          return provided
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest }, '5.1.2')
      const vitest = Object.assign(new Vitest(), harness.createVitestContext({ watch: true }))
      const specs = [
        { moduleId: '/repo/node.mjs', project: { config: { pool: 'forks' } } },
        { moduleId: '/repo/browser.mjs', pool: 'browser', project: { config: { browser: { enabled: true } } } },
      ]
      const initial = await vitest.runFiles(specs)
      assert.strictEqual(initial._ddIsImpactedTestsEnabled, false)
      options.diffError = undefined
      options.modifiedFiles = { 'node.mjs': [2], 'browser.mjs': [2] }
      await vitest.reporters[0].onWatcherRerun(specs.map(spec => spec.moduleId))
      const updated = await vitest.runFiles(specs)
      assert.strictEqual(updated._ddIsImpactedTestsEnabled, true)
      assert.deepStrictEqual(updated._ddTestPropertiesByFilepath['/repo/node.mjs'].unchangedTitles, { 1: 'unchanged' })
      const setup = parseProvidedContextValue(updated._ddVitestWorkerSetup)
      assert.deepStrictEqual(setup.testPropertiesByFilepath['/repo/browser.mjs'].unchangedTitles, { 1: 'unchanged' })
      assert.strictEqual(harness.modifiedFilesRequests.length, 2)
      assert.strictEqual(harness.libraryConfigurationRequests.length, 1)
    })

    it('requests one scoped diff per no-worker watch run only while impacted tests are enabled', async () => {
      const libraryConfig = { isImpactedTestsEnabled: true }
      const harness = createVitestMainHarness({
        libraryConfig,
        modifiedFiles: {},
        shouldUseNoWorkerInit: true,
        useRealNoWorkerInit: true,
      })
      class Vitest {
        /** @param {object[]} specs */
        async runFiles (specs) {
          const [reporter] = this.reporters
          await reporter.onTestRunStart(specs)
          reporter.onTestRunEnd()
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest }, '5.1.2')
      const vitest = Object.assign(new Vitest(), harness.createVitestContext({ watch: true }))
      const project = { config: { pool: 'forks' } }
      const first = { moduleId: '/repo/first.mjs', project }
      const second = { moduleId: '/repo/second.mjs', project }
      await vitest.runFiles([first, second])
      for (const spec of [second, second, first, first]) {
        if (spec === first) libraryConfig.isImpactedTestsEnabled = false
        await vitest.reporters[0].onWatcherRerun([spec.moduleId])
        await vitest.runFiles([spec])
      }
      assert.deepStrictEqual(harness.modifiedFilesRequests.map(request => request.candidateFiles), [
        ['first.mjs', 'second.mjs'], ['second.mjs'], ['second.mjs'],
      ])
    })

    it('preserves mixed-pool setup state when typecheck reports mid-run', async () => {
      const harness = createVitestMainHarness()
      class Typechecker {
        async prepareResults () {
          return { files: [{ filepath: '/repo/types.test-d.ts', result: { state: 'pass' }, tasks: [] }] }
        }
      }
      const typechecker = new Typechecker()
      class Vitest {
        async runFiles (specs) {
          typechecker.ctx = this
          await typechecker.prepareResults()
          return specs
        }
      }
      harness.cliApiHook({ async startVitest () {}, Vitest }, '4.0.0')
      harness.typecheckerHook({ Typechecker }, '4.0.0')

      const ctx = harness.createVitestContext({ pool: 'forks' })
      await Vitest.prototype.runFiles.call(ctx, [
        { moduleId: '/repo/node.test.mjs', project: { config: { pool: 'forks' } } },
        { moduleId: '/repo/vm.test.mjs', project: { config: { pool: 'vmForks' } } },
      ])

      assert.strictEqual(harness.configureCalls.length, 1)
      assert.strictEqual(harness.libraryConfigurationRequests.length, 1)
      assert.strictEqual(harness.testSuiteFinishPayloads.length, 1)
    })

    it('reapplies VM setup after Vitest replaces reporters or reloads project configs and resets rerun state',
      async () => {
        const harness = createVitestMainHarness({ useRealNoWorkerInit: true })
        class Vitest {
          async runFiles (specs) {
            return specs
          }
        }
        harness.cliApiHook({ async startVitest () {}, Vitest }, '4.1.0')

        const vmProject = { config: { name: 'vm', pool: 'vmForks', setupFiles: [] }, name: 'vm' }
        const vmSpec = { moduleId: '/repo/vm.test.mjs', project: vmProject }
        const ctx = harness.createVitestContext({ pool: 'vmForks' }, { projects: [vmProject] })

        await Vitest.prototype.runFiles.call(ctx, [vmSpec])
        assert.strictEqual(ctx.reporters.length, 1)
        assert.strictEqual(vmProject.config.setupFiles.length, 1)

        const reporter = ctx.reporters[0]
        const testModule = {
          id: 'vm-module-1',
          moduleId: '/repo/vm.test.mjs',
          projectName: 'vm',
          task: {
            filepath: '/repo/vm.test.mjs',
            id: 'vm-module-1',
            projectName: 'vm',
            result: { state: 'pass' },
            tasks: [],
          },
        }
        reporter.onTestModuleStart(testModule)
        reporter.onTestModuleEnd(testModule)
        reporter.onTestModuleStart(testModule)
        reporter.onFinished([testModule.task])
        assert.strictEqual(harness.testSuiteFinishPayloads.length, 2)

        ctx.reporters = []
        vmProject.config.setupFiles = []
        await Vitest.prototype.runFiles.call(ctx, [vmSpec])
        assert.strictEqual(ctx.reporters.length, 1)
        assert.strictEqual(vmProject.config.setupFiles.length, 1)
      })

    it('preserves flaky retry metadata across Vitest 4.0.x setup refreshes while respecting user overrides',
      async () => {
        const harness = createVitestMainHarness({
          libraryConfig: {
            flakyTestRetriesCount: 2,
            isFlakyTestRetriesEnabled: true,
          },
        })
        class Vitest {
          async runFiles (specs) {
            return specs
          }
        }
        harness.cliApiHook({ async startVitest () {}, Vitest }, '4.0.1')

        const vmProject = { config: { name: 'vm', pool: 'vmForks' }, name: 'vm' }
        const vmSpec = { moduleId: '/repo/vm.test.mjs', project: vmProject }
        const ctx = harness.createVitestContext({ pool: 'vmForks' }, { projects: [vmProject] })

        await Vitest.prototype.runFiles.call(ctx, [vmSpec])
        assert.strictEqual(vmProject.config.retry, 2)
        assert.deepStrictEqual(harness.configureCalls[0].setupData.flakyTestRetriesConfiguration, {
          includesUnnamedProject: false,
          projectNames: ['vm'],
          usesRetryMarker: false,
        })

        ctx.reporters = []
        await Vitest.prototype.runFiles.call(ctx, [vmSpec])
        assert.strictEqual(vmProject.config.retry, 2)
        assert.deepStrictEqual(harness.configureCalls[1].setupData.flakyTestRetriesConfiguration, {
          includesUnnamedProject: false,
          projectNames: ['vm'],
          usesRetryMarker: false,
        })

        vmProject.config.retry = 5
        ctx.reporters = []
        await Vitest.prototype.runFiles.call(ctx, [vmSpec])
        assert.strictEqual(vmProject.config.retry, 5)
        assert.strictEqual(harness.configureCalls[2].setupData.flakyTestRetriesConfiguration, undefined)
      })
  })
})
