'use strict'

const { performance } = require('node:perf_hooks')

const { getTestAnnotations } = require('../../../dd-trace/src/ci-visibility/test-annotations')

const { getEnvironmentVariable } = require('../../../dd-trace/src/config/helper')
const {
  getEfdRetryCountForDuration,
  hasEfdRetries,
  shouldSkipEfdRetry,
} = require('../../../dd-trace/src/ci-visibility/efd-retry-policy')
const {
  getDynamicAtrRetryCount,
} = require('../../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const {
  getTestSuitePath,
  DYNAMIC_NAME_RE,
  getFailedTestReplayPromise,
  recordTestManagementExecution,
  recordAttemptToFixExecution,
  logAttemptToFixTestExecution,
} = require('../../../dd-trace/src/plugins/util/test')
const { channel } = require('../helpers/instrument')
const shimmer = require('../../../datadog-shimmer')

// test channels
const testStartCh = channel('ci:mocha:test:start')
const testFinishCh = channel('ci:mocha:test:finish')
const testDiWaitCh = channel('ci:mocha:test:di:wait')
const testAfterEachFinishCh = channel('ci:mocha:after-each:finish')
// after a test has failed, we'll publish to this channel
const testRetryCh = channel('ci:mocha:test:retry')
const errorCh = channel('ci:mocha:test:error')
const skipCh = channel('ci:mocha:test:skip')
const testFnCh = channel('ci:mocha:test:fn')
const isModifiedCh = channel('ci:mocha:test:is-modified')
// suite channels
const testSuiteErrorCh = channel('ci:mocha:test-suite:error')

/** @typedef {{ length: number, [index: number]: unknown } & Iterable<unknown>} ArgumentsLike */

const testToContext = new WeakMap()
const originalEfdFns = new WeakMap()
const originalFns = new WeakMap()
const originalPendingByTest = new WeakMap()
const originalRetriesByTest = new WeakMap()
const attemptToFixClonesByOriginal = new WeakMap()
let automaticRetryTests = new WeakSet()
let automaticRetryAttempts = new WeakMap()
let nativeRetryTests = new WeakSet()
const testToLocation = new WeakMap()
const testFileToSuiteCtx = new Map()
const datadogRetryOriginals = new WeakMap()
const wrappedFunctions = new WeakSet()
const newTests = {}
const efdTests = {}
const newTestsWithDynamicNames = new Set()
const testsAttemptToFix = new Set()
const testsQuarantined = new Set()
const testsStatuses = new Map()
const efdRetryCountByTestFullName = new Map()
const efdSlowAbortedTests = new Set()
const suiteHookFailureSuites = new Set()
let dynamicAtrRetryCountByTest = new WeakMap()
const attemptToFixExecutions = new Map()
const isMochaWorker = !!getEnvironmentVariable('MOCHA_WORKER_ID')

function waitForHitProbe () {
  const promises = {}
  testDiWaitCh.publish({ promises })
  return promises.hitBreakpointPromise
}
const loggedAttemptToFixTests = new Set()

/**
 * Checks whether a Mocha test failed, including serialized tests from parallel workers.
 *
 * @param {object} test
 */
function isTestFailed (test) {
  if (test.isFailed) {
    return test.isFailed()
  }
  if (test.isPending) {
    return !test.isPending() && test.state === 'failed'
  }
  return false
}

/**
 * Applies EFD and quarantine failure suppression to a completed Mocha runner.
 *
 * @param {object} runner
 * @param {object} config
 */
function adjustRunnerFailuresForTestOptimization (runner, config) {
  if (config.isEarlyFlakeDetectionEnabled) {
    for (const tests of Object.values(efdTests)) {
      const executedEfdTests = tests.filter(test => !test.isPending())
      const failingEfdTests = tests.filter(test => isTestFailed(test))
      const areAllEfdTestsFailing = failingEfdTests.length === executedEfdTests.length
      const nonQuarantinedFailingEfdTests = failingEfdTests.filter(test => !testsQuarantined.has(test))
      if (nonQuarantinedFailingEfdTests.length && !areAllEfdTestsFailing) {
        if (runner.stats) {
          runner.stats.failures -= nonQuarantinedFailingEfdTests.length
        }
        runner.failures -= nonQuarantinedFailingEfdTests.length
      }
    }
  }

  if (config.isTestManagementTestsEnabled) {
    let numFailedQuarantinedTests = 0
    for (const test of testsQuarantined) {
      if (isTestFailed(test)) {
        numFailedQuarantinedTests++
      }
    }
    if (runner.stats) {
      runner.stats.failures -= numFailedQuarantinedTests
    }
    runner.failures -= numFailedQuarantinedTests
  }
}

function getAfterEachHooks (testOrHook) {
  const hooks = []

  while (testOrHook.parent) {
    if (testOrHook.parent._afterEach) {
      hooks.push(...testOrHook.parent._afterEach)
    }
    testOrHook = testOrHook.parent
  }
  return hooks
}

/**
 * @param {{ file: string, fullTitle: () => string }} test
 * @param {object} config
 * @param {boolean} [config.isTestManagementTestsEnabled]
 * @param {{ mocha?: { suites?: Record<string, {
 *   tests?: Record<string, { properties?: Record<string, boolean> }>
 * }> } }} [config.testManagementTests]
 */
function getAssignedProperties (test, config) {
  return config.isTestManagementTestsEnabled
    ? config.testManagementTests?.mocha?.suites
      ?.[getTestSuitePath(test.file, process.cwd())]?.tests?.[test.fullTitle()]?.properties
    : undefined
}

function getTestProperties (test, testManagementTests) {
  const testSuite = getTestSuitePath(test.file, process.cwd())
  const testName = test.fullTitle()

  const { attempt_to_fix: isAttemptToFix, disabled: isDisabled, quarantined: isQuarantined } =
    testManagementTests?.mocha?.suites?.[testSuite]?.tests?.[testName]?.properties || {}

  const { mustFail, noAutoRetry } =
    test._ddTestAnnotations || test._ddDeclaredAnnotations || getTestAnnotations(test.fn)
  return {
    isAttemptToFix: isAttemptToFix && !noAutoRetry,
    isDisabled: isDisabled && !mustFail,
    isQuarantined: isQuarantined && !mustFail,
  }
}

function isNewTest (test, knownTests) {
  if (!knownTests?.mocha) { // invalid response, so we won't consider it as new
    return false
  }
  const testSuite = getTestSuitePath(test.file, process.cwd())
  const testName = test.fullTitle()
  const testsForSuite = knownTests.mocha?.[testSuite] || []
  return !testsForSuite.includes(testName)
}

/**
 * @param {import('mocha').Test} test
 * @param {number} duration
 * @param {import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy} retryPolicy
 */
function setEfdRetryCountForTest (test, duration, retryPolicy) {
  const testName = getTestFullName(test)
  if (efdRetryCountByTestFullName.has(testName)) {
    return
  }
  const retryCount = getEfdRetryCountForDuration(duration, retryPolicy)
  efdRetryCountByTestFullName.set(testName, retryCount)
  if (retryCount === 0) {
    efdSlowAbortedTests.add(testName)
  }
}

/**
 * @param {import('mocha').Test} test
 * @param {import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy} retryPolicy
 */
function wrapOriginalEfdTest (test, retryPolicy) {
  if (test._ddEfdDurationWrapped || typeof test.fn !== 'function') {
    return
  }
  test._ddEfdDurationWrapped = true
  const originalFn = test.fn
  originalEfdFns.set(test, originalFn)
  test.fn = shimmer.wrapFunction(originalFn, originalFn => function () {
    const start = performance.now()
    const recordDuration = () => {
      setEfdRetryCountForTest(test, performance.now() - start, retryPolicy)
    }

    if (originalFn.length > 0) {
      const args = Array.prototype.slice.call(arguments)
      args[0] = shimmer.wrapFunction(args[0], done => function (...args) {
        recordDuration()
        return done.apply(this, args)
      })
      return originalFn.apply(this, args)
    }

    try {
      const result = originalFn.apply(this, arguments)
      if (result?.then) {
        return result.then(value => {
          recordDuration()
          return value
        }, error => {
          recordDuration()
          throw error
        })
      }
      recordDuration()
      return result
    } catch (error) {
      recordDuration()
      throw error
    }
  })
}

/**
 * Disables Mocha's native retry mechanism for Datadog-managed clone retries.
 * @param {{ retries?: (count: number) => void }} test
 */
function disableMochaRetries (test) {
  if (typeof test.retries === 'function') {
    test.retries(0)
  }
}

/**
 * Checks whether a runnable belongs to a Datadog-managed clone retry feature.
 * @param {{
 *   _ddIsAttemptToFix?: boolean,
 *   _ddIsEfdRetry?: boolean,
 *   _ddIsModified?: boolean,
 *   _ddIsNew?: boolean
 * }} test
 * @param {{
 *   isEarlyFlakeDetectionEnabled?: boolean,
 *   earlyFlakeDetectionRetryPolicy?: import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy
 * }} config
 */
function isDatadogManagedRetryTest (test, config) {
  return test._ddIsAttemptToFix || isEarlyFlakeDetectionTest(test, config)
}

/**
 * Checks whether a runnable belongs to an Early Flake Detection execution.
 * @param {{
 *   _ddIsAttemptToFix?: boolean,
 *   _ddIsDisabled?: boolean,
 *   _ddIsEfdRetry?: boolean,
 *   _ddIsModified?: boolean,
 *   _ddIsNew?: boolean
 * }} test
 * @param {{
 *   isEarlyFlakeDetectionEnabled?: boolean,
 *   earlyFlakeDetectionRetryPolicy?: import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy
 * }} config
 */
function isEarlyFlakeDetectionTest (test, config) {
  return !getTestAnnotations(test.fn).noAutoRetry && !test._ddTestAnnotations?.noAutoRetry &&
    !test._ddIsAttemptToFix &&
    !test._ddIsDisabled &&
    config.isEarlyFlakeDetectionEnabled &&
    hasEfdRetries(config.earlyFlakeDetectionRetryPolicy) &&
    (test._ddIsEfdRetry || test._ddIsNew || test._ddIsModified)
}

/**
 * Checks whether a Mocha retry clone was skipped after its retry budget ended early.
 *
 * @param {object} test
 */
function shouldSkipManagedRetry (test) {
  return Boolean(test._ddShouldSkipEfdRetry || test._ddShouldSkipAttemptToFixRetry)
}

/**
 * Prevents remaining Attempt to Fix retry clones from running after a failed execution.
 *
 * @param {import('mocha').Test} test
 */
function stopAttemptToFixRetries (test) {
  const originalTest = datadogRetryOriginals.get(test) || test
  const clones = attemptToFixClonesByOriginal.get(originalTest)
  if (!clones) return

  for (const clone of clones) {
    if (clone !== test && !clone.state && !clone.pending) {
      clone.pending = true
      clone._ddShouldSkipAttemptToFixRetry = true
    }
  }
}

/**
 * @param {import('mocha').Test} test
 * @param {number} numRetries
 * @param {string[]} tags
 * @param {import('../../../dd-trace/src/ci-visibility/efd-retry-policy').EfdRetryPolicy} retryPolicy
 */
function retryTest (test, numRetries, tags, retryPolicy) {
  const suite = test.parent
  const isEfdRetry = tags.includes('_ddIsEfdRetry')
  const isAttemptToFixRetry = tags.includes('_ddIsAttemptToFix')
  const attemptToFixClones = isAttemptToFixRetry ? [] : undefined
  if (attemptToFixClones) {
    attemptToFixClonesByOriginal.set(test, attemptToFixClones)
  }
  if (!originalRetriesByTest.has(test)) originalRetriesByTest.set(test, test.retries())
  disableMochaRetries(test)
  if (isEfdRetry) {
    wrapOriginalEfdTest(test, retryPolicy)
  }
  for (let retryIndex = 0; retryIndex < numRetries; retryIndex++) {
    const clonedTest = test.clone()
    clonedTest._ddTestAnnotations = test._ddTestAnnotations
    clonedTest._ddAssignedProperties = test._ddAssignedProperties
    disableMochaRetries(clonedTest)
    datadogRetryOriginals.set(clonedTest, test)
    if (attemptToFixClones) {
      attemptToFixClones.push(clonedTest)
    }
    suite.addTest(clonedTest)
    if (isEfdRetry) {
      clonedTest._ddEfdRetryIndex = retryIndex + 1
      const originalFn = clonedTest.fn
      if (typeof originalFn === 'function') {
        clonedTest.fn = shimmer.wrapFunction(originalFn, originalFn => function (...args) {
          const efdRetryCount = efdRetryCountByTestFullName.get(getTestFullName(clonedTest))
          if (shouldSkipEfdRetry(clonedTest._ddEfdRetryIndex, efdRetryCount)) {
            clonedTest._ddShouldSkipEfdRetry = true
            this.skip()
          }
          return originalFn.apply(this, args)
        })
      }
    }
    for (const tag of tags) {
      if (tag) {
        clonedTest[tag] = true
      }
    }
    if (clonedTest._ddIsQuarantined && !clonedTest._ddIsAttemptToFix) {
      testsQuarantined.add(clonedTest)
    }
  }
}

/**
 * Restores a runnable function wrapped with its Test Optimization context.
 *
 * @param {import('mocha').Runnable} runnable
 */
function restoreRunnableFunction (runnable) {
  const wrappedFunction = runnable.fn
  if (!wrappedFunctions.has(wrappedFunction)) return

  runnable.fn = originalFns.get(wrappedFunction)
}

/**
 * Restores a test function wrapped to measure its EFD duration.
 *
 * @param {import('mocha').Test} test
 */
function restoreEfdTestFunction (test) {
  if (!originalEfdFns.has(test)) return

  test.fn = originalEfdFns.get(test)
  originalEfdFns.delete(test)
  delete test._ddEfdDurationWrapped
}

/**
 * Clears state that belongs to one Mocha runner execution and removes retry clones from prior executions.
 *
 * @param {import('mocha').Suite} rootSuite
 */
function resetRunState (rootSuite) {
  for (const key of Object.keys(newTests)) delete newTests[key]
  for (const key of Object.keys(efdTests)) delete efdTests[key]
  newTestsWithDynamicNames.clear()
  testsAttemptToFix.clear()
  testsQuarantined.clear()
  testsStatuses.clear()
  efdRetryCountByTestFullName.clear()
  efdSlowAbortedTests.clear()
  suiteHookFailureSuites.clear()
  automaticRetryTests = new WeakSet()
  automaticRetryAttempts = new WeakMap()
  nativeRetryTests = new WeakSet()
  dynamicAtrRetryCountByTest = new WeakMap()
  attemptToFixExecutions.clear()
  loggedAttemptToFixTests.clear()

  const suites = [rootSuite]
  while (suites.length) {
    const suite = suites.pop()
    const originalTests = []
    const retainedTests = new Set()
    for (const runnable of suite.tests) {
      const test = datadogRetryOriginals.get(runnable) || runnable
      if (retainedTests.has(test)) continue
      retainedTests.add(test)

      restoreRunnableFunction(test)
      restoreEfdTestFunction(test)
      if (originalPendingByTest.has(test)) {
        test.pending = originalPendingByTest.get(test)
        originalPendingByTest.delete(test)
      }
      if (originalRetriesByTest.has(test)) {
        test.retries(originalRetriesByTest.get(test))
        originalRetriesByTest.delete(test)
        if (test._retriedTest) originalRetriesByTest.delete(test._retriedTest)
      }

      delete test._ddAssignedProperties
      delete test._ddTestAnnotations
      delete test._ddIsAttemptToFix
      delete test._ddIsDisabled
      delete test._ddIsQuarantined
      delete test._ddIsModified
      delete test._ddIsNew
      delete test._ddShouldSkipEfdRetry
      delete test._ddShouldSkipAttemptToFixRetry
      attemptToFixClonesByOriginal.delete(test)
      delete test._ddTestFinishStarted
      delete test._ddTestFinishPublished
      delete test._ddIsFinalAttempt
      delete test._ddHookFailed
      delete test._ddSuppressSyntheticTestLifecycle
      delete test._ddPendingRetry
      delete test._ddPendingHookFailureFinish
      delete test._ddReporterStartFailed
      delete test._ddReporterTerminalFailed
      originalTests.push(test)
    }
    suite.tests = originalTests
    suites.push(...suite.suites)
  }
}

function getSuitesByTestFile (root) {
  const suitesByTestFile = {}
  function getSuites (suite) {
    if (suite.file) {
      if (suitesByTestFile[suite.file]) {
        suitesByTestFile[suite.file].push(suite)
      } else {
        suitesByTestFile[suite.file] = [suite]
      }
    }
    suite.suites.forEach(suite => {
      getSuites(suite)
    })
  }
  getSuites(root)

  const numSuitesByTestFile = Object.keys(suitesByTestFile).reduce((acc, testFile) => {
    acc[testFile] = suitesByTestFile[testFile].length
    return acc
  }, {})

  return { suitesByTestFile, numSuitesByTestFile }
}

function isMochaRetry (test) {
  return test._currentRetry !== undefined && test._currentRetry !== 0
}

function getIsLastRetry (test) {
  return test._currentRetry >= test._retries
}

function getTestFullName (test) {
  return `mocha.${getTestSuitePath(test.file, process.cwd())}.${test.fullTitle()}`
}

/**
 * Records every attempt for a test grouped by its full test name.
 * @param {Record<string, Array<{ file: string, fullTitle: () => string }>>} testsByFullName
 * @param {{ file: string, fullTitle: () => string }} test
 */
function recordTestAttempt (testsByFullName, test) {
  const testFullName = getTestFullName(test)
  if (testsByFullName[testFullName]) {
    testsByFullName[testFullName].push(test)
  } else {
    testsByFullName[testFullName] = [test]
  }
}

function recordRetryTrackedAttempt (test) {
  const {
    _ddIsAttemptToFix: isAttemptToFix,
    _ddIsModified: isModified,
    _ddIsNew: isNew,
  } = test

  if (isNew) {
    recordTestAttempt(newTests, test)
  }
  if (!test._ddTestAnnotations?.noAutoRetry && !isAttemptToFix && (isNew || isModified)) {
    recordTestAttempt(efdTests, test)
  }
}

function getTestStatus (test) {
  if (test.isPending()) {
    return 'skip'
  }
  if (test.isFailed() || test.timedOut) {
    return 'fail'
  }
  return 'pass'
}

function getTestToContextKey (test) {
  if (!test.fn) {
    return test
  }
  if (!wrappedFunctions.has(test.fn)) {
    return test.fn
  }
  return originalFns.get(test.fn)
}

function getTestContext (test) {
  const key = getTestToContextKey(test)
  return testToContext.get(key)
}

/**
 * Claims publication of a test finish event across Mocha's terminal event paths.
 *
 * @param {object} test
 */
function startTestFinish (test) {
  if (test._ddTestFinishStarted || test._ddTestFinishPublished) return false

  test._ddTestFinishStarted = true
  return true
}

function hasHandledHookFailure (test) {
  return test._ddHookFailed && (test._ddTestFinishPublished || test._ddPendingHookFailureFinish)
}

function suppressSyntheticTestLifecycle (test) {
  test._ddSuppressSyntheticTestLifecycle = true
  test._ddTestFinishPublished = true
}

/**
 * Copies Test Management metadata from Mocha's original runnable to its native retry clone.
 * @param {{
 *   _retriedTest?: {
 *     _ddIsDisabled?: boolean,
 *     _ddIsQuarantined?: boolean
 *   },
 *   _ddIsDisabled?: boolean,
 *   _ddIsQuarantined?: boolean
 * }} test
 */
function inheritDatadogPropertiesFromRetriedTest (test) {
  const retriedTest = test._retriedTest
  if (!retriedTest) return
  test._ddTestAnnotations = retriedTest._ddTestAnnotations
  test._ddAssignedProperties = retriedTest._ddAssignedProperties

  if (retriedTest._ddIsDisabled) {
    test._ddIsDisabled = true
  }
  if (retriedTest._ddIsQuarantined) {
    test._ddIsQuarantined = true
  }

  if (test._ddIsQuarantined && !test._ddIsAttemptToFix) {
    testsQuarantined.add(test)
  }
}

function runnableWrapper (RunnablePackage, libraryConfig) {
  const Runnable = RunnablePackage.Runnable ?? RunnablePackage
  // Mocha 12 can load its ESM class through require() without the ESM rewriter.
  // Intercept the exported prototype to observe setters in both injection modes.
  shimmer.wrap(Runnable.prototype, 'retries', retries => function () {
    if (arguments.length && automaticRetryTests.delete(this)) {
      const originalTest = this._retriedTest || this
      // afterEach can change this runnable after Mocha has already copied its budget into a queued clone.
      if (!automaticRetryAttempts.get(originalTest)?.has(this._currentRetry + 1)) {
        nativeRetryTests.add(originalTest)
      }
    }
    return retries.apply(this, arguments)
  })
  shimmer.wrap(Runnable.prototype, 'run', run => function (...args) {
    if (!testFinishCh.hasSubscribers) {
      return run.apply(this, args)
    }
    // The reason why the wrapping logic is here is because we need to cover
    // `afterEach` and `beforeEach` hooks as well.
    // It can't be done in `getOnTestHandler` because it's only called for tests.
    const isBeforeEach = this.parent._beforeEach.includes(this)
    const isAfterEach = this.parent._afterEach.includes(this)

    const isTestHook = isBeforeEach || isAfterEach
    const test = isTestHook ? this.ctx.currentTest : this

    // we restore the original user defined function
    restoreRunnableFunction(this)

    if (isDatadogManagedRetryTest(test, libraryConfig)) {
      disableMochaRetries(this)
      if (typeof args[0] === 'function') {
        const onRunnableFinished = args[0]
        args[0] = function () {
          disableMochaRetries(test)
          return onRunnableFinished.apply(this, arguments)
        }
      }
    } else if (libraryConfig?.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry &&
      !nativeRetryTests.has(test._retriedTest || test)) {
      if (!originalRetriesByTest.has(test)) {
        const originalRetries = originalRetriesByTest.get(test._retriedTest) ?? test.retries()
        originalRetriesByTest.set(test, originalRetries)
      }
      automaticRetryTests.delete(test)
      if (libraryConfig.isDynamicAtrEnabled) {
        // Dynamic ATR: set the max possible retries initially.
        // The actual duration-based count is computed after the first attempt.
        const dynamicCount = dynamicAtrRetryCountByTest.get(test._retriedTest || test)
        if (dynamicCount === undefined) {
          const maxRetries = libraryConfig.dynamicAtrBuckets
            ? Math.max(...libraryConfig.dynamicAtrBuckets)
            : libraryConfig.earlyFlakeDetectionRetryPolicy?.schedulingRetryCount ?? 0
          // Dynamic ATR guarantees one retry, including the >5m EFD fallback bucket.
          test.retries(Math.max(1, maxRetries))
        } else {
          // A beforeEach hook runs before the retry body; update the clone, not the hook.
          test.retries(dynamicCount)
        }
      } else {
        test.retries(libraryConfig.flakyTestRetriesCount)
      }
      automaticRetryTests.add(test)
    }

    if (isTestHook || this.type === 'test') {
      const ctx = getTestContext(test)

      if (ctx) {
        // we bind the test fn to the correct context
        const newFn = shimmer.wrapFunction(this.fn, originalFn => function (...args) {
          return testFnCh.runStores(ctx, () => originalFn.apply(this, args))
        })

        // we store the original function, not to lose it
        originalFns.set(newFn, this.fn)
        this.fn = newFn

        wrappedFunctions.add(this.fn)
      }
    }

    const failedTestReplayPromise = (isTestHook || this.type === 'test') &&
      test._retriedTest?._ddFailedTestReplayPromise
    if (failedTestReplayPromise) {
      delete test._retriedTest._ddFailedTestReplayPromise
      const runRunnable = () => run.apply(this, args)
      return failedTestReplayPromise.then(runRunnable, runRunnable)
    }

    return run.apply(this, args)
  })
  return RunnablePackage
}

/** @param {import('mocha').Test & { _retriedTest?: import('mocha').Test }} test */
function getDeclarationLocation (test) {
  const original = test._retriedTest || test
  return testToLocation.get(datadogRetryOriginals.get(original) || original)
}

function getOnTestHandler (isMain, config = {}) {
  return function (test) {
    if (shouldSkipManagedRetry(test) || test._ddSuppressSyntheticTestLifecycle || hasHandledHookFailure(test)) return

    // This may be a retry. If this is the case, `test.fn` is already wrapped,
    // so we need to restore it.
    restoreRunnableFunction(test)

    inheritDatadogPropertiesFromRetriedTest(test)
    // Mocha 5/6 clones lack _retriedTest, but retain the annotated callback.
    test._ddTestAnnotations ||= test._ddDeclaredAnnotations || getTestAnnotations(test.fn)
    test._ddAssignedProperties ||= getAssignedProperties(test, config)

    if (isInFailedSuite(test.parent)) {
      recordRetryTrackedAttempt(test)
      suppressSyntheticTestLifecycle(test)
      return
    }

    const {
      file: testSuiteAbsolutePath,
      title,
      _ddIsNew: isNew,
      _ddIsEfdRetry: isEfdRetry,
      _ddIsAttemptToFix: isAttemptToFix,
      _ddIsDisabled: isDisabled,
      _ddIsQuarantined: isQuarantined,
      _ddIsModified: isModified,
    } = test

    test._ddStartTime = performance.now()

    if (isEfdRetry) {
      const efdRetryCount = efdRetryCountByTestFullName.get(getTestFullName(test))
      if (shouldSkipEfdRetry(test._ddEfdRetryIndex, efdRetryCount)) {
        test.pending = true
        test._ddShouldSkipEfdRetry = true
        return
      }
    }

    const testInfo = {
      assignedProperties: test._ddAssignedProperties,
      testAnnotations: test._ddTestAnnotations || test._ddDeclaredAnnotations || getTestAnnotations(test.fn),
      testName: test.fullTitle(),
      testSuiteAbsolutePath,
      title,
      testLocation: getDeclarationLocation(test),
    }

    if (!isMain) {
      testInfo.isParallel = true
    }

    testInfo.isNew = isNew
    testInfo.isEfdRetry = isEfdRetry
    testInfo.assignedProperties = test._ddAssignedProperties
    testInfo.isAttemptToFix = isAttemptToFix
    testInfo.isDisabled = isDisabled
    testInfo.isQuarantined = isQuarantined
    testInfo.isModified = isModified
    testInfo.hasDynamicName = isNew && DYNAMIC_NAME_RE.test(test.fullTitle())
    if (testInfo.hasDynamicName) {
      newTestsWithDynamicNames.add(`${getTestSuitePath(test.file, process.cwd())} › ${test.fullTitle()}`)
    }
    if (isAttemptToFix) {
      logAttemptToFixTestExecution(
        getTestSuitePath(test.file, process.cwd()),
        test.fullTitle(),
        loggedAttemptToFixTests
      )
    }
    // Keep retry accounting aligned with Mocha's runner failure counts.
    recordRetryTrackedAttempt(test)

    if (!isAttemptToFix && isDisabled) {
      if (!originalPendingByTest.has(test)) {
        originalPendingByTest.set(test, test.pending)
      }
      test.pending = true
    }

    const ctx = testInfo
    testToContext.set(test.fn, ctx)
    testStartCh.runStores(ctx, () => {})
  }
}

function isInFailedSuite (suite) {
  while (suite) {
    if (suiteHookFailureSuites.has(suite)) return true
    suite = suite.parent
  }
  return false
}

function getFinalStatus ({
  status,
  hasFailedAllRetries,
  isFlakyTestRetriesEnabled,
  isLastAtrAttempt,
  isEfdRetry,
  isLastEfdRetry,
  isAttemptToFix,
  isLastAttemptToFix,
  attemptToFixPassed,
  hasPassedAnyEfdAttempt,
  isQuarantined,
  isDisabled,
  isFinalAttempt,
}) {
  // Note that intermediate executions DO NOT report a final status tag

  // Intermediate executions must not carry a final status, regardless of quarantine/disabled state
  const isExternalIntermediateExecution = !isEfdRetry && !isAttemptToFix && !isFinalAttempt
  const isIntermediateExecution =
    (isEfdRetry && !isLastEfdRetry) ||
    (isAttemptToFix && !isLastAttemptToFix) ||
    isExternalIntermediateExecution
  if (isIntermediateExecution) {
    return
  }

  // If the test is quarantined or disabled, its final status is skip unless attempt-to-fix takes precedence.
  if (!isAttemptToFix && (isQuarantined || isDisabled)) {
    return 'skip'
  }

  const isAtrActive = isFlakyTestRetriesEnabled && !isAttemptToFix && !isEfdRetry

  // When no retry feature is active, every execution is final
  if (!isAtrActive && !isEfdRetry && !isAttemptToFix) {
    return status
  }
  if (isAtrActive && isLastAtrAttempt) {
    return hasFailedAllRetries ? 'fail' : 'pass'
  }
  if (isEfdRetry && isLastEfdRetry) {
    return hasPassedAnyEfdAttempt ? 'pass' : 'fail'
  }
  if (isAttemptToFix && isLastAttemptToFix) {
    return attemptToFixPassed ? 'pass' : 'fail'
  }
}

function getTestFinishInfo (test, status, config, error) {
  let hasFailedAllRetries = false
  let attemptToFixPassed = false
  let attemptToFixFailed = false

  const testName = getTestFullName(test)
  if (
    isEarlyFlakeDetectionTest(test, config) &&
    !test._ddIsEfdRetry &&
    !efdRetryCountByTestFullName.has(testName)
  ) {
    const duration = test.duration > 0 ? test.duration : performance.now() - test._ddStartTime
    setEfdRetryCountForTest(test, duration, config.earlyFlakeDetectionRetryPolicy)
  }

  // Dynamic ATR: after the first attempt, compute the duration-based retry budget.
  // Mocha's native retry clones point to the original test, independently of duplicate titles.
  const originalTest = test._retriedTest || test
  if (
    config.isDynamicAtrEnabled &&
    config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry &&
    !test._ddIsAttemptToFix &&
    !test._ddIsEfdRetry &&
    !dynamicAtrRetryCountByTest.has(originalTest) &&
    test._currentRetry === 0
  ) {
    const duration = test.duration > 0 ? test.duration : performance.now() - test._ddStartTime
    const dynamicCount = getDynamicAtrRetryCount(
      duration,
      config.earlyFlakeDetectionRetryPolicy,
      config.dynamicAtrBuckets
    )
    dynamicAtrRetryCountByTest.set(originalTest, dynamicCount)
  }

  if (testsStatuses.get(testName)) {
    testsStatuses.get(testName).push(status)
  } else {
    testsStatuses.set(testName, [status])
  }
  const testStatuses = testsStatuses.get(testName)

  const isAttemptToFixStopped = test._ddIsAttemptToFix && status === 'fail'
  if (isAttemptToFixStopped) {
    stopAttemptToFixRetries(test)
  }
  const isLastAttempt = isAttemptToFixStopped ||
    testStatuses.length === config.testManagementAttemptToFixRetries + 1
  const efdRetryCount = efdRetryCountByTestFullName.get(testName) ??
    config.earlyFlakeDetectionRetryPolicy.schedulingRetryCount
  const isLastEfdRetry = testStatuses.length === efdRetryCount + 1
  // Mocha aborts native retries on hook failure, even when the retry budget is not exhausted.
  const isTerminalHookFailure = test._ddHookFailed && !isDatadogManagedRetryTest(test, config)
  const isLastAtrAttempt = isTerminalHookFailure || getIsLastRetry(test) ||
    (config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry && status === 'pass')

  // Needed for the getFinalStatus call. This is because EFD does NOT tag as
  // EFD retry the first run of the test. It only tags as retries the clones
  const isEfdRetry = isEarlyFlakeDetectionTest(test, config)

  if (test._ddIsAttemptToFix && isLastAttempt) {
    if (testStatuses.includes('fail')) {
      attemptToFixFailed = true
    }
    if (testStatuses.every(status => status === 'fail')) {
      hasFailedAllRetries = true
    } else if (testStatuses.every(status => status === 'pass')) {
      attemptToFixPassed = true
    }
  }

  if (test._ddIsEfdRetry && efdRetryCount > 0 && isLastEfdRetry &&
    testStatuses.every(status => status === 'fail')) {
    hasFailedAllRetries = true
  }

  // ATR: mark terminal attempts when every executed attempt failed.
  if (config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry &&
    !test._ddIsAttemptToFix && !test._ddIsEfdRetry &&
    isLastAtrAttempt && testStatuses.every(status => status === 'fail')) {
    hasFailedAllRetries = true
  }

  const isAttemptToFixRetry = test._ddIsAttemptToFix && testStatuses.length > 1
  const isAtrRetry = config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry &&
    automaticRetryAttempts.get(test._retriedTest || test)?.has(test._currentRetry) &&
    !test._ddIsAttemptToFix &&
    !test._ddIsEfdRetry
  const isFinalAttempt = isTerminalHookFailure || status !== 'fail' || test._currentRetry >= test._retries

  const isFlakyTestRetriesEnabled = config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry
  const { _ddIsAttemptToFix, _ddIsQuarantined, _ddIsDisabled } = test

  const finalStatus = getFinalStatus({
    status,
    hasFailedAllRetries,
    isFlakyTestRetriesEnabled,
    isLastAtrAttempt,
    isEfdRetry,
    isLastEfdRetry,
    isAttemptToFix: _ddIsAttemptToFix,
    isLastAttemptToFix: isLastAttempt,
    attemptToFixPassed,
    hasPassedAnyEfdAttempt: testStatuses.includes('pass'),
    isQuarantined: _ddIsQuarantined,
    isDisabled: _ddIsDisabled,
    isFinalAttempt,
  })

  if (!isMochaWorker) {
    recordTestManagementExecution({
      testSuite: getTestSuitePath(test.file, process.cwd()),
      testName: test.fullTitle(),
      status,
      isAttemptToFix: _ddIsAttemptToFix,
      isDisabled: _ddIsDisabled,
      isQuarantined: _ddIsQuarantined,
    })
  }

  if (_ddIsAttemptToFix) {
    recordAttemptToFixExecution(attemptToFixExecutions, {
      testSuite: getTestSuitePath(test.file, process.cwd()),
      testName: test.fullTitle(),
      status,
      isDisabled: _ddIsDisabled,
      isQuarantined: _ddIsQuarantined,
    })
  }

  return {
    hasFailedAllRetries,
    attemptToFixPassed,
    attemptToFixFailed,
    isAttemptToFixRetry,
    isAtrRetry,
    finalStatus,
    earlyFlakeAbortReason: efdSlowAbortedTests.has(testName) ? 'slow' : undefined,
  }
}

function getOnTestEndHandler (config, finalAttemptHandlers) {
  return async function (test) {
    if (shouldSkipManagedRetry(test) || test._ddSuppressSyntheticTestLifecycle || hasHandledHookFailure(test)) {
      return
    }
    const shouldWaitForHitProbe = test._retriedTest?._ddShouldWaitForHitProbe
    const ctx = getTestContext(test)
    const status = getTestStatus(test)
    const shouldFinishTest = ctx && (
      test._ddReporterStartFailed ||
      test._ddReporterTerminalFailed ||
      !test.fn ||
      !getAfterEachHooks(test).length ||
      (test._ddIsDisabled && !test._ddIsAttemptToFix)
    )
    if (shouldFinishTest && !startTestFinish(test)) return
    let testFinishInfo
    let isFinalAttempt = false

    // If there are afterEach hooks to run, we don't finish the test yet.
    // Static skips have no function and never execute hooks. Disabled tests also finish immediately.
    // In older mocha versions, pending tests don't run afterEach hooks, so we can't rely on
    // getOnHookEndHandler to finish the test. This mirrors Jest's approach where the skip handler
    // directly sets finalStatus without waiting for hooks
    if (!ctx && test.isPending()) {
      test._ddIsFinalAttempt = true
      isFinalAttempt = true
    }

    if (shouldFinishTest) {
      testFinishInfo = getTestFinishInfo(test, status, config, ctx.err || test.err)
      if (testFinishInfo.finalStatus !== undefined) {
        test._ddIsFinalAttempt = true
        isFinalAttempt = true
      }
    }

    if (isFinalAttempt) {
      finalAttemptHandlers?.onStart?.(test)
    }

    const finish = () => {
      if (shouldFinishTest) {
        test._ddTestFinishPublished = true
        testFinishCh.publish({
          status,
          hasBeenRetried: isMochaRetry(test),
          isLastRetry: getIsLastRetry(test),
          ...testFinishInfo,
          ...ctx.currentStore,
        })
      }

      if (isFinalAttempt) {
        finalAttemptHandlers?.onFinish?.(test)
      }
    }

    if (shouldWaitForHitProbe) {
      const waitForHitProbePromise = waitForHitProbe()
      if (shouldFinishTest && config.isTestFailureVideosEnabled && !test.isPending()) {
        // Mocha does not await test-end listeners. Its hookUp continuation must wait even without teardown hooks.
        test._ddDeferredHookEnd = { waitForHitProbePromise, publishTestFinish: finish }
        return
      }
      await waitForHitProbePromise
    }
    finish()
  }
}

function getOnHookEndHandler (config, finalAttemptHandlers) {
  return function (hook) {
    const test = hook.ctx.currentTest
    const afterEachHooks = getAfterEachHooks(hook)
    if (test && afterEachHooks.includes(hook)) { // only if it's an afterEach
      const isLastAfterEach = afterEachHooks.indexOf(hook) === afterEachHooks.length - 1
      if (isLastAfterEach) {
        const status = getTestStatus(test)
        const ctx = getTestContext(test)
        // Disabled tests are already finished in getOnTestEndHandler,
        // skip to avoid double-publishing
        if (ctx && !test._ddPendingRetry && (!test._ddIsDisabled || test._ddIsAttemptToFix) && startTestFinish(test)) {
          const testFinishInfo = getTestFinishInfo(test, status, config, ctx.err || test.err)
          const isFinalAttempt = testFinishInfo.finalStatus !== undefined
          const publishTestFinish = () => {
            test._ddTestFinishPublished = true
            testFinishCh.publish({
              status,
              hasBeenRetried: isMochaRetry(test),
              isLastRetry: getIsLastRetry(test),
              ...testFinishInfo,
              ...ctx.currentStore,
            })
            if (isFinalAttempt) {
              test._ddIsFinalAttempt = true
            }
          }
          if (test._retriedTest?._ddShouldWaitForHitProbe) {
            if (isFinalAttempt) {
              finalAttemptHandlers?.onStart?.(test)
            }
            test._ddDeferredHookEnd = {
              waitForHitProbePromise: waitForHitProbe(),
              publishTestFinish,
              onFinish: isFinalAttempt ? () => finalAttemptHandlers?.onFinish?.(test) : undefined,
            }
            return
          }
          publishTestFinish()
        }
      }
    }
  }
}

function finishDeferredHookEnd (test) {
  const deferredHookEnd = test?._ddDeferredHookEnd
  if (!deferredHookEnd) return

  const finish = () => {
    try {
      return deferredHookEnd.publishTestFinish()
    } finally {
      deferredHookEnd.onFinish?.()
    }
  }

  delete test._ddDeferredHookEnd
  if (!deferredHookEnd.waitForHitProbePromise) return finish()

  return deferredHookEnd.waitForHitProbePromise.then(
    finish,
    finish
  )
}

/**
 * Runs a Failed Test Replay hookUp callback after pending DI operations that must happen first.
 *
 * @param {(...args: unknown[]) => unknown} fn - Original hookUp completion callback.
 * @param {object} test - Mocha test currently owning the hook.
 * @param {Promise<void>|undefined} failedTestReplayPromise - Pending Failed Test Replay wait, if any.
 * @param {unknown} hookThis - Callback receiver.
 * @param {ArgumentsLike} args - Arguments passed by Mocha.
 * @returns {unknown}
 */
function runFailedTestReplayHookUpCallback (fn, test, failedTestReplayPromise, hookThis, args) {
  if (test._ddPendingHookFailureFinish) {
    // Mocha restarts teardown at the failed suite's parent. Only the last hookUp completes the attempt.
    const failedSuite = /** @type {import('mocha').Suite|undefined} */ (args[1])
    if (args[0] && failedSuite?.parent) return fn.apply(hookThis, /** @type {unknown[]} */ (args))
    const finish = test._ddPendingHookFailureFinish
    delete test._ddPendingHookFailureFinish
    finish()
  }
  const pendingRetry = test._ddPendingRetry
  if (pendingRetry) {
    delete test._ddPendingRetry
    failedTestReplayPromise = pendingRetry()
  }
  const continueAfterCapture = () => {
    const context = { onDone: () => fn.apply(hookThis, args), isWaiting: false }
    testAfterEachFinishCh.publish(context)
    return context.isWaiting ? undefined : context.onDone()
  }
  const continueAfterProbe = () => {
    const deferredHookEndPromise = finishDeferredHookEnd(test)
    if (deferredHookEndPromise) {
      return deferredHookEndPromise.then(continueAfterCapture, continueAfterCapture)
    }
    return continueAfterCapture()
  }

  if (failedTestReplayPromise) {
    return failedTestReplayPromise.then(continueAfterProbe, continueAfterProbe)
  }
  return continueAfterProbe()
}

/**
 * Wraps Mocha's hookUp completion callback so retries wait for DI before continuing.
 *
 * @param {(...args: unknown[]) => unknown} fn - Original hookUp completion callback.
 * @param {object} test - Mocha test currently owning the hook.
 * @param {Promise<void>|undefined} failedTestReplayPromise - Pending Failed Test Replay wait, if any.
 * @returns {(...args: unknown[]) => unknown}
 */
function wrapFailedTestReplayHookUpCallback (fn, test, failedTestReplayPromise) {
  return shimmer.wrapCallback(fn, fn => function () {
    return runFailedTestReplayHookUpCallback(fn, test, failedTestReplayPromise, this, arguments)
  })
}

const patchedFailedTestReplayHookUp = new WeakSet()

function patchFailedTestReplayHookUp (Runner) {
  if (patchedFailedTestReplayHookUp.has(Runner)) return

  patchedFailedTestReplayHookUp.add(Runner)
  shimmer.wrap(Runner.prototype, 'hookUp', hookUp => function (name, fn) {
    const test = name === 'afterEach' && this.test
    if (!test) {
      return hookUp.apply(this, arguments)
    }

    const failedTestReplayPromise = test._ddFailedTestReplayPromise
    if (failedTestReplayPromise) {
      delete test._ddFailedTestReplayPromise
    }

    return hookUp.call(this, name, wrapFailedTestReplayHookUpCallback(fn, test, failedTestReplayPromise))
  })
}

function getOnFailHandler (isMain, config) {
  return function (testOrHook, err) {
    const testFile = testOrHook.file
    let test = testOrHook
    const isHook = testOrHook.type === 'hook'
    const isBeforeEachHook = isHook && testOrHook.parent?._beforeEach?.includes(testOrHook)
    const isAfterEachHook = isHook && testOrHook.parent?._afterEach?.includes(testOrHook)
    const isTestHook = isBeforeEachHook || isAfterEachHook
    if (isHook && !isTestHook && testOrHook.parent) {
      suiteHookFailureSuites.add(testOrHook.parent)
    }
    if (isHook && testOrHook.ctx) {
      test = testOrHook.ctx.currentTest
    }
    let testContext
    if (test) {
      if (!isHook && (
        shouldSkipManagedRetry(test) || test._ddSuppressSyntheticTestLifecycle || hasHandledHookFailure(test)
      )) return

      testContext = getTestContext(test)
    }
    if (testContext) {
      if (isTestHook && startTestFinish(test)) {
        delete test._ddPendingRetry
        const hookError = new Error(`${testOrHook.fullTitle()}: ${err.message}`, { cause: err })
        hookError.name = err.name
        hookError.stack = err.stack
        testContext.err = hookError
        errorCh.runStores(testContext, () => {})
        // Mocha marks the hook failed, so record the test failure before computing final metadata.
        test._ddHookFailed = true
        if (isBeforeEachHook && testOrHook.parent) {
          suiteHookFailureSuites.add(testOrHook.parent)
        }
        const finish = () => {
          const testFinishInfo = getTestFinishInfo(test, 'fail', config, testContext.err)
          if (testFinishInfo.finalStatus !== undefined) {
            test._ddIsFinalAttempt = true
          }
          test._ddTestFinishPublished = true
          testFinishCh.publish({
            status: 'fail',
            hasBeenRetried: isMochaRetry(test),
            ...testFinishInfo,
            ...testContext.currentStore,
          })
        }
        if (config.isTestFailureVideosEnabled) {
          test._ddPendingHookFailureFinish = finish
        } else {
          finish()
        }
      } else {
        testContext.err = err
        errorCh.runStores(testContext, () => {})
      }
    }

    if (isMain) {
      const testSuiteContext = testFileToSuiteCtx.get(testFile)

      if (testSuiteContext) {
        // we propagate the error to the suite
        const testSuiteError = new Error(
          `"${testOrHook.parent.fullTitle()}" failed with message "${err.message}"`
        )
        testSuiteError.stack = err.stack
        testSuiteContext.error = testSuiteError
        testSuiteErrorCh.runStores(testSuiteContext, () => {})
      }
    }
  }
}

function getOnTestRetryHandler (config) {
  return function (test, err) {
    if (automaticRetryTests.has(test)) {
      // Mocha has already queued the clone; later budget changes cannot change its scheduling owner.
      const originalTest = test._retriedTest || test
      let attempts = automaticRetryAttempts.get(originalTest)
      if (!attempts) {
        attempts = new Set()
        automaticRetryAttempts.set(originalTest, attempts)
      }
      attempts.add(test._currentRetry + 1)
    }
    const isFirstAttempt = test._currentRetry === 0
    const isDynamicAtrTest = config.isDynamicAtrEnabled &&
      config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry &&
      automaticRetryTests.has(test) &&
      !test._ddIsAttemptToFix &&
      !isEarlyFlakeDetectionTest(test, config)
    if (isDynamicAtrTest && isFirstAttempt) {
      const dynamicCount = getDynamicAtrRetryCount(
        test.duration > 0 ? test.duration : performance.now() - test._ddStartTime,
        config.earlyFlakeDetectionRetryPolicy,
        config.dynamicAtrBuckets
      )
      dynamicAtrRetryCountByTest.set(test._retriedTest || test, dynamicCount)
      // Mocha emits retry before its next attempt starts; narrow its ceiling here.
      test._retries = dynamicCount
    }

    if ((config.isFlakyTestRetriesEnabled || config.isTestFailureVideosEnabled) && getAfterEachHooks(test).length) {
      // Mocha queues retries before afterEach; a hook failure can still cancel the retry.
      test._ddPendingRetry = () => publishTestRetry(test, err, config)
      return
    }
    test._ddFailedTestReplayPromise = publishTestRetry(test, err, config)
  }
}

/**
 * Finishes a failed attempt once its afterEach hooks have allowed the retry to proceed.
 * @param {import('mocha').Test} test
 * @param {Error} err
 * @param {{ isFlakyTestRetriesEnabled?: boolean }} config
 */
function publishTestRetry (test, err, config) {
  const isFirstAttempt = test._currentRetry === 0
  let failedTestReplayPromise
  const ctx = getTestContext(test)
  if (ctx) {
    const willBeRetried = test._currentRetry < test._retries
    const isAtrRetry = !isFirstAttempt &&
      config.isFlakyTestRetriesEnabled && !test._ddTestAnnotations?.noAutoRetry &&
      automaticRetryAttempts.get(test._retriedTest || test)?.has(test._currentRetry) &&
      !test._ddIsAttemptToFix &&
      !test._ddIsEfdRetry
    const promises = {}
    testRetryCh.publish({
      isFirstAttempt,
      err,
      willBeRetried,
      test,
      isAtrRetry,
      promises,
      ...ctx.currentStore,
    })
    failedTestReplayPromise = getFailedTestReplayPromise(promises)
  }
  const key = getTestToContextKey(test)
  testToContext.delete(key)
  return failedTestReplayPromise
}

function getOnPendingHandler () {
  return function (test) {
    if (shouldSkipManagedRetry(test)) {
      return
    }
    const {
      file: testSuiteAbsolutePath,
      title,
    } = test

    const testInfo = {
      assignedProperties: test._ddAssignedProperties,
      testAnnotations: test._ddTestAnnotations || test._ddDeclaredAnnotations || getTestAnnotations(test.fn),
      testName: test.fullTitle(),
      testSuiteAbsolutePath,
      title,
      testLocation: getDeclarationLocation(test),
    }

    const ctx = getTestContext(test)
    if (ctx) {
      skipCh.publish(testInfo)
    } else {
      // if there is no context, the test has been skipped through `test.skip`
      // or the parent suite is skipped
      const testCtx = testInfo
      if (test.fn) {
        testToContext.set(test.fn, testCtx)
      } else {
        testToContext.set(test, testCtx)
      }
      skipCh.runStores(testCtx, () => {})
    }
  }
}

// Hook to add retries to tests if Test Management or EFD is enabled
function getRunTestsWrapper (runTests, config) {
  return function (suite) {
    for (const test of suite.tests) {
      test._ddTestAnnotations = test.fn
        ? getTestAnnotations(originalFns.get(test.fn) || test.fn)
        : test._ddDeclaredAnnotations || getTestAnnotations()
      test._ddAssignedProperties = getAssignedProperties(test, config)
    }
    if (config.isTestManagementTestsEnabled) {
      suite.tests.forEach((test) => {
        const { isAttemptToFix, isDisabled, isQuarantined } = getTestProperties(test, config.testManagementTests)
        if (isAttemptToFix && !test.isPending()) {
          test._ddIsAttemptToFix = true
          test._ddIsDisabled = isDisabled
          test._ddIsQuarantined = isQuarantined
          // This is needed to know afterwards which ones have been retried to ignore its result
          testsAttemptToFix.add(test)
          retryTest(
            test,
            config.testManagementAttemptToFixRetries,
            ['_ddIsAttemptToFix', isDisabled && '_ddIsDisabled', isQuarantined && '_ddIsQuarantined']
          )
        } else if (isDisabled) {
          test._ddIsDisabled = true
        } else if (isQuarantined) {
          testsQuarantined.add(test)
          test._ddIsQuarantined = true
        }
      })
    }

    if (config.isImpactedTestsEnabled) {
      suite.tests.forEach((test) => {
        isModifiedCh.publish({
          modifiedFiles: config.modifiedFiles,
          file: test.file || suite.file,
          title: test.title,
          testLocation: getDeclarationLocation(test),
          onDone: (isModified) => {
            if (isModified) {
              test._ddIsModified = true
              if (!test.isPending() && isEarlyFlakeDetectionTest(test, config)) {
                retryTest(
                  test,
                  config.earlyFlakeDetectionRetryPolicy.schedulingRetryCount,
                  ['_ddIsModified', '_ddIsEfdRetry', test._ddIsQuarantined && '_ddIsQuarantined'],
                  config.earlyFlakeDetectionRetryPolicy
                )
              }
            }
          },
        })
      })
    }

    if (config.isKnownTestsEnabled) {
      // by the time we reach `this.on('test')`, it is too late. We need to add retries here
      suite.tests.forEach((test) => {
        if (!test.isPending() && isNewTest(test, config.knownTests)) {
          test._ddIsNew = true
          if (!test._ddIsModified && isEarlyFlakeDetectionTest(test, config)) {
            retryTest(
              test,
              config.earlyFlakeDetectionRetryPolicy.schedulingRetryCount,
              ['_ddIsNew', '_ddIsEfdRetry', test._ddIsQuarantined && '_ddIsQuarantined'],
              config.earlyFlakeDetectionRetryPolicy
            )
          }
        }
      })
    }

    return runTests.apply(this, arguments)
  }
}

module.exports = {
  isNewTest,
  getTestProperties,
  getSuitesByTestFile,
  isMochaRetry,
  getTestFullName,
  getTestStatus,
  runnableWrapper,
  testToContext,
  originalFns,
  getTestContext,
  testToLocation,
  getOnTestHandler,
  getOnTestEndHandler,
  getOnTestRetryHandler,
  getOnHookEndHandler,
  finishDeferredHookEnd,
  wrapFailedTestReplayHookUpCallback,
  patchFailedTestReplayHookUp,
  getOnFailHandler,
  getOnPendingHandler,
  testFileToSuiteCtx,
  getRunTestsWrapper,
  resetRunState,
  newTests,
  efdTests,
  newTestsWithDynamicNames,
  testsQuarantined,
  testsAttemptToFix,
  testsStatuses,
  attemptToFixExecutions,
  loggedAttemptToFixTests,
  adjustRunnerFailuresForTestOptimization,
}
