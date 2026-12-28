'use strict'

const { channel } = require('../helpers/instrument')
const { getDynamicAtrRetryCount } = require('../../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const { getEfdRetryCountForDuration } = require('../../../dd-trace/src/ci-visibility/efd-retry-policy')
const { getTestAnnotations } = require('../../../dd-trace/src/ci-visibility/test-annotations')
const log = require('../../../dd-trace/src/log')
const { DYNAMIC_NAME_RE, logAttemptToFixTestExecution } = require('../../../dd-trace/src/plugins/util/test')
const { getManagedProperties, isNewTest } = require('./configuration')
const {
  getSkipReason,
  getSnapshotName,
  getSnapshotNumber,
  getTestError,
  getTestName,
  getTestStatus,
  hasFailedRootSetup,
  hasOverlappingNamesake,
  hasOwnFailure,
  hasProtectedFailure,
  hasUsedSnapshots,
  holdCompletion,
  holdSubtestReports,
  isFileTest,
  isFilteredTest,
  isHook,
  isSuite,
  isSupportedTest,
  noop,
  releaseSubtestReports,
  replaceFunction,
  resetTest,
  restoreSnapshots,
  settleAttempt,
  suppressFailure,
  takeInitialSnapshot,
} = require('./internals')

const testStartCh = channel('ci:node-test:test:start')
const testFnCh = channel('ci:node-test:test:fn')
const testFinishCh = channel('ci:node-test:test:finish')
const testSkipCh = channel('ci:node-test:test:skip')

const DISABLED_MESSAGE = 'Flaky test is disabled by Datadog'

/**
 * @typedef {import('./internals').NodeTest} NodeTest
 *
 * @typedef {object} ExecutionReport
 * @property {string} testName
 * @property {'pass'|'fail'|'skip'} status
 * @property {'pass'|'fail'|'skip'} [finalStatus] Only present in the last execution of a test.
 * @property {boolean} isAttemptToFix
 * @property {boolean} isAttemptToFixIncomplete Whether the test passed, but could not run as many times as needed.
 * @property {boolean} isDisabled
 * @property {boolean} isQuarantined
 * @property {boolean} hasDynamicName
 *
 * @typedef {object} RunnerSuite
 * @property {import('./configuration').SuiteConfiguration} configuration
 * @property {object} [currentStore] Store with the span of the suite.
 * @property {(report: ExecutionReport) => void} onExecution
 *
 * @typedef {object} RunnerHost
 * @property {(test: NodeTest) => Promise<void>|undefined} prepare Resolves once `getSuite` can be used.
 * @property {(test: NodeTest) => RunnerSuite|undefined} getSuite
 * @property {(test: NodeTest, run: () => Promise<void>) => Promise<void>} runFileTest
 * @property {(root: NodeTest, postRun: () => void) => void} finishRoot
 * @property {(test: NodeTest) => void} onDeclaration Receives the tests of the root as soon as they are declared.
 * @property {(suite: NodeTest) => void} reportSuiteFailure Receives the suites that fail on their own.
 * @property {(test: NodeTest) => void} onTeardown Receives the suites, and the root, once their hooks have run.
 *
 * @typedef {'atf'|'efd'|'atr'} RetryKind
 */

/** @type {WeakMap<NodeTest, TestExecution>} */
const executions = new WeakMap()

/**
 * Tests that already told their parent that they finished.
 *
 * @type {WeakSet<NodeTest>}
 */
const settledTests = new WeakSet()

/** @type {WeakMap<object, NodeTest>} */
const testByContext = new WeakMap()

/**
 * @param {NodeTest} test
 */
function getAncestorExecution (test) {
  for (let ancestor = test.parent; ancestor; ancestor = ancestor.parent) {
    const execution = executions.get(ancestor)
    if (execution) return execution
  }
}

/**
 * @param {NodeTest} test
 */
function mustFailRun (test) {
  const execution = executions.get(test)
  return Boolean(execution?.mustFail || execution?.isAttemptToFix)
}

/**
 * Finishes a test. If it is inside one that might run again, the reporters only learn about it later.
 *
 * @param {NodeTest} test
 * @param {Function} postRun
 * @param {unknown[]} args
 */
function settleTest (test, postRun, args) {
  settledTests.add(test)
  const holder = getAncestorExecution(test)?.completionHolder
  if (holder) {
    holder.holdCompletion(holdCompletion(test, () => postRun.apply(test, args)))
  } else {
    postRun.apply(test, args)
  }
}

/**
 * Whether running a test again would also repeat a subtest that can not be retried.
 *
 * @param {NodeTest} test
 */
function hasUnretryableSubtest (test) {
  return test.subtests.some(subtest => {
    return (!subtest.skipped && executions.get(subtest)?.noAutoRetry) || hasUnretryableSubtest(subtest)
  })
}

/**
 * The backend limits how many times a new test runs, and the first one also counts.
 *
 * @param {number} maxExecutions
 */
function getEfdRetryCount (maxExecutions) {
  return Math.max(maxExecutions - 1, 0)
}

/**
 * Runs one test as many times as Test Optimization needs, and reports every execution. Node.js only learns about the
 * last one.
 */
class TestExecution {
  #test
  #suite
  #originals
  #ancestor
  #annotations
  #isNew
  #isModified
  #hasDynamicName
  /** @type {RetryKind|undefined} */
  #retryKind
  #retryCount = 0
  /** @type {string|undefined} */
  #earlyFlakeAbortReason
  #attempt = 0
  /** @type {Array<'pass'|'fail'|'skip'>} */
  #statuses = []
  /** @type {object|undefined} */
  #ctx
  #isDone = false
  #isRetryPrevented = false
  /** Whether a subtest that attempts to fix failed in any attempt, which nothing can make up for. */
  #hasUnfixedSubtest = false
  /** @type {object} */
  #assignedProperties
  /** @type {number|undefined} */
  #initialSnapshotNumber
  #undoRestoreSnapshots = noop
  /** @type {bigint|undefined} When the first attempt started. */
  #startTime
  /** @type {Array<(isLastAncestorAttempt: boolean) => void>} */
  #heldReports = []
  /** @type {Array<() => void>} What the reporters do not know yet about the subtests of the current attempt. */
  #heldCompletions = []
  /**
   * The outcomes that each subtest had in the attempts of the tests that contain it. Only the outermost test uses it,
   * because the others start from scratch in every attempt.
   *
   * @type {Map<string, Array<'pass'|'fail'|'skip'>>}
   */
  #subtestOutcomes = new Map()

  /**
   * @param {NodeTest} test
   * @param {RunnerSuite} suite
   * @param {{ run: Function, postRun: Function }} originals
   */
  constructor (test, suite, originals) {
    const { configuration } = suite
    this.#test = test
    this.#suite = suite
    this.#originals = originals
    this.#ancestor = getAncestorExecution(test)
    this.testName = getTestName(test)
    // This has to read the function of the user, so it can not happen after replacing it.
    this.#annotations = getTestAnnotations(test.fn)

    const { mustFail, noAutoRetry } = this.#annotations
    this.#isNew = isNewTest(configuration, this.testName)
    const properties = getManagedProperties(configuration, this.testName, this.#isNew)
    this.#assignedProperties = properties
    this.isAttemptToFix = Boolean(properties.attempt_to_fix) && !noAutoRetry
    this.isDisabled = Boolean(properties.disabled) && !mustFail
    this.isQuarantined = Boolean(properties.quarantined) && !mustFail

    this.#isModified = Boolean(configuration.isModified)
    this.#hasDynamicName = this.#isNew && DYNAMIC_NAME_RE.test(this.testName)
    this.#selectRetryKind(noAutoRetry)
  }

  /**
   * @param {boolean} noAutoRetry
   */
  #selectRetryKind (noAutoRetry) {
    const { configuration } = this.#suite
    // Retrying a test that is already part of a retry would multiply the executions.
    if (noAutoRetry || (this.#ancestor?.isRepeated && !this.#needsFirstValidation())) return

    if (this.isAttemptToFix) {
      this.#retryKind = 'atf'
      this.#retryCount = configuration.testManagementAttemptToFixRetries ?? 0
    } else if (this.isDisabled) {
      // It does not run.
    } else if (configuration.isEarlyFlakeDetectionEnabled && (this.#isNew || this.#isModified)) {
      this.#retryKind = 'efd'
      this.#retryCount = getEfdRetryCount(configuration.earlyFlakeDetectionRetryPolicy?.schedulingRetryCount ?? 0)
    } else if (configuration.isFlakyTestRetriesEnabled && !this.#ancestor) {
      this.#retryKind = 'atr'
      // How long the first attempt takes decides the dynamic number of retries, which is at least one.
      this.#retryCount = configuration.isDynamicAtrEnabled ? 1 : (configuration.flakyTestRetriesCount ?? 0)
    }
  }

  /** Whether this attempts to fix a test that earlier attempts of its ancestors did not run. */
  #needsFirstValidation () {
    if (!this.isAttemptToFix) return false
    const outcomes = this.#outermost.#subtestOutcomes.get(this.#getOutcomeKey())
    return !outcomes?.some(outcome => outcome !== 'skip')
  }

  /** Whether the test, or one that contains it, is being retried. */
  get isRepeated () {
    return this.#attempt > 1 || Boolean(this.#ancestor?.isRepeated)
  }

  get mustFail () {
    return this.#annotations.mustFail
  }

  get noAutoRetry () {
    return this.#annotations.noAutoRetry
  }

  /** Whether the outcome of the current attempt might be replaced by a later one. */
  get isProvisional () {
    return this.#retryCount > 0 || Boolean(this.#ancestor?.isProvisional)
  }

  async run () {
    try {
      await this.#run()
    } catch (error) {
      // Node.js waits for the test to finish, so an error here would hang the process of the user.
      log.error('Could not manage the node:test test "%s"', this.testName, error)
      this.#isDone = true
      this.#releaseSubtests()
      this.#settle([])
    }
  }

  async #run () {
    const test = this.#test

    if (this.isDisabled && !this.isAttemptToFix && !test.skipped) {
      test.skipped = true
      test.message = DISABLED_MESSAGE
      test.fn = noop
    }
    if (test.skipped) {
      this.#reportSkip()
      this.#isDone = true
      await this.#originals.run.call(test)
      return
    }

    this.#replaceTestFunction()
    const initialSnapshot = takeInitialSnapshot(test)
    this.#initialSnapshotNumber = getSnapshotNumber(test)
    const canChangeOutcome = this.#retryCount > 0 || this.isQuarantined
    if (canChangeOutcome) holdSubtestReports(test)
    if (this.isAttemptToFix) {
      logAttemptToFixTestExecution(this.#suite.configuration.testSuite, this.testName)
    }

    while (true) {
      // Attempts can not overlap.
      // eslint-disable-next-line no-await-in-loop
      await this.#runAttempt()
      if (this.#isDone) return

      holdSubtestReports(test)
      settleAttempt(test, this.#originals.postRun)
      // eslint-disable-next-line no-await-in-loop
      const willRetry = await this.#judgeAttempt()
      // The parent might have been cancelled while waiting for Failed Test Replay.
      if (this.#isDone) return
      if (!willRetry) break

      this.#heldCompletions = []
      resetTest(test, initialSnapshot)
      // `run` counts the test again.
      test.parent.activeSubtests--
    }

    this.#applyOutcome()
    this.#releaseSubtests()
    this.#settle([])
  }

  /**
   * @param {NodeTest} test
   * @param {Map<string, number|undefined>} [numbers]
   */
  #getInitialSnapshotNumbers (test, numbers = new Map()) {
    const execution = executions.get(test)
    if (execution) {
      const name = getSnapshotName(test)
      // The first of the tests with the same name has the lowest number.
      if (!numbers.has(name)) numbers.set(name, execution.#initialSnapshotNumber)
    }
    for (const subtest of test.subtests) this.#getInitialSnapshotNumbers(subtest, numbers)
    return numbers
  }

  async #runAttempt () {
    this.#attempt++
    this.#start()
    await testStartCh.runStores(this.#ctx, () => this.#originals.run.call(this.#test))
  }

  /**
   * Node.js calls `postRun` without arguments when the test completes, and with one when an ancestor gives up on it.
   *
   * @param {unknown[]} args
   */
  onPostRun (args) {
    if (this.#isDone) {
      this.#settle(args)
      return
    }
    // `run` settles the attempt itself, because the test might have to run again.
    if (args.length === 0) return

    this.#isDone = true
    const test = this.#test
    // Failed Test Replay can hold a test that was already reported.
    const isReported = this.#statuses.length === this.#attempt
    // Node.js writes the snapshots before the wait for the next attempt ends.
    this.#undoRestoreSnapshots()
    if (this.#isFailureSuppressed) suppressFailure(test, mustFailRun)
    this.#releaseSubtests()
    this.#settle(args)
    if (!isReported) this.#finish({ status: 'fail', isLastAttempt: true })
  }

  /** Reports a test that was cancelled before it had the chance to run. */
  reportCancelled () {
    this.#isDone = true
    this.#attempt = 1
    this.#start()
    this.#finish({ status: getTestStatus(this.#test), isLastAttempt: true })
  }

  /**
   * @param {unknown[]} args
   */
  #settle (args) {
    if (settledTests.has(this.#test)) return
    settleTest(this.#test, this.#originals.postRun, args)
  }

  /**
   * The closest test, starting from this one, that keeps what happens inside it from the reporters.
   *
   * @returns {TestExecution|undefined}
   */
  get completionHolder () {
    return Object.hasOwn(this.#test, 'isClearToSend') ? this : this.#ancestor?.completionHolder
  }

  /**
   * @param {() => void} complete
   */
  holdCompletion (complete) {
    this.#heldCompletions.push(complete)
  }

  #releaseSubtests () {
    if (!Object.hasOwn(this.#test, 'isClearToSend')) return
    releaseSubtestReports(this.#test)
    const heldCompletions = this.#heldCompletions
    this.#heldCompletions = []
    const holder = this.#ancestor?.completionHolder
    for (const complete of heldCompletions) {
      if (holder) {
        holder.holdCompletion(complete)
      } else {
        complete()
      }
    }
  }

  #replaceTestFunction () {
    const execution = this
    const { fn } = this.#test
    this.#test.fn = replaceFunction(fn, function (...args) {
      return execution.runInContext(() => fn.apply(this, args))
    })
  }

  /**
   * Node.js runs the function in the async context where the test was declared, so the span has to be activated again.
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  runInContext (fn) {
    return this.#ctx ? testFnCh.runStores(this.#ctx, fn) : fn()
  }

  #getTestInfo () {
    const { configuration, currentStore } = this.#suite
    return {
      testName: this.testName,
      testSuiteAbsolutePath: configuration.testSuiteAbsolutePath,
      testSourceFile: this.#test.loc?.file,
      testStartLine: this.#test.loc?.line,
      suiteStore: currentStore,
      annotations: this.#annotations,
      isNew: this.#isNew,
      isModified: this.#isModified,
      hasDynamicName: this.#hasDynamicName,
      assignedProperties: this.#assignedProperties,
    }
  }

  /** @returns {RetryKind|undefined} */
  get retryReason () {
    return this.#attempt > 1 ? this.#retryKind : this.#ancestor?.retryReason
  }

  #start () {
    const { retryReason } = this
    this.#ctx = {
      ...this.#getTestInfo(),
      execution: this,
      isRetry: retryReason !== undefined,
      retryReason,
      mightHitProbe: this.#usesFailedTestReplay && this.#attempt > 1,
    }
    if (this.#isDone) testStartCh.runStores(this.#ctx, noop)
  }

  get #usesFailedTestReplay () {
    return this.#retryKind === 'atr' && this.#retryCount > 0 && Boolean(this.#suite.configuration.isDiEnabled)
  }

  #reportSkip () {
    const { retryReason } = this
    const testInfo = {
      ...this.#getTestInfo(),
      skipReason: getSkipReason(this.#test),
      isRetry: retryReason !== undefined,
      retryReason,
    }
    this.#statuses.push('skip')
    this.#recordOutcome()
    this.#reportToAncestor(isFinal => {
      const finalStatus = isFinal ? 'skip' : undefined
      testSkipCh.publish({ ...testInfo, finalStatus })
      this.#recordExecution('skip', finalStatus)
    })
  }

  /**
   * @param {(isLastAncestorAttempt: boolean) => void} report
   */
  #reportToAncestor (report) {
    if (this.#ancestor) {
      this.#ancestor.reportInside(report)
    } else {
      report(true)
    }
  }

  /**
   * Reports the attempt that just finished.
   *
   * @returns {Promise<boolean>} Whether the test has to run again.
   */
  async #judgeAttempt () {
    const test = this.#test
    const status = getTestStatus(test)
    this.#startTime ??= test.startTime ?? undefined
    if (this.#attempt === 1) this.#adjustRetryCount(status)

    const willRetry = this.#shouldRetry(status)
    // Other tests can make snapshot assertions while this one waits.
    if (willRetry) this.#undoRestoreSnapshots = restoreSnapshots(test, this.#getInitialSnapshotNumbers(test))
    const promises = this.#finish({ status, isLastAttempt: !willRetry })
    if (promises.wait) await promises.wait
    this.#undoRestoreSnapshots = noop
    return willRetry
  }

  /**
   * How long a test takes decides how many times it is worth repeating.
   *
   * @param {'pass'|'fail'|'skip'} status
   */
  #adjustRetryCount (status) {
    const { earlyFlakeDetectionRetryPolicy, isDynamicAtrEnabled, dynamicAtrBuckets } = this.#suite.configuration
    const durationMs = this.#getDuration()

    if (this.#retryKind === 'efd') {
      const maxExecutions = getEfdRetryCountForDuration(durationMs, earlyFlakeDetectionRetryPolicy)
      this.#retryCount = getEfdRetryCount(maxExecutions)
      if (maxExecutions === 0 && status !== 'skip') this.#earlyFlakeAbortReason = 'slow'
    } else if (this.#retryKind === 'atr' && isDynamicAtrEnabled) {
      this.#retryCount = getDynamicAtrRetryCount(durationMs, earlyFlakeDetectionRetryPolicy, dynamicAtrBuckets)
    }
  }

  #getDuration () {
    const { startTime, endTime } = this.#test
    return startTime === null || endTime === null ? 0 : Math.max(Number(endTime - startTime) / 1e6, 0)
  }

  /**
   * @param {'pass'|'fail'|'skip'} status
   */
  #shouldRetry (status) {
    if (!this.#needsRetry(status)) return false
    this.#isRetryPrevented = hasUnretryableSubtest(this.#test) || this.#isSharingSnapshots()
    return !this.#isRetryPrevented
  }

  /**
   * Whether repeating the snapshot assertions could change the ones of another test.
   */
  #isSharingSnapshots () {
    const test = this.#test
    return this.#startTime !== undefined && hasUsedSnapshots(test, this.#getInitialSnapshotNumbers(test)) &&
      hasOverlappingNamesake(test, this.#startTime)
  }

  /**
   * @param {'pass'|'fail'|'skip'} status
   */
  #needsRetry (status) {
    // Nothing can run once an ancestor is cancelled.
    if (this.#hasUnfixedSubtest || status === 'skip' || this.#attempt > this.#retryCount ||
      this.#test.outerSignal?.aborted) return false
    switch (this.#retryKind) {
      case 'atf': return status === 'pass'
      // It is flaky as soon as it has both passed and failed.
      case 'efd': return this.#statuses.every(previousStatus => previousStatus === status)
      case 'atr': return status === 'fail'
      default: return false
    }
  }

  /**
   * @param {{ status: 'pass'|'fail'|'skip', isLastAttempt: boolean }} attempt
   * @returns {{ wait?: Promise<void> }}
   */
  #finish ({ status, isLastAttempt }) {
    this.#statuses.push(status)
    if (this.isAttemptToFix && status === 'fail') this.#ancestor?.#onUnfixedSubtest()

    const ctx = this.#ctx
    const statuses = [...this.#statuses]
    const promises = {}
    const error = status === 'fail' ? getTestError(this.#test) : undefined
    const duration = this.#getDuration()
    const skipReason = getSkipReason(this.#test)
    const isProtected = status === 'fail' && hasProtectedFailure(this.#test, mustFailRun)
    const isQuarantineEffective = status === 'fail' && this.#isFailureSuppressed && !isProtected
    const outcomes = isLastAttempt ? this.#recordOutcome() : []
    const heldReports = this.#heldReports
    this.#heldReports = []

    /** @param {boolean} isLastAncestorAttempt */
    const report = (isLastAncestorAttempt) => {
      const isFinal = isLastAttempt && isLastAncestorAttempt
      for (const heldReport of heldReports) heldReport(isFinal)

      const finalStatus = isFinal ? this.#getFinalStatus(status, outcomes, isProtected) : undefined
      const hasFailed = statuses.includes('fail')
      const isAttemptToFixResult = this.isAttemptToFix && isLastAttempt && status !== 'skip'
      const isAttemptToFixIncomplete = isAttemptToFixResult && !hasFailed && this.#isRetryPrevented
      testFinishCh.publish({
        ...ctx.currentStore,
        execution: this,
        status,
        error,
        duration,
        skipReason,
        failureSuppressionReason: isQuarantineEffective ? 'quarantine' : undefined,
        finalStatus,
        hasFailedAllRetries: isLastAttempt && this.#retryKind !== undefined && statuses.length > 1 &&
          statuses.every(status => status === 'fail'),
        attemptToFixPassed: isAttemptToFixResult && !hasFailed && !isAttemptToFixIncomplete,
        attemptToFixFailed: isAttemptToFixResult && hasFailed,
        earlyFlakeAbortReason: this.#earlyFlakeAbortReason,
        shouldSetProbe: this.#usesFailedTestReplay && statuses.length === 1 && !isLastAttempt,
        mightHitProbe: ctx.mightHitProbe,
        willRetry: !isLastAttempt,
        promises,
      })
      this.#recordExecution(status, finalStatus, isAttemptToFixIncomplete)
    }

    this.#reportToAncestor(report)
    return promises
  }

  #onUnfixedSubtest () {
    this.#hasUnfixedSubtest = true
    this.#ancestor?.#onUnfixedSubtest()
  }

  get isDone () {
    return this.#isDone
  }

  /**
   * @param {TestExecution} execution
   */
  isInside (execution) {
    return this === execution || Boolean(this.#ancestor?.isInside(execution))
  }

  /**
   * Reports something that happened inside the test. Whether it is final depends on whether the test runs again.
   *
   * @param {(isLastAncestorAttempt: boolean) => void} report
   */
  reportInside (report) {
    if (this.isProvisional && !this.#isDone) {
      this.#heldReports.push(report)
    } else {
      report(true)
    }
  }

  /**
   * Adds the outcome of all the attempts to the ones from earlier attempts of the tests that contain this one.
   *
   * @returns {Array<'pass'|'fail'|'skip'>}
   */
  #recordOutcome () {
    const hasPassed = !this.isAttemptToFix && !this.#hasUnfixedSubtest && this.#statuses.includes('pass')
    const outcome = hasPassed ? 'pass' : /** @type {'pass'|'fail'|'skip'} */ (this.#statuses.at(-1))
    if (!this.#ancestor?.isProvisional) return [outcome]

    const key = this.#getOutcomeKey()
    const outcomesByKey = this.#outermost.#subtestOutcomes
    const outcomes = outcomesByKey.get(key) ?? []
    outcomes.push(outcome)
    outcomesByKey.set(key, outcomes)
    return outcomes
  }

  /** Identifies the test among the ones that the outermost test contains. */
  #getOutcomeKey () {
    // Names do not have to be unique at any level.
    const names = []
    for (let test = this.#test; test.parent; test = test.parent) {
      const { name, parent } = test
      names.push([name, parent.subtests.filter(subtest => subtest.name === name).indexOf(test)])
    }
    return JSON.stringify(names)
  }

  /** @returns {TestExecution} */
  get #outermost () {
    return this.#ancestor ? this.#ancestor.#outermost : this
  }

  /** Whether one failure is enough for the test to fail, no matter how many times it passes. */
  get #hasToPassAlways () {
    return this.isAttemptToFix || Boolean(this.#ancestor?.#hasToPassAlways)
  }

  /**
   * @param {'pass'|'fail'|'skip'} status
   * @param {Array<'pass'|'fail'|'skip'>} outcomes
   * @param {boolean} isProtected Whether it failed because of something that can not be suppressed.
   * @returns {'pass'|'fail'|'skip'}
   */
  #getFinalStatus (status, outcomes, isProtected) {
    if (status === 'skip') return 'skip'
    const hasPassed = this.#hasToPassAlways ? !outcomes.includes('fail') : outcomes.includes('pass')
    if (hasPassed && !this.#hasUnfixedSubtest) return 'pass'
    if (this.isAttemptToFix || this.#hasUnfixedSubtest || isProtected) return 'fail'
    return this.isDisabled || this.suppressesFailures ? 'skip' : 'fail'
  }

  /**
   * Attempt to fix takes precedence, because what matters is whether the test still fails. The hooks of the file are
   * not part of the test, and they also fail the run when they belong to a suite.
   */
  get #isFailureSuppressed () {
    return this.isQuarantined && !this.isAttemptToFix && !hasFailedRootSetup(this.#test)
  }

  /** Whether the failures of the test, and of the subtests in it, do not fail the run. */
  get suppressesFailures () {
    if (this.#hasPassedEarlyFlakeDetection) return true
    if (this.mustFail || this.isAttemptToFix) return false
    return this.#isFailureSuppressed || Boolean(this.#ancestor?.suppressesFailures)
  }

  /** One attempt that passes is enough. */
  get #hasPassedEarlyFlakeDetection () {
    return this.#retryKind === 'efd' && !this.#hasUnfixedSubtest && this.#statuses.includes('pass')
  }

  /**
   * @param {'pass'|'fail'|'skip'} status
   * @param {'pass'|'fail'|'skip'} [finalStatus]
   * @param {boolean} [isAttemptToFixIncomplete]
   */
  #recordExecution (status, finalStatus, isAttemptToFixIncomplete = false) {
    this.#suite.onExecution({
      testName: this.testName,
      status,
      finalStatus,
      isAttemptToFix: this.isAttemptToFix,
      isAttemptToFixIncomplete,
      isDisabled: this.isDisabled,
      isQuarantined: this.isQuarantined,
      hasDynamicName: this.#hasDynamicName,
    })
  }

  /** Makes the result that Node.js reports agree with every attempt, not just with the last one. */
  #applyOutcome () {
    const test = this.#test
    if (test.passed || test.skipped) return

    if (this.#hasPassedEarlyFlakeDetection) {
      test.passed = true
      test.error = null
      // The last attempt might have timed out.
      if (test.cancelled) test.cancelled = false
      // The failures of its subtests would make the test fail again.
      for (const subtest of test.subtests) suppressFailure(subtest)
      return
    }
    if (this.#isFailureSuppressed) suppressFailure(test, mustFailRun)
  }
}

/**
 * @param {NodeTest} test
 */
function isReportableTest (test) {
  return test.parent !== null && !isHook(test) && !isSuite(test) && !isFileTest(test)
}

/**
 * Takes over how Node.js runs tests.
 *
 * @param {object} prototype The prototype of the internal `Test` class.
 * @param {RunnerHost} host
 */
function patchTestPrototype (prototype, host) {
  const { run, postRun, createHook, createSubtest, getRunArgs, start } = prototype
  const originals = { run, postRun }
  /** @type {boolean|undefined} */
  let isSupported
  let isSuitePatched = false

  /**
   * The fields only exist in instances, so they can not be checked before there is one.
   *
   * @param {NodeTest} test
   */
  function canManage (test) {
    if (isSupported === undefined) {
      isSupported = isSupportedTest(test)
      if (!isSupported) log.warn('Test Optimization does not support node:test in Node.js %s', process.version)
    }
    return isSupported
  }

  /**
   * @param {NodeTest} test
   * @returns {TestExecution|undefined} Missing when the test has to run without Test Optimization.
   */
  function createExecution (test) {
    try {
      const suite = host.getSuite(test)
      if (!suite) return
      const execution = new TestExecution(test, suite, originals)
      executions.set(test, execution)
      return execution
    } catch (error) {
      log.error('Could not instrument the node:test test "%s"', test.name, error)
    }
  }

  /**
   * @param {NodeTest} test
   * @param {() => Promise<void>} run
   */
  async function runFileTest (test, run) {
    let hasStarted = false
    try {
      await host.runFileTest(test, () => {
        hasStarted = true
        return run()
      })
    } catch (error) {
      log.error('Could not instrument the node:test file "%s"', test.name, error)
      if (!hasStarted) await run()
    }
  }

  /**
   * @param {NodeTest} suite
   */
  function reportSuiteFailure (suite) {
    const execution = getAncestorExecution(suite)
    /** @param {boolean} isFinal */
    const report = (isFinal) => {
      if (!isFinal || execution?.suppressesFailures) return
      try {
        host.reportSuiteFailure(suite)
      } catch (error) {
        log.error('Could not report the failure of the node:test suite "%s"', suite.name, error)
      }
    }
    if (execution) {
      execution.reportInside(report)
    } else {
      report(true)
    }
  }

  /**
   * @param {NodeTest} test
   */
  function onTeardown (test) {
    try {
      host.onTeardown(test)
    } catch (error) {
      log.error('Could not finish the hooks of the node:test test "%s"', test.name, error)
    }
  }

  /**
   * Node.js only runs the root test to run the hooks that are outside of any suite.
   *
   * @param {NodeTest} root
   * @param {() => Promise<void>} run
   */
  async function runRoot (root, run) {
    await run()
    onTeardown(root)
  }

  /**
   * Runs a test once the host is ready. Node.js counts the tests that are running as soon as they start, so nothing can
   * be asynchronous in between. Otherwise the parent would start more tests than its concurrency allows.
   *
   * @param {NodeTest} test
   * @param {() => Promise<void>} run
   */
  async function runWhenReady (test, run) {
    const ready = host.prepare(test)
    if (ready) {
      const { parent } = test
      parent.activeSubtests++
      try {
        await ready
      } finally {
        parent.activeSubtests--
      }
      // It was cancelled, and reported, while waiting.
      if (settledTests.has(test)) return
    }
    return run()
  }

  /**
   * Suites have their own `run`. They have to wait before they start, so that it does not count towards their timeout.
   *
   * @param {{ run: (this: NodeTest, ...args: unknown[]) => Promise<void> }} suitePrototype
   */
  function patchSuitePrototype (suitePrototype) {
    const { run } = suitePrototype
    suitePrototype.run = function (...args) {
      if (!canManage(this) || isFilteredTest(this)) return run.apply(this, args)
      return runWhenReady(this, () => {
        try {
          // Nothing else registers a file if it does not have tests.
          host.getSuite(this)
        } catch (error) {
          log.error('Could not instrument the node:test suite "%s"', this.name, error)
        }
        return run.apply(this, args)
      })
    }
  }

  /** @this {NodeTest} */
  prototype.start = function () {
    if (!isSuitePatched && isSuite(this)) {
      isSuitePatched = true
      const suitePrototype = Object.getPrototypeOf(this)
      if (Object.hasOwn(suitePrototype, 'run') && suitePrototype !== prototype) patchSuitePrototype(suitePrototype)
    }
    return start.apply(this, arguments)
  }

  /**
   * @this {NodeTest}
   * @param {...unknown} args
   */
  prototype.run = function (...args) {
    if (!canManage(this)) return run.apply(this, args)
    if (this.parent === null) return runRoot(this, () => run.apply(this, args))
    if (isFileTest(this)) {
      return runFileTest(this, () => run.apply(this, args))
    }
    if (!isReportableTest(this) || isFilteredTest(this)) return run.apply(this, args)

    return runWhenReady(this, () => {
      const execution = executions.has(this) ? undefined : createExecution(this)
      return execution ? execution.run() : run.apply(this, args)
    })
  }

  /**
   * @this {NodeTest}
   * @param {...unknown} args
   */
  prototype.postRun = function (...args) {
    if (!canManage(this)) return postRun.apply(this, args)
    if (this.parent === null) {
      return host.finishRoot(this, () => postRun.apply(this, args))
    }

    const execution = executions.get(this)
    if (execution) return execution.onPostRun(args)
    // An ancestor calls this again for every test that is not printed yet, even if it had finished.
    if (args.length > 0 && settledTests.has(this)) return

    if (isSuite(this)) {
      if (hasOwnFailure(this)) reportSuiteFailure(this)
      onTeardown(this)
    }
    settleTest(this, postRun, args)

    if (args.length > 0 && isReportableTest(this) && !isFilteredTest(this)) {
      createExecution(this)?.reportCancelled()
    }
  }

  prototype.createSubtest = function () {
    const test = createSubtest.apply(this, arguments)
    if (this.parent === null) {
      try {
        host.onDeclaration(test)
      } catch (error) {
        log.error('Could not find the file of the node:test test "%s"', test.name, error)
      }
    }
    return test
  }

  prototype.getRunArgs = function () {
    const runArgs = getRunArgs.apply(this, arguments)
    if (runArgs?.ctx) testByContext.set(runArgs.ctx, this)
    return runArgs
  }

  prototype.createHook = function (name, fn, options) {
    if (typeof fn !== 'function') return createHook.apply(this, arguments)

    const hookFn = replaceFunction(fn, function (...args) {
      const execution = executions.get(testByContext.get(args[0]))
      return execution ? execution.runInContext(() => fn.apply(this, args)) : fn.apply(this, args)
    })
    return createHook.call(this, name, hookFn, options)
  }
}

module.exports = { patchTestPrototype }
