'use strict'

const assert = require('node:assert/strict')
const { serialize } = require('node:v8')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const {
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
  VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
} = require('../../../dd-trace/src/plugins/util/test')

describe('vitest worker EFD suite admission IPC', () => {
  let originalSend
  let originalConnectedDescriptor
  let originalVitestWorker
  let originalGlobalSetTimeout
  let clock

  beforeEach(() => {
    originalSend = process.send
    originalConnectedDescriptor = Object.getOwnPropertyDescriptor(process, 'connected')
    originalVitestWorker = globalThis.__vitest_worker__
    originalGlobalSetTimeout = globalThis.setTimeout
  })

  afterEach(() => {
    clock?.restore()
    clock = undefined
    globalThis.setTimeout = originalGlobalSetTimeout
    if (originalSend === undefined) {
      delete process.send
    } else {
      process.send = originalSend
    }
    if (originalConnectedDescriptor) {
      Object.defineProperty(process, 'connected', originalConnectedDescriptor)
    } else {
      delete process.connected
    }
    if (originalVitestWorker === undefined) {
      delete globalThis.__vitest_worker__
    } else {
      globalThis.__vitest_worker__ = originalVitestWorker
    }
  })

  function setProcessConnected (value) {
    Object.defineProperty(process, 'connected', {
      configurable: true,
      writable: true,
      value,
    })
  }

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

  it('denies admission immediately without sending when process.connected is false', async () => {
    const sent = []
    process.send = (message) => { sent.push(message) }
    setProcessConnected(false)

    const messageListenersBefore = process.listenerCount('message')
    const disconnectListenersBefore = process.listenerCount('disconnect')

    const runner = createRunner()
    const task = createTask()
    await runner.onBeforeRunTask(task)

    assert.strictEqual(task.repeats, undefined)
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore)
  })

  it('settles pending admission immediately on disconnect and removes IPC listeners', async () => {
    const sent = []
    process.send = (message) => { sent.push(message) }
    setProcessConnected(true)

    const messageListenersBefore = process.listenerCount('message')
    const disconnectListenersBefore = process.listenerCount('disconnect')

    const runner = createRunner()
    const task = createTask()
    const pending = runner.onBeforeRunTask(task)

    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0][0], VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore + 1)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore + 1)

    process.emit('disconnect')
    await pending

    assert.strictEqual(task.repeats, undefined)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore)
  })

  it('settles immediately and cleans up when process.send throws or fails asynchronously', async () => {
    setProcessConnected(true)
    const messageListenersBefore = process.listenerCount('message')
    const disconnectListenersBefore = process.listenerCount('disconnect')

    process.send = () => {
      const error = new Error('Channel closed')
      error.code = 'ERR_IPC_CHANNEL_CLOSED'
      throw error
    }

    const runner = createRunner()
    const syncFailTask = createTask('sync fail')
    await runner.onBeforeRunTask(syncFailTask)

    assert.strictEqual(syncFailTask.repeats, undefined)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore)

    process.send = (_message, callback) => {
      callback(new Error('EPIPE'))
    }

    const asyncFailTask = createTask('async fail')
    await runner.onBeforeRunTask(asyncFailTask)

    assert.strictEqual(asyncFailTask.repeats, undefined)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore)
  })

  it('uses the captured timeout even when globalThis.setTimeout is replaced after load', async () => {
    clock = sinon.useFakeTimers()
    const sent = []
    process.send = (message) => { sent.push(message) }
    setProcessConnected(true)

    const messageListenersBefore = process.listenerCount('message')
    const disconnectListenersBefore = process.listenerCount('disconnect')

    const runner = createRunner()
    // Simulate a test or setup file installing fake timers after dd-trace loaded vitest-worker.
    globalThis.setTimeout = () => {
      throw new Error('Must not use globalThis.setTimeout')
    }

    const task = createTask()
    const pending = runner.onBeforeRunTask(task)

    assert.strictEqual(sent.length, 1)
    clock.tick(5000)
    await pending

    assert.strictEqual(task.repeats, undefined)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore)
  })

  it('grants EFD retries on valid response and cleans up listeners', async () => {
    setProcessConnected(true)
    const messageListenersBefore = process.listenerCount('message')
    const disconnectListenersBefore = process.listenerCount('disconnect')

    process.send = (message) => {
      const [, { requestId }] = message
      process.emit('message', serialize([
        VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
        { allowed: true, requestId },
      ]))
    }

    const runner = createRunner()
    const task = createTask()
    await runner.onBeforeRunTask(task)

    assert.strictEqual(task.repeats, 2)
    assert.strictEqual(process.listenerCount('message'), messageListenersBefore)
    assert.strictEqual(process.listenerCount('disconnect'), disconnectListenersBefore)
  })
})
