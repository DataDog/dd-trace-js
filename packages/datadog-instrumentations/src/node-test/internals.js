'use strict'

// Everything that depends on the shape of Node.js' internal `Test` class lives here. None of it is public API, so
// `isSupportedPrototype` and `isSupportedTest` have to accept it before anything else in this file is used.

const { getCallSites } = require('../../../dd-trace/src/plugins/util/stacktrace')

const PROTOTYPE_METHODS = ['run', 'postRun', 'createHook', 'createSubtest', 'getRunArgs', 'isClearToSend', 'start']

const INSTANCE_FIELDS = [
  'abortController',
  'activeSubtests',
  'diagnostics',
  'endTime',
  'error',
  'fn',
  'hooks',
  'isTodo',
  'name',
  'parent',
  'passed',
  'pendingSubtests',
  'readySubtests',
  'reporter',
  'root',
  'signal',
  'skipped',
  'startTime',
  'subtests',
  'waitingOn',
]

// State that one execution of a test leaves behind. Not every Node.js version has all of it.
const ATTEMPT_FIELDS = [
  'abortController',
  'activeSubtests',
  'cancelled',
  'diagnostics',
  'endTime',
  'error',
  'finished',
  'hooks',
  'isTodo',
  'message',
  'mock',
  'nextReportOrder',
  'outputSubtestCount',
  'passed',
  'pendingSubtests',
  'pendingSubtestsScheduled',
  'plan',
  'readySubtests',
  'runOnlySubtests',
  'signal',
  'skipped',
  'startTime',
  'subtests',
  'subtestsPromise',
  'unfinishedSubtests',
  'waitingOn',
]

// Node.js 18 and 20 report the tests that a filter excludes as skipped tests, instead of marking them as filtered.
const FILTERED_TEST_MESSAGES = new Set(['test name does not match pattern', '\'only\' option not set'])

const TEST_RUNNER_PREFIX = 'node:internal/test_runner/'

// Tests can replace the globals. This file loads before them.
const dateNow = Date.now
const realSetImmediate = setImmediate

const noop = () => {}

/**
 * The parts of Node.js' internal `Test` class that the instrumentation uses.
 *
 * @typedef {object} NodeTest
 * @property {string} name
 * @property {NodeTest|null} parent
 * @property {NodeTest} root
 * @property {Function} fn
 * @property {boolean} passed
 * @property {boolean} skipped
 * @property {boolean} [isTodo]
 * @property {boolean} [cancelled]
 * @property {boolean} [finished]
 * @property {boolean} [filtered]
 * @property {string[]} diagnostics
 * @property {object[]} pendingSubtests
 * @property {string|null} [message]
 * @property {(Error & { code?: string, cause?: unknown, failureType?: string })|null} error
 * @property {bigint|null} startTime
 * @property {bigint|null} endTime
 * @property {number} activeSubtests
 * @property {NodeTest[]} subtests
 * @property {Record<string, object[]|number>} hooks
 * @property {Map<number, NodeTest>} readySubtests
 * @property {Set<NodeTest>} [unfinishedSubtests]
 * @property {AbortController} abortController
 * @property {AbortSignal} signal
 * @property {AbortSignal} [outerSignal]
 * @property {import('node:events').EventEmitter & { end: () => void, complete?: Function }} reporter
 * @property {{ line: number, column: number, file: string }} [loc]
 * @property {string} [entryFile]
 * @property {string} [hookType]
 * @property {string} [reportedType]
 * @property {{ cwd?: string, forceExit?: boolean }} [config]
 * @property {{ success?: boolean, watching?: boolean, snapshotManager?: SnapshotManager|null }} [harness]
 * @property {() => boolean} isClearToSend
 * @property {() => object} [getCtx]
 * @property {() => { details: Record<string, unknown>, directive?: object }} [getReportDetails]
 *
 * @typedef {{ nameCounts?: Map<string, number>, snapshots?: Record<string, string> }} SnapshotFile
 *
 * @typedef {{ cache?: Map<string, SnapshotFile>, updateSnapshots?: boolean }} SnapshotManager
 *
 * @typedef {Record<string, unknown>} AttemptSnapshot
 */

/**
 * @param {object} prototype
 */
function isSupportedPrototype (prototype) {
  return PROTOTYPE_METHODS.every(method => typeof prototype[method] === 'function')
}

/**
 * @param {NodeTest} test
 */
function isSupportedTest (test) {
  return INSTANCE_FIELDS.every(field => Object.hasOwn(test, field)) &&
    Array.isArray(test.subtests) &&
    Array.isArray(test.hooks?.beforeEach) &&
    typeof test.root?.reporter?.end === 'function'
}

/**
 * @param {NodeTest} test
 */
function isFileTest (test) {
  return test.constructor.name === 'FileTest'
}

/**
 * @param {NodeTest} test
 */
function isSuite (test) {
  return test.reportedType === 'suite'
}

/**
 * @param {NodeTest} test
 */
function isHook (test) {
  return test.hookType !== undefined
}

/**
 * @param {NodeTest} test
 */
function isFilteredTest (test) {
  return Boolean(test.filtered) || (test.skipped && FILTERED_TEST_MESSAGES.has(test.message))
}

/**
 * Returns the test name including its ancestors, as `--test-name-pattern` sees it.
 *
 * @param {NodeTest} test
 */
function getTestName (test) {
  let { name } = test
  for (let ancestor = test.parent; ancestor && ancestor.parent !== null; ancestor = ancestor.parent) {
    name = `${ancestor.name} ${name}`
  }
  return name
}

/**
 * Returns what made the test fail, instead of the error that Node.js wraps it with.
 *
 * @param {NodeTest} test
 * @returns {Error|undefined}
 */
function getTestError (test) {
  let { error } = test
  // The tests of a suite that could not be set up are cancelled, which does not say what went wrong.
  if (error?.failureType === 'cancelledByParent' && test.parent && isSuite(test.parent) && test.parent.error) {
    error = test.parent.error
  }
  if (!error) return
  const { cause } = error
  return error.code === 'ERR_TEST_FAILURE' && cause !== null && typeof cause === 'object' && 'message' in cause
    ? /** @type {Error} */ (cause)
    : error
}

/**
 * @param {NodeTest} test
 * @returns {'pass'|'fail'|'skip'}
 */
function getTestStatus (test) {
  if (test.skipped || test.isTodo) return 'skip'
  return test.passed ? 'pass' : 'fail'
}

/**
 * Why the user, or Test Optimization, skipped a test.
 *
 * @param {NodeTest} test
 */
function getSkipReason ({ skipped, message }) {
  return skipped && typeof message === 'string' && message !== '' ? message : undefined
}

/**
 * @param {NodeTest['hooks']} hooks
 * @returns {NodeTest['hooks']}
 */
function copyHooks (hooks) {
  const copy = Object.create(null)
  for (const name of Object.keys(hooks)) {
    const value = hooks[name]
    copy[name] = Array.isArray(value) ? [...value] : value
  }
  return copy
}

/**
 * @param {NodeTest} test
 * @returns {AttemptSnapshot}
 */
function takeSnapshot (test) {
  const snapshot = {}
  for (const field of ATTEMPT_FIELDS) {
    if (Object.hasOwn(test, field)) snapshot[field] = test[field]
  }
  return snapshot
}

/**
 * Takes the snapshot that later attempts start from. It has to be taken before the test runs.
 *
 * @param {NodeTest} test
 * @returns {AttemptSnapshot}
 */
function takeInitialSnapshot (test) {
  const snapshot = takeSnapshot(test)
  snapshot.hooks = copyHooks(test.hooks)
  snapshot.diagnostics = [...snapshot.diagnostics]
  return snapshot
}

/**
 * @param {NodeTest} test
 */
function getSnapshotFile (test) {
  return test.root.harness?.snapshotManager?.cache?.get(/** @type {string} */ (test.entryFile))
}

/**
 * Returns the name that identifies the snapshots of a test.
 *
 * @param {NodeTest} test
 */
function getSnapshotName (test) {
  let { name } = test
  for (let ancestor = test.parent; ancestor && ancestor.parent !== null; ancestor = ancestor.parent) {
    name = `${ancestor.name} > ${name}`
  }
  return name
}

/**
 * Returns the number that Node.js gives to the next snapshot assertion of a test.
 *
 * @param {NodeTest} test
 */
function getSnapshotNumber (test) {
  return getSnapshotFile(test)?.nameCounts?.get(getSnapshotName(test))
}

/**
 * Removes the traces that an attempt left in the snapshots. Otherwise the next one would look for snapshots that do not
 * exist, or a new snapshot file would have the ones of the attempts that were discarded.
 *
 * @param {NodeTest} test
 * @param {Map<string, number|undefined>} initialNumbers By snapshot name.
 * @returns {() => void} Puts the snapshots back, for when there is no next attempt after all.
 */
function restoreSnapshots (test, initialNumbers) {
  const snapshotFile = getSnapshotFile(test)
  const nameCounts = snapshotFile?.nameCounts
  if (!nameCounts) return noop

  const { snapshots } = snapshotFile
  /** @type {Record<string, string>} */
  const removed = {}
  /** @type {Map<string, number>} */
  const usedNumbers = new Map()

  for (const [name, initialNumber] of initialNumbers) {
    const end = nameCounts.get(name) ?? 1
    usedNumbers.set(name, end)
    if (test.root.harness?.snapshotManager?.updateSnapshots && snapshots) {
      for (let number = initialNumber ?? 1; number < end; number++) {
        const key = escapeSnapshotKey(`${name} ${number}`)
        if (key in snapshots) removed[key] = snapshots[key]
        delete snapshots[key]
      }
    }
    if (initialNumber === undefined) {
      nameCounts.delete(name)
    } else {
      nameCounts.set(name, initialNumber)
    }
  }
  return () => {
    for (const [name, number] of usedNumbers) {
      // Another test can have used even more.
      if (number > (nameCounts.get(name) ?? 1)) nameCounts.set(name, number)
    }
    for (const key of Object.keys(removed)) snapshots[key] ??= removed[key]
  }
}

/**
 * Escapes a key like Node.js does before it writes it.
 *
 * @param {string} key
 */
function escapeSnapshotKey (key) {
  return JSON.stringify(key).slice(1, -1).replaceAll('`', '\\`').replaceAll('${', '\\${')
}

/**
 * Whether the tests with these names have made snapshot assertions.
 *
 * @param {NodeTest} test
 * @param {Map<string, number|undefined>} initialNumbers By snapshot name.
 */
function hasUsedSnapshots (test, initialNumbers) {
  const nameCounts = getSnapshotFile(test)?.nameCounts
  if (!nameCounts) return false
  for (const [name, initialNumber] of initialNumbers) {
    if (nameCounts.get(name) !== initialNumber) return true
  }
  return false
}

/**
 * Whether another test of the file with the same full name has been running at some point since the given time. Node.js
 * numbers the snapshots of both together.
 *
 * @param {NodeTest} test
 * @param {bigint} since
 */
function hasOverlappingNamesake (test, since) {
  const names = []
  for (let current = test; current.parent; current = current.parent) names.push(current.name)

  let namesakes = [test.root]
  for (const name of names.reverse()) {
    namesakes = namesakes.flatMap(({ subtests }) => subtests.filter(subtest => subtest.name === name))
  }
  return namesakes.some(other => {
    return other !== test && other.entryFile === test.entryFile && other.startTime !== null &&
      (other.endTime === null || other.endTime >= since)
  })
}

/**
 * Returns the test to the state it had before running. Containers are replaced rather than emptied because the
 * snapshot of the previous attempt still refers to them.
 *
 * @param {NodeTest} test
 * @param {AttemptSnapshot} initialSnapshot
 */
function resetTest (test, initialSnapshot) {
  const { readySubtests, unfinishedSubtests } = test
  Object.assign(test, initialSnapshot)

  test.hooks = copyHooks(test.hooks)
  test.diagnostics = [...test.diagnostics]
  test.subtests = []
  test.pendingSubtests = []
  const { constructor: ReadySubtests } = readySubtests
  test.readySubtests = new ReadySubtests()
  if (unfinishedSubtests) {
    const { constructor: UnfinishedSubtests } = unfinishedSubtests
    test.unfinishedSubtests = new UnfinishedSubtests()
  }
  test.startTime = null
  test.abortController = new AbortController()
  test.signal = test.abortController.signal

  // Newer versions reuse the test context, and its assertions keep counting towards the plan of the first attempt.
  if (typeof test.getCtx === 'function') {
    const TestContext = test.getCtx().constructor
    const context = new TestContext(test)
    test.getCtx = () => context
  }
}

/**
 * Ends an attempt the way Node.js would, without telling the parent of the test. This cancels the subtests that are
 * still running and fails the test if any subtest failed. The reports of the subtests have to be on hold, because
 * printing them uses private fields that the copies do not have.
 *
 * @param {NodeTest} test
 * @param {(this: NodeTest) => void} postRun
 */
function settleAttempt (test, postRun) {
  const { parent, reporter, outerSignal } = test
  // Inheriting keeps whatever else Node.js reads from them working, and it only writes to the copies.
  const parentCopy = Object.create(parent, {
    activeSubtests: { value: 0, writable: true },
    outputSubtestCount: { value: 0, writable: true },
    addReadySubtest: { value: noop },
    processPendingSubtests: { value: noop },
    processReadySubtestRange: { value: noop },
  })
  // Node.js walks up the ancestors until it finds the one that is its own root.
  if (parent.root === parent) Object.defineProperty(parentCopy, 'root', { value: parentCopy })
  test.parent = parentCopy
  test.reporter = Object.create(reporter, { complete: { value: noop } })
  // Keep listening for cancellations, because the test may run again.
  test.outerSignal = undefined
  try {
    postRun.call(test)
  } finally {
    test.parent = parent
    test.reporter = reporter
    test.outerSignal = outerSignal
  }
}

/**
 * Keeps Node.js from printing the subtests of an attempt that might be discarded.
 *
 * @param {NodeTest} test
 */
function holdSubtestReports (test) {
  test.isClearToSend = () => false
}

/**
 * @param {NodeTest} test
 */
function releaseSubtestReports (test) {
  delete test.isClearToSend
}

/**
 * Finishes a subtest without telling the reporters that it completed. Node.js does that even while the reports of the
 * subtests are on hold.
 *
 * @param {NodeTest} test
 * @param {() => void} postRun
 * @returns {() => void} Tells the reporters, with the result that the test has by then.
 */
function holdCompletion (test, postRun) {
  const { reporter } = test
  /** @type {unknown[]|undefined} */
  let completion
  test.reporter = Object.create(reporter, {
    complete: { value: (...args) => { completion = args } },
  })
  try {
    postRun()
  } finally {
    test.reporter = reporter
  }
  return () => {
    if (!completion) return
    const [nesting, loc, testNumber, name,,, ...rest] = completion
    const { details, directive } = test.getReportDetails()
    details.passed = test.passed
    reporter.complete(nesting, loc, testNumber, name, details, directive, ...rest)
  }
}

/**
 * Finishes the root test without ending its reporter. Node.js finishes once the reporters do, even when it is forced to
 * exit, so this gives what has to be sent the time to do it.
 *
 * @param {NodeTest} root
 * @param {() => void} postRun
 * @returns {(() => void)|undefined} Ends the reporter. Missing when Node.js did not try to.
 */
function holdReporterEnd (root, postRun) {
  const { reporter } = root
  const { end } = reporter
  let hasEnded = false

  reporter.end = () => { hasEnded = true }
  try {
    postRun()
  } finally {
    delete reporter.end
  }
  if (hasEnded) return () => end.call(reporter)
}

/**
 * When it is forced to exit, Node.js does it as soon as the reporters have written their files, without emitting
 * `beforeExit`. This gives something that needs those files the time to finish. It does not affect the application when
 * it exits by itself.
 *
 * @param {NodeTest} root
 * @param {() => Promise<void>} finish
 */
function delayForcedExit (root, finish) {
  if (!root.config?.forceExit) return

  const { exit } = process
  /**
   * @param {...(number|string|undefined)} args
   */
  function delayedExit (...args) {
    if (process.exit === delayedExit) process.exit = exit
    let isForcedExit = false
    try {
      isForcedExit = Boolean(getCallSites(delayedExit)[0]?.getFileName()?.startsWith(TEST_RUNNER_PREFIX))
    } catch {
      // The application can make the properties of `Error` that this needs read-only.
    }
    if (!isForcedExit) return exit.apply(process, args)
    finish().finally(() => exit.apply(process, args))
  }
  process.exit = /** @type {typeof process.exit} */ (delayedExit)
}

/**
 * Makes Node.js report the failure of a test, and of the subtests that caused it, without failing the run. Returns
 * whether there is a protected failure in it, which still fails the run.
 *
 * @param {NodeTest} test
 * @param {(test: NodeTest) => boolean} [isProtected] Whether the failure of a test has to fail the run anyway.
 */
function suppressFailure (test, isProtected) {
  if (test.passed) return false
  if (isProtected?.(test)) return !test.isTodo

  let hasProtectedFailure = false
  for (const subtest of test.subtests) {
    if (suppressFailure(subtest, isProtected)) hasProtectedFailure = true
  }
  if (!hasProtectedFailure) test.isTodo = true
  return hasProtectedFailure
}

/**
 * Whether a test failed because of something that `suppressFailure` does not suppress.
 *
 * @param {NodeTest} test
 * @param {(test: NodeTest) => boolean} isProtected Whether the failure of a test has to fail the run anyway.
 */
function hasProtectedFailure (test, isProtected) {
  if (test.passed) return false
  if (isProtected(test)) return !test.isTodo
  return test.subtests.some(subtest => hasProtectedFailure(subtest, isProtected))
}

/**
 * Whether a `before` hook outside of any suite failed. Node.js fails the tests instead of the hook.
 *
 * @param {NodeTest} test
 */
function hasFailedRootSetup ({ parent, root }) {
  return parent === root && /** @type {NodeTest[]} */ (root.hooks.before ?? []).some(hook => hook.error)
}

/**
 * Whether a suite failed because of its hooks, its declaration or its timeout, rather than because of its tests.
 *
 * @param {NodeTest} test
 */
function hasOwnFailure (test) {
  if (!test.error || test.passed || test.isTodo || test.skipped) return false
  const { failureType } = test.error
  // The parent says why it was cancelled, unless it is the root test.
  if (failureType === 'cancelledByParent') return test.parent === test.root
  return failureType !== 'subtestsFailed'
}

/**
 * Returns the hooks outside of any suite whose failures are not in any test. Node.js does not run the `postRun` of
 * `Test` for them.
 *
 * @param {NodeTest} root
 */
function getFailedRootHooks (root) {
  // The reporter is on hold by now, so an error here would hang the process of the user.
  const { before, after } = root.hooks ?? {}
  // The first test that runs fails if there is one.
  const hooks = root.subtests?.every(isFilteredTest) ? [before, after] : [after]
  return /** @type {NodeTest[]} */ (hooks.flat()).filter(hook => hook?.error)
}

/**
 * Whether Node.js runs the files again when they change. This is no longer the case once the user stops it.
 *
 * @param {NodeTest} root
 */
function isWatching (root) {
  return Boolean(root.harness?.watching)
}

/**
 * Whether the root test finished without running any test, because there are no files or no tests, or because a filter
 * excludes all of them.
 *
 * @param {NodeTest} root
 */
function hasNoTests (root) {
  return !isWatching(root) && Boolean(root.subtests?.every(isFilteredTest))
}

/**
 * Whether there are no tests, but there are hooks that ran anyway.
 *
 * @param {NodeTest} root
 */
function hasOnlyRunHooks (root) {
  const { before, after } = root.hooks ?? {}
  const hooks = /** @type {NodeTest[]} */ ([before, after].flat())
  return root.subtests?.length === 0 && hooks.some(hook => typeof hook?.startTime === 'bigint')
}

/**
 * Replaces a function that Node.js calls. Node.js checks the number of parameters to detect callbacks.
 *
 * @template {Function} T
 * @param {T} original
 * @param {(this: unknown, ...args: unknown[]) => unknown} replacement
 * @returns {T}
 */
function replaceFunction (original, replacement) {
  Object.defineProperties(replacement, {
    length: { value: original.length, configurable: true },
    name: { value: original.name, configurable: true },
  })
  return /** @type {T} */ (/** @type {unknown} */ (replacement))
}

module.exports = {
  dateNow,
  delayForcedExit,
  getFailedRootHooks,
  getSkipReason,
  getSnapshotName,
  getSnapshotNumber,
  getTestError,
  getTestName,
  getTestStatus,
  hasFailedRootSetup,
  hasNoTests,
  hasOnlyRunHooks,
  hasOverlappingNamesake,
  hasOwnFailure,
  hasProtectedFailure,
  hasUsedSnapshots,
  holdCompletion,
  holdReporterEnd,
  holdSubtestReports,
  isFileTest,
  isFilteredTest,
  isHook,
  isSuite,
  isSupportedPrototype,
  isSupportedTest,
  isWatching,
  noop,
  realSetImmediate,
  releaseSubtestReports,
  replaceFunction,
  resetTest,
  restoreSnapshots,
  settleAttempt,
  suppressFailure,
  takeInitialSnapshot,
}
