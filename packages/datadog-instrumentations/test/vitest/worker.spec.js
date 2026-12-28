'use strict'

const assert = require('node:assert/strict')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const {
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
} = require('../../../dd-trace/src/plugins/util/test')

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
