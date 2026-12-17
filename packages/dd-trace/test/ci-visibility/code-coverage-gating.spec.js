'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const { join } = require('node:path')
const { createContext, runInContext } = require('node:vm')

const { describe, it, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

const { createCoverageMap } = require('../../../../vendor/dist/istanbul-lib-coverage')
const realInstrument = require('../../../datadog-instrumentations/src/helpers/instrument')
const collectCoverage = require('../../../datadog-plugin-cypress/src/coverage')
const realTestUtils = require('../../src/plugins/util/test')

const { channel } = realInstrument
const { getLineCoverageBitmap } = realTestUtils

require('../setup/core')

function createIstanbulCoverage (filePath, { line1Hits = 1, line2Hits = 0 } = {}) {
  return {
    [filePath]: {
      path: filePath,
      statementMap: {
        0: { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } },
        1: { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
      },
      fnMap: {},
      branchMap: {},
      s: { 0: line1Hits, 1: line2Hits },
      f: {},
      b: {},
    },
  }
}

function getLinesBitmapBase64 (lines) {
  const lineCoverage = {}
  for (const line of lines) {
    lineCoverage[line] = 1
  }
  return getLineCoverageBitmap(lineCoverage, true).toString('base64')
}

function bitmapHasLine (bitmap, line) {
  const byteIndex = line >> 3
  return byteIndex < bitmap.length && Boolean(bitmap[byteIndex] & (1 << (line % 8)))
}

function createLibraryConfigResponder (repositoryRoot, getLibraryConfig, { async = false } = {}) {
  return ({ onDone }) => {
    const response = {
      repositoryRoot,
      libraryConfig: typeof getLibraryConfig === 'function' ? getLibraryConfig() : getLibraryConfig,
    }
    if (async) setImmediate(() => onDone(response))
    else onDone(response)
  }
}

function createSkippableSuitesResponder (getSkippableSuites, skippableSuitesCoverage) {
  return ({ onDone }) => {
    onDone({
      skippableSuites: typeof getSkippableSuites === 'function' ? getSkippableSuites() : getSkippableSuites,
      skippableSuitesCoverage,
    })
  }
}

async function runInMochaInstrumentation ({
  isItrEnabled = true,
  isCodeCoverageEnabled = false,
  isCoverageReportUploadEnabled = false,
  isSuitesSkippingEnabled = false,
  skippableSuites = [],
  skippableSuitesByRun,
  skippableSuitesCoverage,
  useRootTest = false,
  untestedCoverage,
  mergeCoverageError,
  initialLine1Hits = 0,
  runCount = 1,
  statementByRun = [],
  startSecondRunInEndListener = false,
  asyncLibraryConfig = false,
}) {
  const hooks = []
  const spies = {
    getCoveredFilesFromCoverage: sinon.spy(realTestUtils.getCoveredFilesFromCoverage),
    mergeCoverage: mergeCoverageError
      ? sinon.stub().throws(mergeCoverageError)
      : sinon.spy(realTestUtils.mergeCoverage),
    resetCoverage: sinon.spy(realTestUtils.resetCoverage),
  }
  const testUtilsProxy = {
    ...realTestUtils,
    ...spies,
  }
  const common = proxyquire('../../../datadog-instrumentations/src/mocha/common', {
    '../helpers/instrument': {
      ...realInstrument,
      addHook (target, hook) { hooks.push({ target, hook }) },
    },
  })
  proxyquire('../../../datadog-instrumentations/src/mocha/main', {
    './common': common,
    '../helpers/instrument': {
      ...realInstrument,
      addHook (target, hook) { hooks.push({ target, hook }) },
    },
    '../../../dd-trace/src/plugins/util/test': testUtilsProxy,
  })

  const mochaHook = hooks.find(({ target }) =>
    target.filePattern && String(target.filePattern).includes('lib/mocha')
  )
  const runnerHook = hooks.find(({ target }) =>
    target.filePattern && String(target.filePattern).includes('lib/runner')
  )

  const repoRoot = process.cwd()
  const sourceFile = join(repoRoot, 'src/math.js')
  const suiteAFile = join(repoRoot, 'test/a.spec.js')
  const suiteBFile = join(repoRoot, 'test/b.spec.js')
  const originalCoverage = global.__coverage__
  global.__coverage__ = createIstanbulCoverage(sourceFile, { line1Hits: initialLine1Hits, line2Hits: 0 })
  // Simulate Istanbul's memoized module coverage reference (`cov_xxx()`).
  const liveFileCoverage = global.__coverage__[sourceFile]

  const suiteCoverageEvents = []
  const sessionFinishEvents = []
  let configRequestCount = 0
  let skippableRequestCount = 0

  const libraryConfigCh = channel('ci:mocha:library-configuration')
  const knownTestsCh = channel('ci:mocha:known-tests')
  const skippableSuitesCh = channel('ci:mocha:test-suite:skippable')
  const testFinishCh = channel('ci:mocha:test:finish')
  const testSuiteStartCh = channel('ci:mocha:test-suite:start')
  const testSuiteFinishCh = channel('ci:mocha:test-suite:finish')
  const testSuiteCodeCoverageCh = channel('ci:mocha:test-suite:code-coverage')
  const testSessionStartCh = channel('ci:mocha:session:start')
  const testSessionFinishCh = channel('ci:mocha:session:finish')
  const getCodeCoverageCh = channel('ci:nyc:get-coverage')

  const onLibraryConfig = createLibraryConfigResponder(repoRoot, () => {
    const runIndex = configRequestCount++
    const runSkippable = skippableSuitesByRun?.[runIndex]
    return {
      isItrEnabled,
      isCodeCoverageEnabled,
      isCoverageReportUploadEnabled,
      isSuitesSkippingEnabled: runSkippable ? true : isSuitesSkippingEnabled,
    }
  }, { async: asyncLibraryConfig })
  const onSkippableSuites = createSkippableSuitesResponder(() => {
    const runIndex = skippableRequestCount++
    return skippableSuitesByRun?.[runIndex] ?? skippableSuites
  }, skippableSuitesCoverage)
  const onSessionFinish = (payload) => {
    sessionFinishEvents.push(payload)
    payload.onDone?.()
  }
  const onSuiteCoverage = (payload) => {
    suiteCoverageEvents.push(payload)
  }
  const onGetCoverage = ({ onDone }) => {
    onDone(untestedCoverage)
  }
  const noop = () => {}

  libraryConfigCh.subscribe(onLibraryConfig)
  knownTestsCh.subscribe(noop)
  skippableSuitesCh.subscribe(onSkippableSuites)
  testFinishCh.subscribe(noop)
  testSuiteStartCh.subscribe(noop)
  testSuiteFinishCh.subscribe(noop)
  testSuiteCodeCoverageCh.subscribe(onSuiteCoverage)
  testSessionStartCh.subscribe(noop)
  testSessionFinishCh.subscribe(onSessionFinish)
  if (untestedCoverage !== undefined) {
    getCodeCoverageCh.subscribe(onGetCoverage)
  }

  try {
    class FakeRunner extends EventEmitter {
      constructor (suite) {
        super()
        this.suite = suite
        this._grep = /.*/
        this._invert = false
        this.failures = 0
        this.stats = { failures: 0, tests: 1, pending: 0 }
      }

      run (callback) {
        this._done = callback
        return this
      }

      grepTotal (suite) {
        return suite.tests.length + suite.suites.reduce((sum, s) => sum + s.tests.length, 0)
      }

      runTests () {}
    }
    runnerHook.hook(FakeRunner, '10.8.0')

    const createFakeTest = (file, title) => ({
      file,
      title,
      fn: () => {},
      state: 'passed',
      timedOut: false,
      fullTitle: () => title,
      isPending: () => false,
      currentRetry: () => 0,
      retries: () => 0,
    })

    const createRootSuite = (runIndex) => {
      const statementIndex = statementByRun[runIndex] ?? 0
      const testA = createFakeTest(suiteAFile, 'passes a')
      const testB = createFakeTest(suiteBFile, 'passes b')
      const rootSuite = {
        root: true,
        file: undefined,
        suites: [],
        tests: [],
        _beforeAll: [],
        _afterAll: [],
        _beforeEach: [],
        _afterEach: [],
        _onlyTests: [],
        _onlySuites: [],
        hasOnly () { return false },
        run () {
          const mochaRunner = rootSuite._runner
          mochaRunner.emit('start')
          mochaRunner.emit('suite', rootSuite)
          if (useRootTest) {
            for (const test of rootSuite.tests) {
              liveFileCoverage.s[statementIndex]++
              mochaRunner.emit('test', test)
              mochaRunner.emit('pass', test)
              mochaRunner.emit('test end', test)
            }
          } else {
            for (const childSuite of rootSuite.suites) {
              mochaRunner.emit('suite', childSuite)
              for (const test of childSuite.tests) {
                liveFileCoverage.s[statementIndex]++
                mochaRunner.emit('test', test)
                mochaRunner.emit('pass', test)
                mochaRunner.emit('test end', test)
              }
              mochaRunner.emit('suite end', childSuite)
            }
          }
          mochaRunner.emit('suite end', rootSuite)
          mochaRunner.emit('end')
          mochaRunner._done?.(0)
        },
      }

      if (useRootTest) {
        rootSuite.tests = [testA]
      } else {
        rootSuite.suites = [
          {
            root: false,
            file: suiteAFile,
            pending: false,
            suites: [],
            tests: [testA],
            eachTest (fn) { this.tests.forEach(fn) },
          },
          {
            root: false,
            file: suiteBFile,
            pending: false,
            suites: [],
            tests: [testB],
            eachTest (fn) { this.tests.forEach(fn) },
          },
        ]
      }

      return rootSuite
    }

    class FakeMocha {
      constructor (runIndex) {
        this.options = { delay: false }
        this.files = useRootTest ? [suiteAFile] : [suiteAFile, suiteBFile]
        this.suite = createRootSuite(runIndex)
      }

      ui () {}

      run (callback) {
        const mochaRunner = new FakeRunner(this.suite)
        this.suite._runner = mochaRunner
        return mochaRunner.run(callback)
      }
    }
    mochaHook.hook(FakeMocha, '10.8.0')

    const startRun = (runIndex, onRunnerCreated) => {
      const startCoverageEventIndex = suiteCoverageEvents.length
      let resolveRun
      const promise = new Promise((resolve) => { resolveRun = resolve })
      const mochaRunner = new FakeMocha(runIndex).run(() => {
        resolveRun({
          suiteCoverageEvents: suiteCoverageEvents.slice(startCoverageEventIndex),
          sessionFinishEvent: sessionFinishEvents[runIndex],
          finalCoverage: structuredClone(global.__coverage__),
          preservedLiveCoverageRef: global.__coverage__[sourceFile] === liveFileCoverage,
        })
      })
      onRunnerCreated?.(mochaRunner)
      return promise
    }

    const runResults = []
    if (startSecondRunInEndListener) {
      let secondRunPromise
      const firstRunPromise = startRun(0, (firstRunner) => {
        firstRunner.on('end', () => {
          secondRunPromise = startRun(1)
        })
      })
      runResults.push(await firstRunPromise)
      assert.ok(secondRunPromise, 'second run should have started from first runner end listener')
      runResults.push(await secondRunPromise)
    } else {
      for (let i = 0; i < runCount; i++) {
        runResults.push(await startRun(i))
      }
    }

    const lastRun = runResults.at(-1)
    return {
      sourceFile,
      spies,
      suiteCoverageEvents: lastRun.suiteCoverageEvents,
      sessionFinishEvent: lastRun.sessionFinishEvent,
      finalCoverage: lastRun.finalCoverage,
      runResults,
    }
  } finally {
    if (originalCoverage === undefined) delete global.__coverage__
    else global.__coverage__ = originalCoverage
    libraryConfigCh.unsubscribe(onLibraryConfig)
    knownTestsCh.unsubscribe(noop)
    skippableSuitesCh.unsubscribe(onSkippableSuites)
    testFinishCh.unsubscribe(noop)
    testSuiteStartCh.unsubscribe(noop)
    testSuiteFinishCh.unsubscribe(noop)
    testSuiteCodeCoverageCh.unsubscribe(onSuiteCoverage)
    testSessionStartCh.unsubscribe(noop)
    testSessionFinishCh.unsubscribe(onSessionFinish)
    if (untestedCoverage !== undefined) {
      getCodeCoverageCh.unsubscribe(onGetCoverage)
    }
  }
}

async function runInCucumberInstrumentation ({
  isItrEnabled = true,
  isCodeCoverageEnabled = false,
  isCoverageReportUploadEnabled = false,
  isSuitesSkippingEnabled = false,
  skippableSuites = [],
  skippableSuitesByRun,
  skippableSuitesCoverage,
  untestedCoverage,
  mergeCoverageError,
  initialLine1Hits = 0,
  runCount = 1,
  statementByRun = [],
  throwOnRunIndex,
}) {
  const hooks = []
  const spies = {
    getCoveredFilesFromCoverage: sinon.spy(realTestUtils.getCoveredFilesFromCoverage),
    mergeCoverage: mergeCoverageError
      ? sinon.stub().throws(mergeCoverageError)
      : sinon.spy(realTestUtils.mergeCoverage),
    resetCoverage: sinon.spy(realTestUtils.resetCoverage),
  }
  const testUtilsProxy = {
    ...realTestUtils,
    ...spies,
  }

  proxyquire('../../../datadog-instrumentations/src/cucumber', {
    './helpers/instrument': {
      ...realInstrument,
      addHook (target, hook) { hooks.push({ target, hook }) },
    },
    '../../dd-trace/src/plugins/util/test': testUtilsProxy,
  })

  const coordinatorHook = hooks.find(({ target }) => target.file === 'lib/runtime/coordinator.js')
  const eventDataCollectorHook = hooks.find(({ target }) =>
    target.file === 'lib/formatter/helpers/event_data_collector.js'
  )
  const workerHook = hooks.find(({ target }) => target.file === 'lib/runtime/worker.js')
  const testCaseRunnerHook = hooks.find(({ target }) => target.file === 'lib/runtime/test_case_runner.js')

  const repoRoot = process.cwd()
  const sourceFile = join(repoRoot, 'src/math.js')
  const featureA = join(repoRoot, 'features/a.feature')
  const featureB = join(repoRoot, 'features/b.feature')
  const originalCoverage = global.__coverage__
  global.__coverage__ = createIstanbulCoverage(sourceFile, { line1Hits: initialLine1Hits, line2Hits: 0 })
  // Simulate Istanbul's memoized module coverage reference (`cov_xxx()`).
  const liveFileCoverage = global.__coverage__[sourceFile]

  const suiteCoverageEvents = []
  let sessionFinishEvent
  let currentRunIndex = 0
  let configRequestCount = 0
  let skippableRequestCount = 0

  const libraryConfigCh = channel('ci:cucumber:library-configuration')
  const skippableSuitesCh = channel('ci:cucumber:test-suite:skippable')
  const testSuiteStartCh = channel('ci:cucumber:test-suite:start')
  const testSuiteFinishCh = channel('ci:cucumber:test-suite:finish')
  const testSuiteCodeCoverageCh = channel('ci:cucumber:test-suite:code-coverage')
  const sessionStartCh = channel('ci:cucumber:session:start')
  const sessionFinishCh = channel('ci:cucumber:session:finish')
  const testStartCh = channel('ci:cucumber:test:start')
  const testFinishCh = channel('ci:cucumber:test:finish')
  const getCodeCoverageCh = channel('ci:nyc:get-coverage')

  const onLibraryConfig = createLibraryConfigResponder(repoRoot, () => {
    const runIndex = configRequestCount++
    const runSkippable = skippableSuitesByRun?.[runIndex]
    return {
      isItrEnabled,
      isCodeCoverageEnabled,
      isCoverageReportUploadEnabled,
      isSuitesSkippingEnabled: runSkippable ? true : isSuitesSkippingEnabled,
    }
  })
  const onSkippableSuites = createSkippableSuitesResponder(() => {
    const runIndex = skippableRequestCount++
    return skippableSuitesByRun?.[runIndex] ?? skippableSuites
  }, skippableSuitesCoverage)
  const onSessionFinish = (payload) => {
    sessionFinishEvent = payload
    payload.onDone?.()
  }
  const onSuiteCoverage = (payload) => {
    suiteCoverageEvents.push(payload)
  }
  const onGetCoverage = ({ onDone }) => {
    onDone(untestedCoverage)
  }
  const noop = () => {}

  libraryConfigCh.subscribe(onLibraryConfig)
  skippableSuitesCh.subscribe(onSkippableSuites)
  testSuiteStartCh.subscribe(noop)
  testSuiteFinishCh.subscribe(noop)
  testSuiteCodeCoverageCh.subscribe(onSuiteCoverage)
  sessionStartCh.subscribe(noop)
  sessionFinishCh.subscribe(onSessionFinish)
  testStartCh.subscribe(noop)
  testFinishCh.subscribe(noop)
  if (untestedCoverage !== undefined) {
    getCodeCoverageCh.subscribe(onGetCoverage)
  }

  try {
    class FakeEventDataCollector {
      parseEnvelope () {}
      getTestCaseAttempts () {
        return [{ worstTestStepResult: { status: 'PASSED' } }]
      }
    }
    eventDataCollectorHook.hook({ default: FakeEventDataCollector }, '11.2.0')
    new FakeEventDataCollector().parseEnvelope({})

    class FakeTestCaseRunner {
      constructor (pickle) {
        this.pickle = pickle
        this.gherkinDocument = { uri: pickle.uri, feature: { name: 'Math', children: [] } }
        this.retries = 0
        this.maxAttempts = 1
        this.currentAttempt = 1
      }

      async run () {
        return this.runAttempt(0, false)
      }

      async runAttempt () {
        return { status: 'PASSED' }
      }

      async runStep () {}

      getWorstStepResult () {
        return { status: 'PASSED' }
      }
    }
    testCaseRunnerHook.hook({ default: FakeTestCaseRunner }, '11.2.0')

    class FakeWorker {
      constructor () {
        this.options = { retry: 0, dryRun: false }
        this.supportCodeLibrary = { stepDefinitions: [] }
      }

      async runTestCase ({ pickle }) {
        const statementIndex = statementByRun[currentRunIndex] ?? 0
        liveFileCoverage.s[statementIndex]++
        const runner = new FakeTestCaseRunner(pickle)
        await runner.run()
        return true
      }
    }
    workerHook.hook({ Worker: FakeWorker }, '11.2.0')

    const makeSourcedPickle = (id, uri, name) => ({
      gherkinDocument: { uri, feature: { name: 'Math', children: [] } },
      pickle: { id, uri, name, tags: [], astNodeIds: [] },
    })

    class FakeCoordinator {
      constructor () {
        this.options = { retry: 0 }
        this.sourcedPickles = [
          makeSourcedPickle('p-a', featureA, 'scenario a'),
          makeSourcedPickle('p-b', featureB, 'scenario b'),
        ]
      }

      async run () {
        if (throwOnRunIndex === currentRunIndex) {
          throw new Error('cucumber start failed')
        }
        const worker = new FakeWorker()
        for (const sourcedPickle of this.sourcedPickles) {
          await worker.runTestCase(sourcedPickle)
        }
        return true
      }
    }
    coordinatorHook.hook({ Coordinator: FakeCoordinator }, '11.2.0')

    const runResults = []
    for (let i = 0; i < runCount; i++) {
      currentRunIndex = i
      const startCoverageEventIndex = suiteCoverageEvents.length
      sessionFinishEvent = undefined
      new FakeEventDataCollector().parseEnvelope({})
      let error
      try {
        await new FakeCoordinator().run()
      } catch (err) {
        error = err
      }
      runResults.push({
        error,
        suiteCoverageEvents: suiteCoverageEvents.slice(startCoverageEventIndex),
        sessionFinishEvent,
        finalCoverage: structuredClone(global.__coverage__),
        preservedLiveCoverageRef: global.__coverage__[sourceFile] === liveFileCoverage,
      })
    }

    const lastRun = runResults.at(-1)
    return {
      sourceFile,
      spies,
      suiteCoverageEvents: lastRun.suiteCoverageEvents,
      sessionFinishEvent: lastRun.sessionFinishEvent,
      finalCoverage: lastRun.finalCoverage,
      runResults,
    }
  } finally {
    if (originalCoverage === undefined) delete global.__coverage__
    else global.__coverage__ = originalCoverage
    libraryConfigCh.unsubscribe(onLibraryConfig)
    skippableSuitesCh.unsubscribe(onSkippableSuites)
    testSuiteStartCh.unsubscribe(noop)
    testSuiteFinishCh.unsubscribe(noop)
    testSuiteCodeCoverageCh.unsubscribe(onSuiteCoverage)
    sessionStartCh.unsubscribe(noop)
    sessionFinishCh.unsubscribe(onSessionFinish)
    testStartCh.unsubscribe(noop)
    testFinishCh.unsubscribe(noop)
    if (untestedCoverage !== undefined) {
      getCodeCoverageCh.unsubscribe(onGetCoverage)
    }
  }
}

function runCypressSupportAfterEach (options) {
  const run = createCypressSupport(options)
  return run(options.coverageData, { skip: options.shouldSkip })
}

/** @param {{ shouldCollectCoverage?: boolean, coverageFormat?: string | null, testIsolation?: boolean }} [options] */
function createCypressSupport ({
  shouldCollectCoverage = true, coverageFormat = 'statements', testIsolation = false,
} = {}) {
  const supportPath = require.resolve('../../../datadog-plugin-cypress/src/support.mjs')
  const source = fs.readFileSync(supportPath, 'utf8')
    .replace(/^export default function initializeBrowserSupport/m, 'function initializeBrowserSupport')

  const cypressEvents = new Map()
  const hooks = {}
  const taskCalls = []
  let coverageReads = 0
  let coverageData
  let shouldSkip

  const fakeWindow = {}
  Object.defineProperty(fakeWindow, '__coverage__', {
    configurable: true,
    enumerable: true,
    get () {
      coverageReads++
      return coverageData
    },
  })

  const rootSuite = {
    file: 'cypress/e2e/spec.cy.js',
    eachTest () {},
  }
  const runner = {
    suite: { ctx: {} },
    currentRunnable: { invocationDetails: { line: 10, stack: '' } },
  }

  const context = createContext({
    Event: class FakeEvent {
      constructor (type) { this.type = type }
    },
    Cypress: {
      _: { isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
      config: key => key === 'testIsolation' ? testIsolation : 0,
      spec: { absolute: '/repo/cypress/e2e/spec.cy.js' },
      mocha: {
        getRootSuite: () => rootSuite,
        getRunner: () => runner,
      },
      Commands: { add () {}, overwrite () {} },
      on (event, fn) {
        const list = cypressEvents.get(event) || []
        list.push(fn)
        cypressEvents.set(event, list)
      },
    },
    cy: {
      task (name, payload) {
        taskCalls.push({ name, payload })
        const result = name === 'dd:testSuiteStart'
          ? { shouldCollectCoverage, coverageFormat, isTextTerminal: true }
          : { shouldSkip }
        return {
          then (cb) {
            cb(result)
            return this
          },
        }
      },
      wait () {},
    },
    before: fn => { hooks.before = fn },
    beforeEach: fn => { hooks.beforeEach = fn },
    after: fn => { hooks.after = fn },
    afterEach: fn => { hooks.afterEach = fn },
  })

  runInContext(`${source}\ninitializeBrowserSupport()`, context)

  hooks.before()
  for (const listener of cypressEvents.get('window:load') || []) {
    listener(fakeWindow)
  }

  return (data, { skip = false, reload = false, id = 'r2', state = 'passed', execute } = {}) => {
    taskCalls.length = 0
    coverageReads = 0
    coverageData = data
    shouldSkip = skip
    const currentTest = {
      id,
      title: 'renders app',
      state,
      duration: 15,
      fullTitle: () => 'app renders app',
    }
    runner.suite.ctx.currentTest = currentTest
    hooks.beforeEach.call({ currentTest, skip () {} })
    for (const listener of cypressEvents.get('runnable:after:run:async') || []) {
      listener({}, { type: 'hook', hookName: 'before each', ctx: { currentTest } })
    }
    if (reload) {
      for (const listener of cypressEvents.get('window:load')) listener(fakeWindow)
    }
    if (!skip) execute?.()
    hooks.afterEach()
    return {
      coverageReads,
      afterEachCall: taskCalls.find(call => call.name === 'dd:afterEach'),
    }
  }
}

describe('TIA code coverage gating before collection', () => {
  afterEach(() => {
    sinon.restore()
  })

  for (const [framework, run, suite] of [
    ['Mocha', runInMochaInstrumentation, 'test/b.spec.js'],
    ['Cucumber', runInCucumberInstrumentation, 'features/b.feature'],
  ]) {
    it(`${framework} counts only local skips and clears the selection on an empty response`, async () => {
      const { runResults: [partial, complete] } = await run({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: true,
        skippableSuitesByRun: [[suite, suite, 'outside-this-run'], []],
        runCount: 2,
      })

      assert.strictEqual(partial.sessionFinishEvent.numSkippedSuites, 1)
      assert.strictEqual(partial.suiteCoverageEvents.length, 1)
      // Without backfill the percentage is unknown, but executable lines must still be reported.
      assert.strictEqual(partial.sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      const files = [{ filename: 'src/math.js', bitmap: Buffer.from([6]) }]
      assert.deepStrictEqual(partial.sessionFinishEvent.testSessionCoverageFiles, files)

      assert.strictEqual(complete.sessionFinishEvent.numSkippedSuites, 0)
      assert.strictEqual(complete.suiteCoverageEvents.length, 2)
      assert.strictEqual(complete.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.deepStrictEqual(complete.sessionFinishEvent.testSessionCoverageFiles, files)
    })
  }

  describe('Mocha', () => {
    it('skips per-suite bitmap extraction and resets when isCodeCoverageEnabled is false without skips', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        isSuitesSkippingEnabled: false,
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      sinon.assert.calledOnce(result.spies.mergeCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.sessionFinishEvent.testSessionCoverageFiles, undefined)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
    })

    it('skips per-suite and session coverage work when disabled with TIA skips and no report upload', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        isSuitesSkippingEnabled: true,
        skippableSuites: ['test/b.spec.js'],
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      sinon.assert.notCalled(result.spies.mergeCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      assert.strictEqual(result.sessionFinishEvent.testSessionCoverageFiles, undefined)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
    })

    it('skips per-suite coverage for top-level root tests when isCodeCoverageEnabled is false', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        useRootTest: true,
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
    })

    it('preserves session backfill and local coverage when report upload is enabled', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: true,
        isSuitesSkippingEnabled: true,
        skippableSuites: ['test/b.spec.js'],
        skippableSuitesCoverage: {
          'src/math.js': getLinesBitmapBase64([2]),
        },
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 100)
      assert.ok(result.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[1], 1)
    })

    it('collects per-suite coverage and restores merged coverage when isCodeCoverageEnabled is true', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
      })

      sinon.assert.calledTwice(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.calledTwice(result.spies.resetCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 2)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
    })

    it('merges untested nyc --all coverage while keeping executed hits when disabled', async () => {
      const unusedFile = join(process.cwd(), 'src/unused.js')
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        untestedCoverage: createCoverageMap(createIstanbulCoverage(unusedFile, { line1Hits: 0, line2Hits: 0 })),
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 25)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
      assert.strictEqual(result.finalCoverage[unusedFile].s[0], 0)
    })

    it('preserves global.__coverage__ if session coverage merging throws when disabled', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        mergeCoverageError: new Error('merge failed'),
      })

      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
    })

    it('preserves live Istanbul counters and separates suite coverage across serial in-process reruns', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: true,
        runCount: 2,
        statementByRun: [0, 1],
      })

      assert.strictEqual(result.runResults.length, 2)
      const [run1, run2] = result.runResults

      assert.strictEqual(run1.preservedLiveCoverageRef, true)
      assert.strictEqual(run1.suiteCoverageEvents.length, 2)
      for (const event of run1.suiteCoverageEvents) {
        const file = event.coverageFiles.find(entry => entry.filename === result.sourceFile)
        assert.ok(file)
        assert.strictEqual(bitmapHasLine(file.bitmap, 1), true)
        assert.strictEqual(bitmapHasLine(file.bitmap, 2), false)
      }
      assert.strictEqual(run1.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.ok(run1.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
      assert.deepStrictEqual(run1.finalCoverage[result.sourceFile].s, { 0: 2, 1: 0 })

      assert.strictEqual(run2.preservedLiveCoverageRef, true)
      assert.strictEqual(run2.suiteCoverageEvents.length, 2)
      for (const event of run2.suiteCoverageEvents) {
        const file = event.coverageFiles.find(entry => entry.filename === result.sourceFile)
        assert.ok(file)
        assert.strictEqual(bitmapHasLine(file.bitmap, 1), false)
        assert.strictEqual(bitmapHasLine(file.bitmap, 2), true)
      }
      assert.strictEqual(run2.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.ok(run2.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
      assert.deepStrictEqual(run2.finalCoverage[result.sourceFile].s, { 0: 2, 1: 2 })
    })

    for (const asyncLibraryConfig of [false, true]) {
      it(`keeps runner coverage when end listener starts a rerun (async=${asyncLibraryConfig})`, async () => {
        const result = await runInMochaInstrumentation({
          isCodeCoverageEnabled: true,
          isCoverageReportUploadEnabled: true,
          statementByRun: [0, 1],
          startSecondRunInEndListener: true,
          asyncLibraryConfig,
        })

        assert.strictEqual(result.runResults.length, 2)
        const [run1, run2] = result.runResults

        assert.strictEqual(run1.preservedLiveCoverageRef, true)
        assert.strictEqual(run1.suiteCoverageEvents.length, 2)
        assert.strictEqual(run1.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
        assert.ok(run1.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))

        assert.strictEqual(run2.preservedLiveCoverageRef, true)
        assert.strictEqual(run2.suiteCoverageEvents.length, 2)
        for (const event of run2.suiteCoverageEvents) {
          const file = event.coverageFiles.find(entry => entry.filename === result.sourceFile)
          assert.ok(file)
          assert.strictEqual(bitmapHasLine(file.bitmap, 1), false)
          assert.strictEqual(bitmapHasLine(file.bitmap, 2), true)
        }
        assert.strictEqual(run2.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
        assert.ok(run2.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
        assert.deepStrictEqual(run2.finalCoverage[result.sourceFile].s, { 0: 2, 1: 2 })
      })
    }

    it('preserves prior session totals when a second Mocha run skips all suites', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
        runCount: 2,
        skippableSuitesByRun: [[], ['test/a.spec.js', 'test/b.spec.js']],
      })

      assert.strictEqual(result.runResults[0].sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.runResults[1].suiteCoverageEvents.length, 0)
      assert.strictEqual(result.runResults[1].sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      assert.strictEqual(result.runResults[1].preservedLiveCoverageRef, true)
      assert.deepStrictEqual(result.runResults[1].finalCoverage[result.sourceFile].s, { 0: 2, 1: 0 })
    })

    it('does not erase global.__coverage__ when TIA coverage is enabled and all suites are skipped', async () => {
      const result = await runInMochaInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
        isSuitesSkippingEnabled: true,
        skippableSuites: ['test/a.spec.js', 'test/b.spec.js'],
        initialLine1Hits: 1,
      })

      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
    })
  })

  describe('Cucumber', () => {
    it('skips per-suite bitmap extraction and resets when isCodeCoverageEnabled is false without skips', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        isSuitesSkippingEnabled: false,
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      sinon.assert.calledOnce(result.spies.mergeCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.sessionFinishEvent.testSessionCoverageFiles, undefined)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
    })

    it('skips per-suite and session coverage work when disabled with TIA skips and no report upload', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        isSuitesSkippingEnabled: true,
        skippableSuites: ['features/b.feature'],
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      sinon.assert.notCalled(result.spies.mergeCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      assert.strictEqual(result.sessionFinishEvent.testSessionCoverageFiles, undefined)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
    })

    it('preserves session backfill and local coverage when report upload is enabled', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: true,
        isSuitesSkippingEnabled: true,
        skippableSuites: ['features/b.feature'],
        skippableSuitesCoverage: {
          'src/math.js': getLinesBitmapBase64([2]),
        },
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.notCalled(result.spies.resetCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 100)
      assert.ok(result.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[1], 1)
    })

    it('collects per-suite coverage and restores merged coverage when isCodeCoverageEnabled is true', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
      })

      sinon.assert.calledTwice(result.spies.getCoveredFilesFromCoverage)
      sinon.assert.calledTwice(result.spies.resetCoverage)
      assert.strictEqual(result.suiteCoverageEvents.length, 2)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
    })

    it('merges untested nyc --all coverage while keeping executed hits when disabled', async () => {
      const unusedFile = join(process.cwd(), 'src/unused.js')
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        untestedCoverage: createCoverageMap(createIstanbulCoverage(unusedFile, { line1Hits: 0, line2Hits: 0 })),
      })

      sinon.assert.notCalled(result.spies.getCoveredFilesFromCoverage)
      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, 25)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
      assert.strictEqual(result.finalCoverage[unusedFile].s[0], 0)
    })

    it('preserves global.__coverage__ if session coverage merging throws when disabled', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: false,
        isCoverageReportUploadEnabled: false,
        mergeCoverageError: new Error('merge failed'),
      })

      assert.strictEqual(result.sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 2)
    })

    it('preserves live Istanbul counters and separates suite coverage across serial in-process reruns', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: true,
        runCount: 2,
        statementByRun: [0, 1],
      })

      assert.strictEqual(result.runResults.length, 2)
      const [run1, run2] = result.runResults

      assert.strictEqual(run1.preservedLiveCoverageRef, true)
      assert.strictEqual(run1.suiteCoverageEvents.length, 2)
      for (const event of run1.suiteCoverageEvents) {
        const file = event.coverageFiles.find(entry => entry.filename === result.sourceFile)
        assert.ok(file)
        assert.strictEqual(bitmapHasLine(file.bitmap, 1), true)
        assert.strictEqual(bitmapHasLine(file.bitmap, 2), false)
      }
      assert.strictEqual(run1.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.ok(run1.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
      assert.deepStrictEqual(run1.finalCoverage[result.sourceFile].s, { 0: 2, 1: 0 })

      assert.strictEqual(run2.preservedLiveCoverageRef, true)
      assert.strictEqual(run2.suiteCoverageEvents.length, 2)
      for (const event of run2.suiteCoverageEvents) {
        const file = event.coverageFiles.find(entry => entry.filename === result.sourceFile)
        assert.ok(file)
        assert.strictEqual(bitmapHasLine(file.bitmap, 1), false)
        assert.strictEqual(bitmapHasLine(file.bitmap, 2), true)
      }
      assert.strictEqual(run2.sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.ok(run2.sessionFinishEvent.testSessionCoverageFiles.some(file => file.filename === 'src/math.js'))
      assert.deepStrictEqual(run2.finalCoverage[result.sourceFile].s, { 0: 2, 1: 2 })
    })

    it('preserves prior session totals when a second Cucumber run throws during execution', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
        runCount: 2,
        throwOnRunIndex: 1,
      })

      assert.strictEqual(result.runResults[0].sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.runResults[1].error?.message, 'cucumber start failed')
      assert.strictEqual(result.runResults[1].preservedLiveCoverageRef, true)
      assert.deepStrictEqual(result.runResults[1].finalCoverage[result.sourceFile].s, { 0: 2, 1: 0 })
    })

    it('preserves prior session totals when a second Cucumber run skips all suites', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
        runCount: 2,
        skippableSuitesByRun: [[], ['features/a.feature', 'features/b.feature']],
      })

      assert.strictEqual(result.runResults[0].sessionFinishEvent.testCodeCoverageLinesTotal, 50)
      assert.strictEqual(result.runResults[1].suiteCoverageEvents.length, 0)
      assert.strictEqual(result.runResults[1].sessionFinishEvent.testCodeCoverageLinesTotal, undefined)
      assert.strictEqual(result.runResults[1].preservedLiveCoverageRef, true)
      assert.deepStrictEqual(result.runResults[1].finalCoverage[result.sourceFile].s, { 0: 2, 1: 0 })
    })

    it('does not erase global.__coverage__ when TIA coverage is enabled and all suites are skipped', async () => {
      const result = await runInCucumberInstrumentation({
        isCodeCoverageEnabled: true,
        isCoverageReportUploadEnabled: false,
        isSuitesSkippingEnabled: true,
        skippableSuites: ['features/a.feature', 'features/b.feature'],
        initialLine1Hits: 1,
      })

      assert.strictEqual(result.suiteCoverageEvents.length, 0)
      assert.strictEqual(result.finalCoverage[result.sourceFile].s[0], 1)
    })
  })

  describe('Cypress', () => {
    it('sets shouldCollectCoverage in dd:testSuiteStart only when TIA coverage or report upload is enabled', () => {
      const CypressPlugin = proxyquire('../../../datadog-plugin-cypress/src/cypress-plugin', {})
      CypressPlugin.cypressConfig = { isTextTerminal: true }
      CypressPlugin.getTestSuiteSpan = sinon.stub().returns({
        context: () => ({ _traceId: '1', _spanId: '2' }),
      })

      const tasks = CypressPlugin.getTasks()
      const args = { testSuite: 'cypress/e2e/spec.cy.js', testSuiteAbsolutePath: '/repo/cypress/e2e/spec.cy.js' }

      CypressPlugin.isCodeCoverageEnabled = false
      CypressPlugin.isCoverageReportUploadEnabled = false
      assert.strictEqual(tasks['dd:testSuiteStart'](args).shouldCollectCoverage, false)

      CypressPlugin.isCodeCoverageEnabled = true
      CypressPlugin.isCoverageReportUploadEnabled = false
      assert.strictEqual(tasks['dd:testSuiteStart'](args).shouldCollectCoverage, true)

      CypressPlugin.isCodeCoverageEnabled = false
      CypressPlugin.isCoverageReportUploadEnabled = true
      assert.strictEqual(tasks['dd:testSuiteStart'](args).shouldCollectCoverage, true)
    })

    it('preserves the test result when the coverage task payload cannot be decoded', () => {
      const plugin = proxyquire('../../../datadog-plugin-cypress/src/cypress-plugin', {})
      const exportCoverage = sinon.spy()
      const tags = {}
      plugin.cypressConfig = { isTextTerminal: true }
      plugin.isCodeCoverageEnabled = true
      plugin.tracer = { _tracer: { _exporter: { exportCoverage } } }
      plugin.getTestSuiteSpan = () => ({ context: () => ({ _traceId: '1', _spanId: '2' }) })
      plugin.getTestSpan = () => ({
        context: () => ({ toTraceId: () => '1', getTags: () => tags }),
        setTag (key, value) { tags[key] = value },
      })
      const tasks = plugin.getTasks()
      const test = { testSuite: 'app.cy.js', testId: 'r1', testName: 'fails', state: 'failed', error: new Error('app') }
      const config = tasks['dd:testSuiteStart']({ testSuite: test.testSuite })
      assert.strictEqual(config.coverageFormat, 'statements')
      tasks['dd:beforeEach'](test)
      tasks['dd:afterEach']({ test, coverage: '[' })
      assert.strictEqual(tags[realTestUtils.TEST_STATUS], 'fail')
      assert.strictEqual(tags.error, test.error)
      sinon.assert.notCalled(exportCoverage)
    })

    it('does not read or send window.__coverage__ in dd:afterEach when shouldCollectCoverage is false', () => {
      const coverageData = { '/app/src/index.js': { path: '/app/src/index.js', s: { 0: 1 } } }
      const { coverageReads, afterEachCall } = runCypressSupportAfterEach({
        shouldCollectCoverage: false,
        coverageData,
      })

      assert.strictEqual(coverageReads, 0)
      assert.ok(afterEachCall)
      assert.strictEqual(afterEachCall.payload.coverage, undefined)
    })

    it('does not read coverage or send a redundant task for a Datadog runtime skip', () => {
      const { coverageReads, afterEachCall } = runCypressSupportAfterEach({ shouldSkip: true })
      assert.strictEqual(coverageReads, 0)
      assert.strictEqual(afterEachCall, undefined)
    })

    it('snapshots only statements without modifying the live Istanbul object', () => {
      const filename = '/app/src/index.js'
      const coverageData = createIstanbulCoverage(filename)
      coverageData[filename].inputSourceMap = { sourcesContent: ['not part of line coverage'] }
      const { coverageReads, afterEachCall } = runCypressSupportAfterEach({ coverageData })
      assert.strictEqual(coverageReads, 1)
      assert.strictEqual(coverageData[filename].s[0], 1)
      const snapshot = afterEachCall.payload.coverage
      assert.strictEqual(typeof snapshot, 'string')
      assert.ok(!snapshot.includes('sourcesContent'))
      coverageData[filename].s[0] = 0
      assert.deepStrictEqual(collectCoverage(snapshot, undefined, true), [{ filename, bitmap: Buffer.from([2]) }])
    })

    it('attributes repeated hits to retries without carrying over unchanged counters or counting skips', () => {
      const run = createCypressSupport()
      const filename = 'src/index.js'
      const data = createIstanbulCoverage(filename, { line1Hits: 2, line2Hits: 1 })
      const session = createCoverageMap()
      const first = run(data, { state: 'failed' })
      assert.deepStrictEqual(collectCoverage(first.afterEachCall.payload.coverage, session, true), [
        { filename, bitmap: Buffer.from([6]) },
      ])
      data[filename].s[0]++
      const retry = run(data)
      assert.deepStrictEqual(collectCoverage(retry.afterEachCall.payload.coverage, session, true), [
        { filename, bitmap: Buffer.from([2]) },
      ])

      const skipped = run(data, { id: 'skipped', skip: true })
      assert.strictEqual(skipped.coverageReads, 0)
      assert.strictEqual(skipped.afterEachCall, undefined)
      const unchanged = run(data, { id: 'next' })
      assert.deepStrictEqual(collectCoverage(unchanged.afterEachCall.payload.coverage, session, true), [])
      assert.deepStrictEqual(data[filename].s, { 0: 3, 1: 1 })
      assert.deepStrictEqual(session.fileCoverageFor(filename).s, { 0: 3, 1: 1 })
    })

    it('starts fresh after navigation, coverage replacement or a counter decreasing in place', () => {
      const run = createCypressSupport()
      const filename = 'src/index.js'
      const data = createIstanbulCoverage(filename, { line1Hits: 3 })
      const expected = [{ filename, bitmap: Buffer.from([2]) }]
      const covered = result => collectCoverage(result.afterEachCall.payload.coverage, undefined, true)
      assert.deepStrictEqual(covered(run(data)), expected)
      assert.deepStrictEqual(covered(run(data, { reload: true })), expected)
      data[filename].s[0] = 1
      assert.deepStrictEqual(covered(run(data)), expected)
      data[filename].s = { 0: 1, 1: 0 }
      assert.deepStrictEqual(covered(run(data)), expected)
      assert.deepStrictEqual(covered(run({ ...data })), expected)
    })

    it('observes a reset before the test restores the same count, without losing ordinary setup hits', () => {
      const run = createCypressSupport()
      const data = { ...createIstanbulCoverage('reset.js'), ...createIstanbulCoverage('setup.js') }
      run(data)
      data['reset.js'].s[0] = 0
      data['setup.js'].s[1]++
      const { afterEachCall } = run(data, { execute: () => { data['reset.js'].s[0]++ } })

      assert.deepStrictEqual(collectCoverage(afterEachCall.payload.coverage, undefined, true), [
        { filename: 'reset.js', bitmap: Buffer.from([2]) },
        { filename: 'setup.js', bitmap: Buffer.from([4]) },
      ])
    })

    it('keeps re-executed lines when another counter in the same file reveals a reset', () => {
      const run = createCypressSupport()
      const filename = 'src/index.js'
      const data = {
        ...createIstanbulCoverage(filename, { line2Hits: 1 }),
        ...createIstanbulCoverage('src/unchanged.js'),
      }
      const session = createCoverageMap()
      const collect = execute => collectCoverage(run(data, { execute }).afterEachCall.payload.coverage, session, true)
      collect()

      // The file was reset and its first statement executed again between observations.
      const files = collect(() => { data[filename].s[1] = 0 })
      assert.deepStrictEqual(files, [{ filename, bitmap: Buffer.from([2]) }])
      assert.deepStrictEqual(collect(), [])
      assert.deepStrictEqual(session.fileCoverageFor(filename).s, { 0: 2, 1: 1 })
      assert.deepStrictEqual(session.fileCoverageFor('src/unchanged.js').s, { 0: 1, 1: 0 })
    })

    it('matches sparse counters by ID and range when the shared layout changes', () => {
      const run = createCypressSupport()
      const filename = 'src/index.js'
      const data = createIstanbulCoverage(filename)
      const { s, statementMap } = data[filename]
      s[9] = 1
      statementMap[9] = { start: { line: 7, column: 0 }, end: { line: 7, column: 4 } }
      run(data)
      statementMap[0].end.column++
      statementMap[3] = { start: { line: 4, column: 0 }, end: { line: 4, column: 2 } }
      s[3] = 1
      const { afterEachCall } = run(data)
      assert.deepStrictEqual(collectCoverage(afterEachCall.payload.coverage, undefined, true), [
        { filename, bitmap: Buffer.from([18]) },
      ])
    })

    it('keeps executable lines and session totals when collecting only a report on a shared page', () => {
      const run = createCypressSupport()
      const filename = 'src/index.js'
      const data = createIstanbulCoverage(filename)
      const session = createCoverageMap()
      for (const hits of [0, 1, 1]) {
        data[filename].s[1] = hits
        const { afterEachCall } = run(data)
        assert.strictEqual(collectCoverage(afterEachCall.payload.coverage, session, false), undefined)
      }
      assert.deepStrictEqual(session.fileCoverageFor(filename).s, { 0: 1, 1: 1 })
      assert.deepStrictEqual(realTestUtils.getTestCoverageLinesData(session, undefined, undefined, true), {
        percentage: 100, executableFiles: [{ filename, bitmap: Buffer.from([6]) }],
      })
    })

    it('keeps the original task format for a legacy plugin and accepts legacy support payloads', () => {
      const coverageData = createIstanbulCoverage('/app/src/index.js')
      const { afterEachCall } = runCypressSupportAfterEach({ coverageData, coverageFormat: null })
      assert.strictEqual(afterEachCall.payload.coverage, coverageData)
      const session = createCoverageMap()
      const files = collectCoverage(coverageData, session, true)
      assert.deepStrictEqual(files, realTestUtils.getCoveredFilesFromCoverage(coverageData))
      assert.strictEqual(realTestUtils.getTestCoverageLinesPercentage(session), 50)
    })

    it('still completes the test when the application exposes malformed coverage', () => {
      const { afterEachCall } = runCypressSupportAfterEach({ coverageData: { 'broken.js': {} } })
      assert.strictEqual(afterEachCall.payload.coverage, undefined)
      assert.strictEqual(afterEachCall.payload.test.state, 'passed')
    })

    it('keeps attempts separate and merges identical, shifted, and overlapping ranges like Istanbul', () => {
      const filename = 'src/index.js'
      const session = createCoverageMap()
      const reference = createCoverageMap()
      const first = createIstanbulCoverage(filename)
      const second = createIstanbulCoverage(filename, { line1Hits: 0, line2Hits: 1 })
      const shifted = createIstanbulCoverage(filename, { line1Hits: 0, line2Hits: 1 })
      shifted[filename].statementMap[0].start.column = 1
      shifted[filename].statementMap[1].end.line = 8
      // Istanbul credits the new line inside the previously covered range, unlike a bitmap union.
      const nested = createIstanbulCoverage(filename, { line1Hits: 0, line2Hits: 0 })
      nested[filename].statementMap[1].start.line = 7
      nested[filename].statementMap[1].end.line = 7
      const placeholder = createIstanbulCoverage(filename)
      placeholder[filename].all = true
      for (const coverageData of [placeholder, first, second, shifted, nested]) {
        const { afterEachCall } = runCypressSupportAfterEach({ coverageData })
        const actual = collectCoverage(afterEachCall.payload.coverage, session, true)
        realTestUtils.mergeCoverage(coverageData, reference)
        assert.deepStrictEqual(actual, realTestUtils.getCoveredFilesFromCoverage(coverageData))
        assert.deepStrictEqual(
          realTestUtils.getTestCoverageLinesData(session, undefined, undefined, true),
          realTestUtils.getTestCoverageLinesData(reference, undefined, undefined, true)
        )
      }
    })

    it('preserves sparse statement IDs and duplicate lines for report-only coverage', () => {
      const filename = 'src/index.js'
      const coverageData = createIstanbulCoverage(filename)
      const { statementMap, s } = coverageData[filename]
      statementMap[9] = { start: { line: 2, column: 11 }, end: { line: 2, column: 12 } }
      s[9] = 1
      const { afterEachCall } = runCypressSupportAfterEach({ coverageData })
      const session = createCoverageMap()
      assert.strictEqual(collectCoverage(afterEachCall.payload.coverage, session, false), undefined)
      assert.strictEqual(realTestUtils.getTestCoverageLinesPercentage(session), 100)
    })
  })
})
