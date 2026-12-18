'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const { describe, it, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const realInstrument = require('../../src/helpers/instrument')

/**
 * Loads the Playwright instrumentation hooks without registering them globally.
 *
 * @param {object} [stubs]
 * @returns {{ hooks: Array<{ config: object, hook: Function }> }}
 */
function loadPlaywrightHooks (stubs = {}) {
  const hooks = []
  proxyquire('../../src/playwright', {
    './helpers/instrument': {
      ...realInstrument,
      addHook (config, hook) {
        hooks.push({ config, hook })
      },
    },
    ...stubs,
  })
  return { hooks }
}

/**
 * Builds a minimal WorkerMain test fixture matching Playwright's `_runTest` shape.
 *
 * @param {object} [overrides]
 */
function createTestFixture (overrides = {}) {
  return {
    id: 'test-1',
    title: 'example test',
    repeatEachIndex: 0,
    expectedStatus: 'passed',
    _requireFile: '/repo/tests/example.spec.js',
    location: { file: '/repo/tests/example.spec.js', line: 10 },
    parent: {
      title: 'suite',
      _hooks: [],
      titlePath: () => ['', 'suite'],
    },
    titlePath: () => ['', 'suite', 'example test'],
    ...overrides,
  }
}

describe('Playwright IPC safety guards', () => {
  let originalSend
  let clock

  afterEach(() => {
    if (originalSend !== undefined) {
      if (originalSend === null) delete process.send
      else process.send = originalSend
      originalSend = undefined
    }
    if (clock) {
      clock.restore()
      clock = undefined
    }
    sinon.restore()
  })

  it('ignores non-object IPC messages in legacy dispatcher worker listener', () => {
    const { hooks } = loadPlaywrightHooks({ '../../../version': { DD_MAJOR: 5 } })
    const dispatcherEntry = hooks.find(
      ({ config }) => config.name === '@playwright/test' &&
        config.file === 'lib/dispatcher.js' &&
        config.versions.includes('>=1.18.0 <1.30.0')
    )
    assert.ok(dispatcherEntry)

    const workerProcess = new EventEmitter()
    class Dispatcher {
      run () {}
      _createWorker () {
        return { process: workerProcess }
      }
    }
    dispatcherEntry.hook({ Dispatcher })

    const dispatcher = new Dispatcher()
    dispatcher._testById = new Map()
    dispatcher._createWorker()

    workerProcess.emit('message', null)
    workerProcess.emit('message', undefined)
    workerProcess.emit('message', 'ping')
    workerProcess.emit('message', 42)
    workerProcess.emit('message', { method: 'testBegin' })
  })

  describe('workerMain IPC handling', () => {
    /**
     * Instruments a mock WorkerMain class using the real Playwright worker hook.
     *
     * @param {Function} runTestImpl
     */
    function setupWorkerMain (runTestImpl) {
      const { hooks } = loadPlaywrightHooks()
      const workerEntry = hooks.find(
        ({ config }) => config.name === 'playwright' && config.file === 'lib/worker/workerMain.js'
      )
      assert.ok(workerEntry)

      class WorkerMain {
        constructor () {
          this._project = { project: { name: 'chromium' } }
        }

        runTestGroup () {}

        async gracefullyClose () {}

        async _runTest (test) {
          return runTestImpl.call(this, test)
        }

        dispatchEvent () {}
      }
      workerEntry.hook({ WorkerMain })
      return new WorkerMain()
    }

    it('waits for slow original EFD budgets and settles on disconnect, closed channel, or send error', async () => {
      clock = sinon.useFakeTimers()
      originalSend = process.send || null
      const originalConnectedDescriptor = Object.getOwnPropertyDescriptor(process, 'connected')
      const baseMessageListeners = process.listenerCount('message')
      const baseDisconnectListeners = process.listenerCount('disconnect')

      const runTestSpy = sinon.spy(async function () {
        return 'ran'
      })
      const workerMain = setupWorkerMain(runTestSpy)

      try {
        // 1. Keep waiting past 5s while a slow original test is still running (ignoring non-object IPC messages),
        // then apply the zero-retry budget once the main process responds.
        process.send = sinon.stub()
        const slowOriginalClone = createTestFixture({ id: 'efd-slow-original', repeatEachIndex: 1 })
        const slowClonePromise = workerMain._runTest(slowOriginalClone)
        process.emit('message', null)
        process.emit('message', 'not-an-object')
        await clock.tickAsync(11_000)
        sinon.assert.notCalled(runTestSpy)

        process.emit('message', {
          type: 'ddEfdRetryCountResponse',
          testId: 'efd-slow-original',
          isEfdRetry: true,
          retryIndex: 1,
          retryCount: 0,
        })
        assert.strictEqual(await slowClonePromise, 'ran')
        assert.strictEqual(slowOriginalClone._ddShouldSkipEfdRetry, true)
        assert.strictEqual(slowOriginalClone.expectedStatus, 'skipped')
        assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
        assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)

        // 2. Disconnect while awaiting EFD retry count.
        const disconnectedTest = createTestFixture({
          id: 'efd-disconnect',
          repeatEachIndex: 1,
          expectedStatus: 'skipped',
        })
        const disconnectPromise = workerMain._runTest(disconnectedTest)
        process.emit('disconnect')
        assert.strictEqual(await disconnectPromise, 'ran')
        assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
        assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)

        // 3. Synchronous process.send failure (e.g. ERR_IPC_CHANNEL_CLOSED).
        process.send = sinon.stub().throws(Object.assign(new Error('Channel closed'), {
          code: 'ERR_IPC_CHANNEL_CLOSED',
        }))
        const sendThrowTest = createTestFixture({
          id: 'efd-send-throw',
          repeatEachIndex: 1,
          expectedStatus: 'skipped',
        })
        assert.strictEqual(await workerMain._runTest(sendThrowTest), 'ran')
        assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
        assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)

        // 4. Already-disconnected IPC channel short-circuits without calling process.send or registering listeners.
        process.send = sinon.stub()
        Object.defineProperty(process, 'connected', { value: false, configurable: true })
        const closedChannelTest = createTestFixture({
          id: 'efd-closed-channel',
          repeatEachIndex: 1,
          expectedStatus: 'skipped',
        })
        assert.strictEqual(await workerMain._runTest(closedChannelTest), 'ran')
        sinon.assert.notCalled(process.send)
        assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
        assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)
      } finally {
        if (originalConnectedDescriptor) Object.defineProperty(process, 'connected', originalConnectedDescriptor)
        else delete process.connected
      }
    })

    it('cleans up ddProperties listeners on _runTest rejection and ignores non-object IPC messages', async () => {
      originalSend = process.send || null
      process.send = sinon.stub()
      const baseMessageListeners = process.listenerCount('message')
      const baseDisconnectListeners = process.listenerCount('disconnect')

      const runError = new Error('test runner boom')
      const workerMain = setupWorkerMain(async function () {
        process.emit('message', null)
        process.emit('message', 'primitive-ipc-message')
        throw runError
      })

      const test = createTestFixture({ id: 'rejecting-test' })
      await assert.rejects(workerMain._runTest(test), err => err === runError)
      assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
      assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)
    })

    it('settles ddProperties request immediately if process.send throws or channel is closed', async () => {
      clock = sinon.useFakeTimers()
      originalSend = process.send || null
      const originalConnectedDescriptor = Object.getOwnPropertyDescriptor(process, 'connected')
      const baseMessageListeners = process.listenerCount('message')
      const baseDisconnectListeners = process.listenerCount('disconnect')

      const workerMain = setupWorkerMain(async function (test) {
        this._currentTest = {
          status: 'passed',
          error: undefined,
          annotations: [],
          retry: 0,
          testId: test.id,
        }
        return 'ok'
      })

      try {
        process.send = sinon.stub().throws(Object.assign(new Error('Channel closed'), {
          code: 'ERR_IPC_CHANNEL_CLOSED',
        }))
        const test = createTestFixture({ id: 'props-send-throw' })
        assert.strictEqual(await workerMain._runTest(test), 'ok')
        assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
        assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)

        process.send = sinon.stub()
        Object.defineProperty(process, 'connected', { value: false, configurable: true })
        const closedChannelTest = createTestFixture({ id: 'props-closed-channel' })
        assert.strictEqual(await workerMain._runTest(closedChannelTest), 'ok')
        sinon.assert.notCalled(process.send)
        assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
        assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)
      } finally {
        if (originalConnectedDescriptor) Object.defineProperty(process, 'connected', originalConnectedDescriptor)
        else delete process.connected
      }
    })

    it('skips an Attempt to Fix retry clone when the main process reports an earlier failure', async () => {
      originalSend = process.send || null
      const baseMessageListeners = process.listenerCount('message')
      const baseDisconnectListeners = process.listenerCount('disconnect')

      const runTestSpy = sinon.spy(async function () {
        return 'ran'
      })
      const workerMain = setupWorkerMain(runTestSpy)

      process.send = sinon.stub()
      const atfClone = createTestFixture({ id: 'atf-retry-1', repeatEachIndex: 2 })
      const clonePromise = workerMain._runTest(atfClone)
      sinon.assert.calledOnceWithExactly(process.send, {
        type: 'ddEfdRetryCountRequest',
        testId: 'atf-retry-1',
      })

      process.emit('message', {
        type: 'ddEfdRetryCountResponse',
        testId: 'atf-retry-1',
        isEfdRetry: false,
        isAttemptToFixRetry: true,
        shouldSkipAttemptToFixRetry: true,
      })

      assert.strictEqual(await clonePromise, 'ran')
      assert.strictEqual(atfClone._ddIsAttemptToFixRetry, true)
      assert.strictEqual(atfClone._ddShouldSkipAttemptToFixRetry, true)
      assert.strictEqual(atfClone.expectedStatus, 'skipped')
      assert.strictEqual(process.listenerCount('message'), baseMessageListeners)
      assert.strictEqual(process.listenerCount('disconnect'), baseDisconnectListeners)
    })
  })
})
