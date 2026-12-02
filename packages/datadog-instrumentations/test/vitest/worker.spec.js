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
