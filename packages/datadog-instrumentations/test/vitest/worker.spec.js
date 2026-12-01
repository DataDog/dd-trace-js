'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { serialize } = require('node:v8')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const {
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
  VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
} = require('../../../dd-trace/src/plugins/util/test')

describe('vitest worker EFD suite admission IPC', () => {
  let originalSend
  let originalGlobalSetTimeout
  let initialMessageListeners
  let clock

  beforeEach(() => {
    originalSend = process.send
    originalGlobalSetTimeout = globalThis.setTimeout
    initialMessageListeners = new Set(process.listeners('message'))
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
    for (const listener of process.listeners('message')) {
      if (!initialMessageListeners.has(listener)) {
        process.off('message', listener)
      }
    }
  })

  function createRunner (extraMocks = {}) {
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
      ...extraMocks,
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

  it('uses the captured timeout even when globalThis.setTimeout is replaced after load', async () => {
    clock = sinon.useFakeTimers()
    const sent = []
    process.send = (message) => { sent.push(message) }

    const runner = createRunner()
    globalThis.setTimeout = () => {
      throw new Error('Must not use globalThis.setTimeout')
    }

    const task = createTask()
    const pending = runner.onBeforeRunTask(task)

    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0][0], VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE)
    clock.tick(5000)
    await pending

    assert.strictEqual(task.repeats, undefined)
  })

  it('settles immediately on async process.send error and grants retries on valid response', async () => {
    process.send = (_message, callback) => {
      callback(new Error('EPIPE'))
    }

    const runner = createRunner()
    const failedTask = createTask('async fail')
    await runner.onBeforeRunTask(failedTask)
    assert.strictEqual(failedTask.repeats, undefined)

    process.send = (message, callback) => {
      callback?.()
      const [, { requestId }] = message
      process.emit('message', serialize([
        VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
        { allowed: true, requestId },
      ]))
    }

    const grantedTask = createTask('granted')
    await runner.onBeforeRunTask(grantedTask)
    assert.strictEqual(grantedTask.repeats, 2)
  })

  it('posts only the message payload over worker_threads parentPort', async () => {
    delete process.send
    const parentPort = new EventEmitter()
    const postCalls = []
    parentPort.postMessage = (...args) => {
      postCalls.push(args)
      const [, { requestId }] = args[0]
      parentPort.emit('message', [
        VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
        { allowed: true, requestId },
      ])
    }

    const runner = createRunner({
      'node:worker_threads': { isMainThread: false, parentPort },
    })
    const task = createTask('thread test')
    await runner.onBeforeRunTask(task)

    assert.strictEqual(postCalls.length, 1)
    assert.strictEqual(postCalls[0].length, 1)
    assert.strictEqual(task.repeats, 2)
  })
})
