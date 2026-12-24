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

    it('runs a test without a declaration location and only uses the suite location for the cleanup hook', async () => {
      originalSend = process.send || null
      delete process.send
      const test = createTestFixture({ location: undefined })
      test.parent.location = { file: test._requireFile, line: 1, column: 1 }
      const worker = setupWorkerMain(async function () {
        this._currentTest = { status: 'passed', annotations: [], retry: 0, testId: test.id }
        return 'ran'
      })
      const start = realInstrument.channel('ci:playwright:test:start')
      const onStart = sinon.spy()
      start.subscribe(onStart)
      try {
        assert.strictEqual(await worker._runTest(test), 'ran')
        sinon.assert.calledOnce(onStart)
        const [ctx] = onStart.firstCall.args
        assert.strictEqual(ctx.testSuiteAbsolutePath, test._requireFile)
        assert.strictEqual(ctx.testSourceLine, undefined)
        assert.strictEqual(test.parent._hooks[0].location, test.parent.location)
      } finally {
        start.unsubscribe(onStart)
      }
    })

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

  describe('dispatcher Attempt to Fix coordination', () => {
    /**
     * Runs a synthetic Playwright serial-suite dispatcher scenario where `ordinaryTest` fails
     * and skips `atfOriginal` before `atfClone1` asks for its Attempt to Fix decision.
     *
     * @param {{
     *   playwrightVersion: string,
     *   ordinaryTestOverrides?: object,
     *   atfOriginalOverrides?: object,
     *   runScenario: (ctx: {
     *     reporter: object,
     *     workerProcess: EventEmitter,
     *     sentMessages: object[],
     *     ordinaryTest: object,
     *     atfOriginal: object,
     *   }) => void,
     * }} options
     */
    function runSerialSkippedAtfScenario ({
      playwrightVersion,
      ordinaryTestOverrides = {},
      atfOriginalOverrides = {},
      runScenario,
    }) {
      const { hooks } = loadPlaywrightHooks()
      const DatadogPlaywrightReporter = require('../../src/playwright-reporter')
      const dispatcherEntry = hooks.find(
        ({ config }) => config.name === 'playwright' && config.file === 'lib/runner/dispatcher.js'
      )
      const processHostEntry = hooks.find(
        ({ config }) => config.name === 'playwright' && config.file === 'lib/runner/processHost.js'
      )
      const runnerEntry = hooks.find(
        ({ config }) => config.name === 'playwright' && config.file === 'lib/runner/runner.js'
      )
      assert.ok(dispatcherEntry)
      assert.ok(processHostEntry)
      assert.ok(runnerEntry)

      const workerProcess = new EventEmitter()
      const sentMessages = []
      workerProcess.connected = true
      workerProcess.send = (message) => { sentMessages.push(message) }

      class ProcessHost {
        async startRunner () {
          this.process = workerProcess
        }
      }
      processHostEntry.hook({ ProcessHost })

      class Dispatcher {
        run () {}
        _createWorker () {
          return new EventEmitter()
        }
      }
      dispatcherEntry.hook({ Dispatcher })

      // Make sure test management is enabled for prepareDispatcherRun
      const { channel } = require('dc-polyfill')
      const libraryConfigCh = channel('ci:playwright:library-configuration')
      const knownTestsCh = channel('ci:playwright:known-tests')
      const testMgmtCh = channel('ci:playwright:test-management-tests')
      const sessionFinishCh = channel('ci:playwright:session:finish')
      const onLibraryConfig = ({ onDone }) => {
        onDone({
          libraryConfig: {
            isTestManagementEnabled: true,
            testManagementAttemptToFixRetries: 2,
            isKnownTestsEnabled: false,
            isEarlyFlakeDetectionEnabled: false,
            isFlakyTestRetriesEnabled: false,
            isImpactedTestsEnabled: false,
          },
        })
      }
      const onTestMgmt = ({ onDone }) => { onDone({ testManagementTests: { playwright: { suites: {} } } }) }
      const onKnownTests = ({ onDone }) => { onDone({ knownTests: {} }) }
      const onSessionFinish = ({ onDone }) => { onDone() }
      libraryConfigCh.subscribe(onLibraryConfig)
      testMgmtCh.subscribe(onTestMgmt)
      knownTestsCh.subscribe(onKnownTests)
      sessionFinishCh.subscribe(onSessionFinish)

      const reporter = new DatadogPlaywrightReporter({ captureReporterErrors: false })
      const serialTests = []
      const serialSuite = {
        _parallelMode: 'serial',
        title: 'serial suite',
        allTests: () => serialTests,
      }
      const ordinaryTest = createTestFixture({
        id: 'ordinary-1',
        title: 'ordinary failing test',
        parent: serialSuite,
        retries: 1,
        results: [{ status: 'failed', retry: 0, errors: [{ message: 'boom' }] }],
        ...ordinaryTestOverrides,
      })
      const atfOriginal = createTestFixture({
        id: 'atf-orig',
        title: 'atf test',
        parent: serialSuite,
        _ddIsAttemptToFix: true,
        retries: 0,
        results: [{ status: 'skipped', retry: 0 }],
        ...atfOriginalOverrides,
      })
      serialTests.push(ordinaryTest, atfOriginal)

      const atfClone1 = createTestFixture({
        id: 'atf-clone-1',
        title: 'atf test',
        parent: { title: 'serial suite', _hooks: [] },
        repeatEachIndex: 2,
        _ddIsAttemptToFix: true,
        _ddIsAttemptToFixRetry: true,
        _ddAtfRetryIndex: 1,
        _ddEfdOriginalRepeatEachIndex: 0,
        retries: 0,
        results: [],
      })

      class Runner {
        constructor () {
          this._config = { projects: [{ name: 'chromium', retries: 0 }] }
        }

        async runAllTests () {
          const host = new ProcessHost()
          await host.startRunner()
          const dispatcher = new Dispatcher()
          dispatcher.run([
            { requireFile: '/repo/tests/example.spec.js', tests: [ordinaryTest, atfOriginal] },
            { requireFile: '/repo/tests/example.spec.js', tests: [atfClone1] },
          ])

          // Clone 1 requests decision while predecessor has not finished.
          workerProcess.emit('message', { type: 'ddEfdRetryCountRequest', testId: 'atf-clone-1' })
          assert.strictEqual(sentMessages.length, 0)

          runScenario({ reporter, workerProcess, sentMessages, ordinaryTest, atfOriginal })
          return { status: 'failed' }
        }
      }
      runnerEntry.hook({ Runner }, playwrightVersion)

      return new Runner().runAllTests().finally(() => {
        libraryConfigCh.unsubscribe(onLibraryConfig)
        testMgmtCh.unsubscribe(onTestMgmt)
        knownTestsCh.unsubscribe(onKnownTests)
        sessionFinishCh.unsubscribe(onSessionFinish)
      })
    }

    it('releases waiting ATF clones immediately on Playwright <1.66 when skipped original has retries=0', () => {
      return runSerialSkippedAtfScenario({
        playwrightVersion: '1.57.0',
        runScenario ({ reporter, sentMessages, atfOriginal }) {
          // On Playwright <1.66, JobDispatcher._onDone does not propagate ordinaryTest.retries
          // onto atfOriginal, so atfOriginal (retries=0) will not be requeued.
          reporter.onTestEnd(atfOriginal, { status: 'skipped', retry: 0 })

          assert.strictEqual(sentMessages.length, 1)
          assert.deepStrictEqual(sentMessages[0], {
            type: 'ddEfdRetryCountResponse',
            testId: 'atf-clone-1',
            isEfdRetry: false,
            isAttemptToFixRetry: true,
            shouldSkipAttemptToFixRetry: false,
          })
        },
      })
    })

    it('defers waiting ATF clones on Playwright >=1.66 until synced serial retries are exhausted', () => {
      return runSerialSkippedAtfScenario({
        playwrightVersion: '1.66.0',
        ordinaryTestOverrides: { _retries: [{ count: 1 }] },
        atfOriginalOverrides: { _retries: [{ count: 0 }] },
        runScenario ({ reporter, sentMessages, ordinaryTest, atfOriginal }) {
          // Retry 0 skipped result while ordinaryTest still has retries remaining: Playwright 1.66+
          // syncs atfOriginal.retries = ordinaryTest.retries and requeues the serial suite.
          reporter.onTestEnd(atfOriginal, { status: 'skipped', retry: 0 })
          assert.strictEqual(sentMessages.length, 0)

          // Retry 1 fails again (exhausts ordinaryTest retries), then dispatcher skips atfOriginal.
          ordinaryTest.results.push({ status: 'failed', retry: 1, errors: [{ message: 'boom again' }] })
          atfOriginal.results.push({ status: 'skipped', retry: 1 })
          reporter.onTestEnd(atfOriginal, { status: 'skipped', retry: 1 })

          assert.strictEqual(sentMessages.length, 1)
          assert.deepStrictEqual(sentMessages[0], {
            type: 'ddEfdRetryCountResponse',
            testId: 'atf-clone-1',
            isEfdRetry: false,
            isAttemptToFixRetry: true,
            shouldSkipAttemptToFixRetry: false,
          })
        },
      })
    })
  })
})
