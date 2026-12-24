'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const VitestPlugin = require('../../../datadog-plugin-vitest/src')
const Tracer = require('../../../dd-trace/src/opentracing/tracer')
const {
  TEST_NAME,
  TEST_SOURCE_END,
  TEST_SOURCE_START,
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
} = require('../../../dd-trace/src/plugins/util/test')
const { getConfigFresh } = require('../../../dd-trace/test/helpers/config')

describe('vitest worker source ranges', () => {
  for (const version of ['1.6.0', '5.1.2']) {
    it(`refreshes executed and skipped declarations when a worker reruns a file (${version})`, async () => {
      const hooks = []
      const config = getConfigFresh({ experimental: { exporter: 'log' } })
      const tracer = new Tracer(config)
      const spans = []
      tracer._exporter.export = trace => spans.push(...trace)
      tracer._exporter.flush = done => done()
      const plugin = new VitestPlugin(tracer, config)
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-vitest-worker-'))
      const filepath = path.join(root, 'watch.test.mjs')
      const legacy = version === '1.6.0'
      const workerConfig = legacy
        ? { pool: 'threads', poolOptions: { threads: { isolate: false } } }
        : { pool: 'forks', isolate: false }
      const previous = globalThis.__vitest_worker__
      try {
        globalThis.__vitest_worker__ = { config: workerConfig, providedContext: { _ddRepositoryRoot: root } }
        plugin.configure({ enabled: true, tracing: config.tracing })
        proxyquire('../../src/vitest-worker', {
          './helpers/instrument': {
            addHook (target, hook) { hooks.push({ target, hook }) },
          },
        })
        class VitestTestRunner {
          config = workerConfig
          async onBeforeRunTask () {}
          async onBeforeTryTask () {}
          async onAfterTryTask () {}
          async onAfterRunTask () {}
        }
        const runners = hooks.find(({ target }) => legacy
          ? target.file === 'dist/runners.js'
          : target.filePattern === 'dist/chunks/index.*')
        runners.hook({ VitestTestRunner }, version)
        const runner = new VitestTestRunner()
        const pkg = {
          async startTests () {
            const file = { filepath, result: { state: 'pass' }, tasks: [] }
            const task = { name: 'moves', type: 'test', file, location: { line, column: 1 }, result: { state: 'run' } }
            file.tasks.push(task, { name: 'grows', type: 'test', mode: 'skip', file, location: { line: 1, column: 1 } })
            await runner.onBeforeRunTask(task)
            await runner.onBeforeTryTask(task, { retry: 0, repeats: 0 })
            task.result.state = 'pass'
            await runner.onAfterRunTask(task)
            return [file]
          },
        }
        for (const { target, hook } of hooks) {
          if (legacy ? target.name === '@vitest/runner' : target.filePattern === 'dist/chunks/run.*') hook(pkg, version)
        }
        const files = [legacy ? filepath : { filepath }]
        let line = 2
        fs.writeFileSync(filepath, "test.skip('grows', () => {})\ntest('moves', () => {})\n")
        await pkg.startTests(files, runner)
        line = 4
        fs.writeFileSync(filepath, "test.skip('grows', () => {\n  return 1\n})\ntest('moves', () => {})\n")
        await pkg.startTests(files, runner)
      } finally {
        plugin.configure({ enabled: false }, false)
        if (previous === undefined) delete globalThis.__vitest_worker__
        else globalThis.__vitest_worker__ = previous
        fs.rmSync(root, { recursive: true, force: true })
      }

      const tests = spans.filter(span => span.name === 'vitest.test')
      assert.deepStrictEqual(tests.map(({ meta, metrics }) => [
        meta[TEST_NAME], metrics[TEST_SOURCE_START], metrics[TEST_SOURCE_END],
      ]), [['moves', 2, 2], ['grows', 1, 1], ['moves', 4, 4], ['grows', 1, 3]])
    })
  }
})

describe('vitest worker EFD suite admission IPC', () => {
  let originalSend
  let originalGlobalSetTimeout
  let originalGlobalClearTimeout
  let initialMessageListeners
  let clock

  beforeEach(() => {
    originalSend = process.send
    originalGlobalSetTimeout = globalThis.setTimeout
    originalGlobalClearTimeout = globalThis.clearTimeout
    initialMessageListeners = new Set(process.listeners('message'))
  })

  afterEach(() => {
    clock?.restore()
    clock = undefined
    globalThis.setTimeout = originalGlobalSetTimeout
    globalThis.clearTimeout = originalGlobalClearTimeout
    if (originalSend === undefined) {
      delete process.send
    } else {
      process.send = originalSend
    }
    for (const listener of process.listeners('message')) {
      if (!initialMessageListeners.has(listener)) {
        process.off('message', listener)
      }
    }
  })

  function createRunner () {
    const hooks = []
    const realInstrument = require('../../src/helpers/instrument')
    const realVitestUtil = require('../../src/vitest-util')

    proxyquire('../../src/vitest-worker', {
      './helpers/instrument': {
        ...realInstrument,
        addHook (target, hook) { hooks.push({ target, hook }) },
      },
      './vitest-util': {
        ...realVitestUtil,
        getProvidedContext: () => ({
          isEarlyFlakeDetectionEnabled: true,
          isKnownTestsEnabled: true,
          isEfdSuiteAdmissionEnabled: true,
          earlyFlakeDetectionRetryPolicy: {
            durationRetryCounts: [{ durationLimitMs: 5000, retryCount: 2 }],
            schedulingRetryCount: 2,
          },
          testPropertiesByFilepath: {
            '/repo/new.test.js': { knownTests: [] },
          },
        }),
      },
    })

    class VitestTestRunner {
      async onBeforeRunTask () {}
      onAfterRunTask () {}
      async onBeforeTryTask () {}
      async onAfterTryTask () {}
    }

    const hook = hooks.find(({ target }) => target.file === 'dist/runners.js').hook
    hook({ VitestTestRunner }, '3.2.0')
    return new VitestTestRunner()
  }

  function createTask (name = 'new test') {
    const file = {
      filepath: '/repo/new.test.js',
      tasks: [],
    }
    const task = {
      type: 'test',
      name,
      mode: 'run',
      file,
      meta: {},
    }
    file.tasks.push(task)
    return task
  }

  it('uses captured timers even when global timers are replaced after load', async () => {
    clock = sinon.useFakeTimers()
    const sent = []
    process.send = (message) => { sent.push(message) }

    const runner = createRunner()
    globalThis.setTimeout = () => {
      throw new Error('Must not use globalThis.setTimeout')
    }
    globalThis.clearTimeout = () => {
      throw new Error('Must not use globalThis.clearTimeout')
    }

    const task = createTask()
    const pending = runner.onBeforeRunTask(task)

    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0][0], VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE)
    assert.strictEqual(clock.countTimers(), 1)

    clock.tick(5000)
    await pending

    assert.strictEqual(clock.countTimers(), 0)
    assert.strictEqual(task.repeats, undefined)
  })

  it('settles immediately and clears its timeout on async process.send error', async () => {
    clock = sinon.useFakeTimers()
    process.send = (_message, callback) => {
      callback(new Error('EPIPE'))
    }

    const runner = createRunner()
    const task = createTask('async fail')
    await runner.onBeforeRunTask(task)

    assert.strictEqual(clock.countTimers(), 0)
    assert.strictEqual(task.repeats, undefined)
  })
})

describe('vitest worker Attempt to Fix canceled repetition hooks', () => {
  it('retains the canceled attempt marker through afterEach teardown and clears it after the task finishes',
    async () => {
      const hooks = []
      const realInstrument = require('../../src/helpers/instrument')
      const realVitestUtil = require('../../src/vitest-util')
      const { channel } = require('dc-polyfill')

      const onTestPass = () => {}
      const testPassCh = channel('ci:vitest:test:pass')
      testPassCh.subscribe(onTestPass)

      const taskFns = new WeakMap()
      const runnerModule = {
        getFn: task => taskFns.get(task),
        setFn: (task, fn) => { taskFns.set(task, fn) },
      }

      try {
        proxyquire('../../src/vitest-worker', {
          './helpers/instrument': {
            ...realInstrument,
            addHook (target, hook) { hooks.push({ target, hook }) },
          },
          './vitest-util': {
            ...realVitestUtil,
            getProvidedContext: () => ({
              isTestManagementTestsEnabled: true,
              testManagementAttemptToFixRetries: 3,
              testPropertiesByFilepath: {
                '/repo/atf.test.js': {
                  testSuite: 'atf.test.js',
                  testManagementTests: {
                    'suite atf test': { isAttemptToFix: true },
                  },
                },
              },
            }),
          },
        })

        const runnerPkgHook = hooks.find(({ target }) => target.name === '@vitest/runner' && !target.file)
        assert.ok(runnerPkgHook)
        runnerPkgHook.hook(runnerModule)

        class VitestTestRunner {
          async onBeforeRunTask () {}
          onAfterRunTask () {}
          async onBeforeTryTask () {}
          async onAfterTryTask () {}
        }

        const runnersHook = hooks.find(({ target }) => target.file === 'dist/runners.js')
        assert.ok(runnersHook)
        runnersHook.hook({ VitestTestRunner }, '3.2.0')
        const runner = new VitestTestRunner()

        let beforeEachCount = 0
        let afterEachCount = 0
        let bodyCount = 0
        const suite = {
          name: 'suite',
          hooks: {
            beforeEach: [() => { beforeEachCount++ }],
            afterEach: [() => { afterEachCount++ }],
          },
        }
        const file = { filepath: '/repo/atf.test.js', tasks: [] }
        const atfTask = {
          type: 'test',
          name: 'atf test',
          mode: 'run',
          suite,
          file,
          meta: {},
          result: { state: 'run', errors: [] },
        }
        const nextTask = {
          type: 'test',
          name: 'normal test',
          mode: 'run',
          suite,
          file,
          meta: {},
          result: { state: 'run', errors: [] },
        }
        file.tasks.push(atfTask, nextTask)
        taskFns.set(atfTask, () => { bodyCount++ })
        taskFns.set(nextTask, () => {})

        await runner.onBeforeRunTask(atfTask)
        assert.strictEqual(atfTask.repeats, 3)

        // Attempt 0: runs beforeEach, body fails, onAfterTryTask records failure, afterEach still runs for attempt 0.
        await runner.onBeforeTryTask(atfTask, { retry: 0, repeats: 0 })
        suite.hooks.beforeEach[0]({ task: atfTask })
        const attempt0Fn = taskFns.get(atfTask)
        attempt0Fn()
        atfTask.result = { state: 'fail', errors: [new Error('attempt 0 failed')] }
        await runner.onAfterTryTask(atfTask, { retry: 0, repeats: 0 })
        suite.hooks.afterEach[0]({ task: atfTask })

        assert.strictEqual(beforeEachCount, 1)
        assert.strictEqual(bodyCount, 1)
        assert.strictEqual(afterEachCount, 1)

        // Attempt 1 (already-scheduled repetition after failure): Vitest 5 resets result.state to 'run'.
        atfTask.result = { state: 'run', errors: atfTask.result.errors }
        await runner.onBeforeTryTask(atfTask, { retry: 0, repeats: 1 })
        suite.hooks.beforeEach[0]({ task: atfTask })
        const attempt1Fn = taskFns.get(atfTask)
        attempt1Fn()
        await runner.onAfterTryTask(atfTask, { retry: 0, repeats: 1 })
        // Teardown runs after onAfterTryTask and must still be suppressed for the canceled repetition.
        suite.hooks.afterEach[0]({ task: atfTask })

        assert.strictEqual(beforeEachCount, 1)
        assert.strictEqual(bodyCount, 1)
        assert.strictEqual(afterEachCount, 1)
        assert.strictEqual(atfTask.result.state, 'fail')

        runner.onAfterRunTask(atfTask)

        // Subsequent task in the same suite runs its hooks normally.
        await runner.onBeforeRunTask(nextTask)
        await runner.onBeforeTryTask(nextTask, { retry: 0, repeats: 0 })
        suite.hooks.beforeEach[0]({ task: nextTask })
        await runner.onAfterTryTask(nextTask, { retry: 0, repeats: 0 })
        suite.hooks.afterEach[0]({ task: nextTask })
        runner.onAfterRunTask(nextTask)

        assert.strictEqual(beforeEachCount, 2)
        assert.strictEqual(afterEachCount, 2)
      } finally {
        testPassCh.unsubscribe(onTestPass)
      }
    })
})
