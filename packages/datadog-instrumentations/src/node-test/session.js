'use strict'

const path = require('node:path')
const { fileURLToPath } = require('node:url')

const { getChannelPromise } = require('../helpers/channel')
const { channel } = require('../helpers/instrument')
const log = require('../../../dd-trace/src/log')
const {
  NODE_TEST_WORKER_COVERAGE_PAYLOAD_CODE,
  NODE_TEST_WORKER_EMPTY_PAYLOAD_CODE,
  NODE_TEST_WORKER_ERROR_PAYLOAD_CODE,
  NODE_TEST_WORKER_LOGS_PAYLOAD_CODE,
  NODE_TEST_WORKER_TELEMETRY_PAYLOAD_CODE,
  NODE_TEST_WORKER_TRACE_PAYLOAD_CODE,
  TEST_FINAL_STATUS,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_NAME,
  TEST_STATUS,
  collectTestOptimizationSummariesFromTraces,
  getTestOptimizationIdentity,
  isMarkedAsUnskippable,
  logTestOptimizationSummary,
  recordAttemptToFixExecution,
  recordTestManagementExecution,
} = require('../../../dd-trace/src/plugins/util/test')
const {
  fetchConfiguration,
  getDefaultConfiguration,
  getSuiteConfiguration,
  hasAttemptToFix,
  realpath,
} = require('./configuration')
const { startFileProcess } = require('./file-process')
const {
  dateNow,
  delayForcedExit,
  getFailedRootHooks,
  getTestError,
  hasNoTests,
  hasOnlyRunHooks,
  holdReporterEnd,
  isFileTest,
  isFilteredTest,
  isWatching,
  noop,
  realSetImmediate,
  replaceFunction,
} = require('./internals')

const sessionStartCh = channel('ci:node-test:session:start')
const sessionFinishCh = channel('ci:node-test:session:finish')
const testSuiteStartCh = channel('ci:node-test:test-suite:start')
const testSuiteFinishCh = channel('ci:node-test:test-suite:finish')
const testSuiteCoverageCh = channel('ci:node-test:test-suite:coverage')
const coverageReportCh = channel('ci:node-test:coverage-report')
const logSubmissionFlushCh = channel('ci:log-submission:flush')
const workerReportTraceCh = channel('ci:node-test:worker-report:trace')
const workerReportLogsCh = channel('ci:node-test:worker-report:logs')
const workerReportTelemetryCh = channel('ci:node-test:worker-report:telemetry')
// Node.js publishes it for every `import()`, which is also how it loads test files into its own process.
const moduleImportCh = channel('tracing:module.import:start')

const { beforeExitHandlers } = globalThis[Symbol.for('dd-trace')] ?? {}

const SKIPPED_BY_TIA_MESSAGE = 'Skipped by Datadog Test Impact Analysis'

const frameworkVersion = process.versions.node

/**
 * @typedef {import('./internals').NodeTest} NodeTest
 *
 * @typedef {import('./runner').RunnerSuite & {
 *   currentStore: { testSuiteSpan?: object },
 *   finishTime?: number,
 *   hasExecutedTests: boolean,
 *   hasFailedTests: boolean,
 *   hasTests: boolean,
 *   isEmpty: boolean,
 *   placeholder?: NodeTest,
 *   nodeSuiteError?: Error,
 *   processError?: Error
 * }} Suite
 */

function getCommand () {
  const args = process.argv.slice(1).map(arg => {
    return path.isAbsolute(arg) ? path.relative(process.cwd(), arg) || '.' : arg
  })
  return ['node', ...process.execArgv, ...args].join(' ')
}

/**
 * @param {NodeTest} test
 */
function getFileTestPath (test) {
  // `loc` is relative to the directory of this process, even if `run` uses another one.
  return path.resolve(test.root.config?.cwd ?? process.cwd(), test.name)
}

/**
 * The files that `run` loaded into this process from another directory, for the tests that they declare.
 *
 * @type {WeakMap<NodeTest, string>}
 */
const loadedFiles = new WeakMap()

/**
 * Returns the file that declares a test that runs in this process.
 *
 * @param {NodeTest} test
 */
function getInProcessTestPath (test) {
  const { entryFile, root } = test
  if (!entryFile) return process.argv[1] || test.loc?.file || process.cwd()

  let topLevelTest = test
  while (topLevelTest.parent && topLevelTest.parent !== root) topLevelTest = topLevelTest.parent
  return loadedFiles.get(topLevelTest) ?? entryFile
}

/**
 * Everything that happens below one root test: either the files that `node --test` runs in their own processes, or the
 * tests that run in this one.
 */
class Session {
  #root
  #isCoordinator
  #isWatching
  #configuration = getDefaultConfiguration()
  /** @type {Map<string, Suite>} */
  #suites = new Map()
  /** @type {Set<Promise<void>>} */
  #pendingSuites = new Set()
  /** @type {NodeTest[]} */
  #failedNodeSuites = []
  #attemptToFixExecutions = new Map()
  #numIncompleteAttemptsToFix = 0
  #newTestsWithDynamicNames = new Set()
  #numSkippedSuites = 0
  #hasUnskippableSuites = false
  #hasForcedToRunSuites = false
  #hasFailedSuites = false
  #hasExecutedTests = false
  #hasOnlyEmptySuites = true
  #hasRunRootHooks = false
  /** @type {number|undefined} */
  #coveredLinesPercentage
  /** @type {Promise<void>|undefined} */
  ready

  /**
   * @param {NodeTest} test The first test that runs, or the root test if there are only hooks.
   */
  constructor (test) {
    this.#root = test.root
    this.#isCoordinator = isFileTest(test)
    this.#isWatching = isWatching(this.#root)
    this.ready = this.#start().catch(error => {
      log.error('Could not start the node:test session', error)
    }).then(() => {
      this.ready = undefined
    })
  }

  async #start () {
    sessionStartCh.publish({ command: getCommand(), frameworkVersion, rootDir: process.cwd() })
    // Node.js creates every file in the same turn, but the first one runs before the rest exist.
    await Promise.resolve()

    const { subtests } = this.#root
    const tests = subtests.length > 0 ? subtests : [this.#root]
    const getPath = this.#isCoordinator ? getFileTestPath : getInProcessTestPath
    this.#configuration = await fetchConfiguration({
      frameworkVersion,
      suiteFiles: [...new Set(tests.map(getPath))],
      isTestImpactAnalysisSupported: this.#isCoordinator,
    })
  }

  /**
   * @param {string} filename
   * @param {object} [tags]
   * @returns {Suite}
   */
  #startSuite (filename, tags) {
    const configuration = getSuiteConfiguration(this.#configuration, filename)
    const ctx = {
      testSuiteAbsolutePath: configuration.testSuiteAbsolutePath,
      isCodeCoverageEnabled: configuration.isCodeCoverageEnabled,
      ...tags,
    }
    testSuiteStartCh.runStores(ctx, noop)

    /** @type {Suite} */
    const suite = {
      configuration,
      currentStore: ctx.currentStore ?? {},
      hasExecutedTests: false,
      hasFailedTests: false,
      hasTests: false,
      isEmpty: false,
      onExecution: report => this.#onExecution(suite, report),
    }
    return suite
  }

  /**
   * @param {Suite} suite
   * @param {'pass'|'fail'|'skip'} status
   * @param {Error} [error]
   */
  #finishSuite (suite, status, error) {
    if (status === 'fail') this.#hasFailedSuites = true
    if (status !== 'skip') this.#hasExecutedTests = true
    if (!suite.isEmpty) this.#hasOnlyEmptySuites = false
    testSuiteFinishCh.publish({ ...suite.currentStore, status, error, finishTime: suite.finishTime })
  }

  /**
   * @param {NodeTest} test
   * @returns {Suite|undefined}
   */
  getInProcessSuite (test) {
    const filename = getInProcessTestPath(test)
    let suite = this.#suites.get(filename)
    if (!suite) {
      suite = this.#startSuite(filename)
      this.#suites.set(filename, suite)
    }
    // Node.js stands in for a file without tests with a test named after it.
    if (test.parent === this.#root && test.entryFile && path.resolve(test.name) === test.entryFile) {
      suite.placeholder = test
      return
    }
    return suite
  }

  /**
   * @param {Suite} suite
   * @param {import('./runner').ExecutionReport} report
   */
  #onExecution (suite, report) {
    const { testName, status, finalStatus, isAttemptToFix, isDisabled, isQuarantined } = report
    suite.hasTests = true
    suite.finishTime = dateNow()
    if (status !== 'skip') suite.hasExecutedTests = true
    if (finalStatus === 'fail') suite.hasFailedTests = true

    const execution = {
      testSuite: suite.configuration.testSuite, testName, status, isAttemptToFix, isDisabled, isQuarantined,
    }
    recordTestManagementExecution(execution)
    if (isAttemptToFix) recordAttemptToFixExecution(this.#attemptToFixExecutions, execution)
    if (report.isAttemptToFixIncomplete) this.#onIncompleteAttemptToFix(suite.configuration.testSuite, testName)
    if (report.hasDynamicName) {
      this.#newTestsWithDynamicNames.add(`${suite.configuration.testSuite} › ${testName}`)
    }
  }

  /**
   * The summary would say that the test is fixed.
   *
   * @param {string} testSuite
   * @param {string} testName
   */
  #onIncompleteAttemptToFix (testSuite, testName) {
    this.#numIncompleteAttemptsToFix++
    const identity = getTestOptimizationIdentity(testSuite, testName)
    // Another test with the same name might have failed.
    if (this.#attemptToFixExecutions.get(identity)?.failedCount === 0) this.#attemptToFixExecutions.delete(identity)
  }

  /**
   * @param {NodeTest} test
   * @param {() => Promise<void>} run
   */
  async runFileTest (test, run) {
    if (this.ready) {
      const { parent } = test
      // Without this Node.js would start every file at once.
      parent.activeSubtests++
      await this.ready
      parent.activeSubtests--
      // The run was cancelled in the meantime.
      if (test.endTime !== null) return
    }

    const filename = getFileTestPath(test)
    const { isSuitesSkippingEnabled, skippableSuites, itrCorrelationId } = this.#configuration
    const suiteConfiguration = getSuiteConfiguration(this.#configuration, filename)
    const isSkippable = isSuitesSkippingEnabled && skippableSuites.has(suiteConfiguration.testSuite)
    const isUnskippable = isSuitesSkippingEnabled && Boolean(isMarkedAsUnskippable({ path: filename }))

    // Whether a test is fixed can only be known by running it.
    if (isSkippable && !isUnskippable && !hasAttemptToFix(suiteConfiguration)) {
      this.#numSkippedSuites++
      const suite = this.#startSuite(filename, { itrCorrelationId, isSkippedByItr: true })
      this.#finishSuite(suite, 'skip')
      test.skipped = true
      test.message = SKIPPED_BY_TIA_MESSAGE
      test.fn = noop
      return run()
    }

    this.#hasUnskippableSuites ||= isUnskippable
    const isForcedToRun = isSkippable && isUnskippable
    this.#hasForcedToRunSuites ||= isForcedToRun
    const suite = this.#startSuite(filename, { itrCorrelationId, isUnskippable, isForcedToRun })
    const { fn } = test
    /** @type {Promise<void>|undefined} */
    let disconnected
    const session = this
    test.fn = replaceFunction(fn, function (...args) {
      return startFileProcess({
        start: () => fn.apply(this, args),
        configuration: suite.configuration,
        frameworkVersion,
        onMessage: message => session.#onWorkerMessage(suite, message),
        onConnect: promise => { disconnected = promise },
      })
    })

    // Node.js finishes the root test as soon as `run` ends, so the session has to know that this is still pending.
    const { promise, resolve } = createDeferred()
    this.#pendingSuites.add(promise)
    try {
      await run()
      await disconnected
      this.#finishFileTest(test, suite)
    } finally {
      this.#pendingSuites.delete(promise)
      resolve()
    }
  }

  /**
   * @param {NodeTest} test
   * @param {Suite} suite
   */
  #finishFileTest (test, suite) {
    // The process exits successfully in some versions of Node.js if only a `describe` or its hooks failed.
    if (test.passed && !suite.nodeSuiteError) {
      this.#finishSuite(suite, getSuccessfulStatus(suite))
      return
    }
    this.#finishSuite(suite, 'fail', getSuiteError(suite) ?? (suite.hasFailedTests ? undefined : getTestError(test)))
  }

  /**
   * @param {Suite} suite
   * @param {unknown} message
   */
  #onWorkerMessage (suite, message) {
    if (!Array.isArray(message)) return
    const [code, payload] = message

    switch (code) {
      case NODE_TEST_WORKER_TRACE_PAYLOAD_CODE:
        this.#onWorkerTraces(suite, payload)
        break
      case NODE_TEST_WORKER_COVERAGE_PAYLOAD_CODE:
        testSuiteCoverageCh.publish({
          ...suite.currentStore,
          files: [...new Set([...payload, suite.configuration.testSuiteAbsolutePath])],
        })
        break
      case NODE_TEST_WORKER_LOGS_PAYLOAD_CODE:
        workerReportLogsCh.publish(payload)
        break
      case NODE_TEST_WORKER_TELEMETRY_PAYLOAD_CODE:
        workerReportTelemetryCh.publish(payload)
        break
      case NODE_TEST_WORKER_EMPTY_PAYLOAD_CODE:
        suite.isEmpty = true
        break
      case NODE_TEST_WORKER_ERROR_PAYLOAD_CODE: {
        const { isSuiteFailure, ...error } = payload
        suite[isSuiteFailure ? 'nodeSuiteError' : 'processError'] ??= Object.assign(new Error(error.message), error)
      }
    }
  }

  /**
   * @param {Suite} suite
   * @param {Array<Array<{ type?: string, meta?: Record<string, string> }>>} traces
   */
  #onWorkerTraces (suite, traces) {
    if (!Array.isArray(traces)) return
    /** @type {string[]} */
    const incompleteAttemptsToFix = []
    for (const trace of traces) {
      for (const { type, meta } of trace) {
        if (type !== 'test') continue
        suite.hasTests = true
        if (meta?.[TEST_STATUS] !== 'skip') suite.hasExecutedTests = true
        if (meta?.[TEST_FINAL_STATUS] === 'fail') suite.hasFailedTests = true
        if (meta?.[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] === 'true' && meta[TEST_FINAL_STATUS] === 'pass' &&
          meta[TEST_MANAGEMENT_NO_AUTO_RETRY] !== 'true' &&
          meta[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED] === undefined) {
          incompleteAttemptsToFix.push(meta[TEST_NAME])
        }
      }
    }
    collectTestOptimizationSummariesFromTraces(traces, {
      attemptToFixExecutions: this.#attemptToFixExecutions,
      newTestsWithDynamicNames: this.#newTestsWithDynamicNames,
    })
    for (const testName of incompleteAttemptsToFix) {
      this.#onIncompleteAttemptToFix(suite.configuration.testSuite, testName)
    }
    workerReportTraceCh.publish({ traces })
  }

  /**
   * @param {NodeTest} nodeSuite
   */
  addSuiteFailure (nodeSuite) {
    // The configuration might not be ready yet.
    this.#failedNodeSuites.push(nodeSuite)
  }

  /**
   * Hooks outside of any suite only know where they were declared, which can be a helper.
   *
   * @param {NodeTest} hook
   * @returns {Suite|undefined}
   */
  #getHookSuite (hook) {
    const suite = this.#suites.get(hook.loc?.file ?? '')
    if (suite || this.#suites.size !== 1) return suite
    const [onlySuite] = this.#suites.values()
    return onlySuite
  }

  /**
   * The suites of this process are only reported at the end, so they have to remember when they finished.
   *
   * @param {NodeTest} test A suite of Node.js, or the root test.
   */
  onTeardown (test) {
    const finishTime = dateNow()
    if (test !== this.#root) {
      const suite = this.#suites.get(getInProcessTestPath(test))
      if (suite) suite.finishTime = finishTime
      return
    }
    this.#hasRunRootHooks = true
    const { after } = test.hooks
    if (!Array.isArray(after)) return
    for (const hook of /** @type {NodeTest[]} */ (after)) {
      const suite = this.#getHookSuite(hook)
      if (suite) suite.finishTime = finishTime
    }
  }

  /**
   * @param {number} percentage
   */
  setCoveredLines (percentage) {
    this.#coveredLinesPercentage = percentage
  }

  async finish () {
    // Node.js finishes before the root test does when it is forced to exit.
    if (!this.#hasRunRootHooks) this.onTeardown(this.#root)
    await this.ready
    await Promise.all(this.#pendingSuites)

    for (const nodeSuite of this.#failedNodeSuites) {
      const suite = this.getInProcessSuite(nodeSuite)
      if (suite) suite.nodeSuiteError ??= getTestError(nodeSuite)
    }
    if (hasOnlyRunHooks(this.#root)) this.getInProcessSuite(this.#root)
    if (!this.#isCoordinator) {
      // Files are also reported when a filter excludes everything in them.
      for (const test of this.#root.subtests) {
        if (isFilteredTest(test)) this.getInProcessSuite(test)
      }
    }
    for (const hook of getFailedRootHooks(this.#root)) {
      const suite = this.#getHookSuite(hook)
      if (suite) suite.nodeSuiteError ??= getTestError(hook)
    }
    for (const suite of this.#suites.values()) {
      const { placeholder } = suite
      suite.isEmpty = !suite.hasTests
      if (placeholder?.passed === false) suite.nodeSuiteError ??= getTestError(placeholder)
      if (suite.hasFailedTests || suite.nodeSuiteError) {
        this.#finishSuite(suite, 'fail', getSuiteError(suite))
      } else {
        this.#finishSuite(suite, getSuccessfulStatus(suite))
      }
    }

    const root = this.#root
    const configuration = this.#configuration
    // Aborting is how the user stops watching the files.
    const hasFailedRoot = Boolean(root.error) && !(this.#isWatching && root.outerSignal?.aborted)
    const hasFailed = this.#hasFailedSuites || hasFailedRoot || root.harness?.success === false
    const isSuitesSkipped = this.#numSkippedSuites > 0

    await getChannelPromise(sessionFinishCh, {
      status: hasFailed ? 'fail' : this.#hasExecutedTests ? 'pass' : 'skip',
      // Failures of suites and tests are in their own events.
      error: hasFailed && !this.#hasFailedSuites ? root.error : undefined,
      isEmpty: !hasFailed && this.#hasOnlyEmptySuites,
      isSuitesSkipped,
      isSuitesSkippingEnabled: configuration.isSuitesSkippingEnabled,
      isCodeCoverageEnabled: configuration.isCodeCoverageEnabled,
      // It would not be the coverage of the whole run.
      testCodeCoverageLinesTotal: isSuitesSkipped ? undefined : this.#coveredLinesPercentage,
      numSkippedSuites: this.#numSkippedSuites,
      hasUnskippableSuites: this.#hasUnskippableSuites,
      hasForcedToRunSuites: this.#hasForcedToRunSuites,
      isEarlyFlakeDetectionEnabled: configuration.isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty: configuration.isEarlyFlakeDetectionFaulty,
      isTestManagementEnabled: configuration.isTestManagementEnabled,
    })
  }

  logSummary () {
    const extraSections = this.#numIncompleteAttemptsToFix > 0
      ? [`Attempt to fix incomplete: ${this.#numIncompleteAttemptsToFix} test(s) passed but could not be repeated ` +
          'as many times as needed.']
      : []
    logTestOptimizationSummary({
      extraSections,
      attemptToFixExecutions: this.#attemptToFixExecutions,
      newTestsWithDynamicNames: this.#newTestsWithDynamicNames,
    })
  }
}

/**
 * Failures of tests are in their own events, and they are also what makes the process fail.
 *
 * @param {Suite} suite
 */
function getSuiteError (suite) {
  return suite.nodeSuiteError ?? (suite.hasFailedTests ? undefined : suite.processError)
}

/**
 * @param {Suite} suite
 */
function getSuccessfulStatus (suite) {
  return suite.isEmpty || (suite.hasTests && !suite.hasExecutedTests) ? 'skip' : 'pass'
}

/**
 * @returns {{ promise: Promise<void>, resolve: () => void }}
 */
function createDeferred () {
  /** @type {() => void} */
  let resolve = noop
  const promise = new Promise(_resolve => { resolve = _resolve })
  return { promise, resolve }
}

/**
 * Creates one session for each root test. This process reports them itself.
 *
 * @implements {import('./runner').RunnerHost}
 */
class SessionHost {
  /** @type {WeakMap<NodeTest, Session>} */
  #sessions = new WeakMap()
  /** @type {NodeTest|undefined} */
  #activeRoot
  /**
   * The last file that the test runner imported.
   *
   * @type {string|undefined}
   */
  #loadedFile
  #isExiting = false
  /** @type {Promise<void>|undefined} */
  #coverageReportUploaded

  constructor () {
    moduleImportCh.subscribe(message => this.#onImport(message))
    beforeExitHandlers?.add(() => { this.#isExiting = true })
  }

  /**
   * @param {{ url: string|URL, parentURL?: string }} message
   */
  #onImport ({ url, parentURL }) {
    const href = String(url)
    // The parent is a directory, or nothing, unless it is a file that imports another one.
    if (!href.startsWith('file:') || (parentURL && !parentURL.endsWith('/'))) return
    try {
      this.#loadedFile = fileURLToPath(href)
    } catch {
      // It is up to Node.js to reject it.
    }
  }

  /**
   * Node.js resolves `entryFile` from the directory of this process, even if `run` loads the file from another one.
   *
   * @param {NodeTest} test
   */
  onDeclaration (test) {
    const { entryFile, root } = test
    const cwd = root.config?.cwd
    if (!entryFile || !cwd || cwd === process.cwd()) return

    const otherFile = path.resolve(cwd, path.relative(process.cwd(), entryFile))
    if (this.#loadedFile === otherFile) loadedFiles.set(test, otherFile)
  }

  /**
   * @param {NodeTest} test
   */
  #getSession (test) {
    const { root } = test
    let session = this.#sessions.get(root)
    // The plugin can only follow one session at a time.
    if (!session && !this.#activeRoot && sessionStartCh.hasSubscribers) {
      this.#activeRoot = root
      session = new Session(test)
      this.#sessions.set(root, session)
    }
    return session
  }

  /**
   * @param {NodeTest} test
   */
  prepare (test) {
    return this.#getSession(test)?.ready
  }

  /**
   * @param {NodeTest} test
   */
  getSuite (test) {
    const session = this.#sessions.get(test.root)
    if (session && !session.ready) return session.getInProcessSuite(test)
  }

  /**
   * @param {NodeTest} test
   * @param {() => Promise<void>} run
   */
  runFileTest (test, run) {
    return this.#getSession(test)?.runFileTest(test, run) ?? run()
  }

  /**
   * @param {NodeTest} suite
   */
  reportSuiteFailure (suite) {
    this.#getSession(suite)?.addSuiteFailure(suite)
  }

  /**
   * @param {NodeTest} test
   */
  onTeardown (test) {
    this.#sessions.get(test.root)?.onTeardown(test)
  }

  /**
   * @param {NodeTest} root
   * @param {() => void} postRun
   */
  finishRoot (root, postRun) {
    // Without tests nothing else starts the session.
    const session = hasNoTests(root) ? this.#getSession(root) : this.#sessions.get(root)
    if (!session) return postRun()

    const { reporter } = root
    const onCoverage = ({ summary }) => session.setCoveredLines(summary?.totals?.coveredLinePercent)
    /** @type {(() => void)|undefined} */
    let endReporter
    reporter.once('test:coverage', onCoverage)
    try {
      endReporter = holdReporterEnd(root, postRun)
    } finally {
      reporter.off('test:coverage', onCoverage)
    }
    if (!endReporter) return

    const sessionFinished = session.finish().catch(error => {
      log.error('Could not finish the node:test session', error)
    })
    Promise.all([sessionFinished, getChannelPromise(logSubmissionFlushCh)]).then(() => {
      this.#activeRoot = undefined
      this.#uploadCoverageReportOnExit(root)
      endReporter()
      session.logSummary()
    })
  }

  /**
   * Reporters write their files after they end, which is the last thing that happens in the process.
   *
   * @param {NodeTest} root
   */
  #uploadCoverageReportOnExit (root) {
    delayForcedExit(root, this.#uploadCoverageReport)
    if (beforeExitHandlers && !this.#isExiting) {
      beforeExitHandlers.add(this.#uploadCoverageReport)
      return
    }
    // Without `--test` Node.js finishes the tests in `beforeExit`, when `beforeExitHandlers` have already run.
    process.once('beforeExit', this.#uploadCoverageReport)
    // Node.js only emits it again if there was something else to do.
    realSetImmediate(noop)
  }

  #uploadCoverageReport = () => {
    this.#coverageReportUploaded ??= getChannelPromise(coverageReportCh, { rootDir: realpath(process.cwd()) })
    return this.#coverageReportUploaded
  }
}

module.exports = { SessionHost }
