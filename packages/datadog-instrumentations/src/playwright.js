'use strict'

// Capture real timers at module load time, before any test can install fake timers.
const realSetTimeout = setTimeout
const realClearTimeout = clearTimeout

const { performance } = require('node:perf_hooks')

const { getTestAnnotations } = require('../../dd-trace/src/ci-visibility/test-annotations')
const satisfies = require('../../../vendor/dist/semifies')

const shimmer = require('../../datadog-shimmer')
const {
  EMPTY_EFD_RETRY_POLICY,
  getEfdRetryCountForDuration,
  hasEfdRetries,
  shouldSkipEfdRetry,
} = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const { getDynamicAtrRetryCount } = require('../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const {
  parseAnnotations,
  getTestSuitePath,
  PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE,
  getIsFaultyEarlyFlakeDetection,
  DYNAMIC_NAME_RE,
  recordTestManagementExecution,
  recordAttemptToFixExecution,
  logAttemptToFixTestExecution,
  logTestOptimizationSummary,
  getTestOptimizationRequestResults,
} = require('../../dd-trace/src/plugins/util/test')
const log = require('../../dd-trace/src/log')
const {
  getValueFromEnvSources,
} = require('../../dd-trace/src/config/helper')
const {
  RUM_TEST_EXECUTION_ID_COOKIE_NAME: RUM_COOKIE_NAME,
} = require('../../dd-trace/src/ci-visibility/rum')
const { DD_MAJOR } = require('../../../version')
const { getChannelPromise } = require('./helpers/channel')
const { addHook, channel, tracingChannel } = require('./helpers/instrument')

const testStartCh = channel('ci:playwright:test:start')
const testFinishCh = channel('ci:playwright:test:finish')
const testSkipCh = channel('ci:playwright:test:skip')

const testSessionStartCh = channel('ci:playwright:session:start')
const testSessionConfigurationCh = channel('ci:playwright:session:configuration')
const testSessionFinishCh = channel('ci:playwright:session:finish')
const reporterErrorCh = channel('ci:playwright:reporter:error')
const reporterRunSummaryCh = channel('ci:playwright:reporter:run-summary')
const reporterSuiteHookErrorCh = channel('ci:playwright:reporter:suite-hook-error')
const reporterTestEndCh = channel('ci:playwright:reporter:test-end')

const libraryConfigurationCh = channel('ci:playwright:library-configuration')
const knownTestsCh = channel('ci:playwright:known-tests')
const testManagementTestsCh = channel('ci:playwright:test-management-tests')
const modifiedFilesCh = channel('ci:playwright:modified-files')
const isModifiedCh = channel('ci:playwright:test:is-modified')

const testSuiteStartCh = channel('ci:playwright:test-suite:start')
const testSuiteFinishCh = channel('ci:playwright:test-suite:finish')

const workerReportCh = channel('ci:playwright:worker:report')
const logSubmissionFlushCh = channel('ci:log-submission:flush')
const workerReportTelemetryCh = channel('ci:playwright:worker-report:telemetry')
const testPageGotoCh = channel('ci:playwright:test:page-goto')

const dispatcherRunCh = tracingChannel('orchestrion:playwright:Dispatcher_run')
const dispatcherCreateWorkerCh = tracingChannel('orchestrion:playwright:Dispatcher_createWorker')
const filterForShardCh = tracingChannel('orchestrion:playwright:filterForShard')
const processHostStartRunnerCh = tracingChannel('orchestrion:playwright:ProcessHost_startRunner')
const createRootSuiteCh = tracingChannel('orchestrion:playwright:createRootSuite')
const lastRunTestIdCh = tracingChannel('orchestrion:playwright:lastRunTestId')
const artifactsRecorderScreenshotPathCh =
  tracingChannel('orchestrion:playwright:ArtifactsRecorder_createScreenshotAttachmentPath')
const snapshotRecorderScreenshotPathCh = tracingChannel('orchestrion:playwright:SnapshotRecorder_createAttachmentPath')
const saveAutomaticVideoCh = tracingChannel('orchestrion:playwright:saveAutomaticVideo')
const pageGotoCh = tracingChannel('orchestrion:playwright-core:Page_goto')
const fullProjectInternalCh = tracingChannel('orchestrion:playwright:FullProjectInternal')

const testToCtx = new WeakMap()
const originalTestIdsByRetry = new WeakMap()
const testSuiteToCtx = new Map()
const testSuiteToTestStatuses = new Map()
const testSuiteToErrors = new Map()
const testsToTestStatuses = new Map()
const activeRumPages = new Set()

const RUM_FLUSH_WAIT_TIME = getValueFromEnvSources('DD_CIVISIBILITY_RUM_FLUSH_WAIT_MILLIS')
const isPlaywrightWorker = getValueFromEnvSources('DD_PLAYWRIGHT_WORKER') === '1'
const DD_PROPERTIES_TIMEOUT = 5000
const isFailureScreenshotUploadEnabled =
  getValueFromEnvSources('DD_TEST_FAILURE_SCREENSHOTS_ENABLED') === true
const isFailureVideoUploadEnabled =
  getValueFromEnvSources('DD_TEST_FAILURE_VIDEOS_ENABLED') === true
const shouldEnableFailureScreenshots = getValueFromEnvSources('DD_TEST_FAILURE_SCREENSHOTS_ENABLED', true) === true
const shouldEnableFailureVideos = getValueFromEnvSources('DD_TEST_FAILURE_VIDEOS_ENABLED', true) === true

let applyRepeatEachIndex = null
let reporterError
let hasReporterError = false

let startedSuites = []

// Browser-side callbacks live in a coverage-excluded file so coverage counters can't reach chromium.
const { detectRum, stopRumSession } = require('./rum-browser-scripts')

const STATUS_TO_TEST_STATUS = {
  passed: 'pass',
  failed: 'fail',
  timedOut: 'fail',
  skipped: 'skip',
}

let remainingTestsByFile = {}
let isKnownTestsEnabled = false
let isEarlyFlakeDetectionEnabled = false
let earlyFlakeDetectionRetryPolicy = EMPTY_EFD_RETRY_POLICY
let isEarlyFlakeDetectionFaulty = false
let earlyFlakeDetectionFaultyThreshold = 0
let isFlakyTestRetriesEnabled = false
let flakyTestRetriesCount = 0
let isDynamicAtrEnabled = false
let dynamicAtrBuckets
let knownTests = {}
let isTestManagementTestsEnabled = false
let testManagementAttemptToFixRetries = 0
let testManagementTests = {}
let impactRepositoryRoot
let playwrightRunSummary
let recordedTestOptimizationExecutions = new Set()
let testsReportedInGenerateSummary = new Set()
let reportedTestExecutions = new WeakMap()
let managedTestExecutionRetry = new WeakMap()
let serialGroupRetryInfoBySuite = new WeakMap()
let hasTestsAssignedToShard = false
let hasTestsBeforeSharding = false
const newTestsWithDynamicNames = new Set()
const attemptToFixExecutions = new Map()
const loggedAttemptToFixTests = new Set()
const efdManagedTestKeys = new Set()
const efdRetryCountByTestKey = new Map()
const efdRetryCountRequestsByTestKey = new Map()
const pendingSerialEfdKeys = new Map()
const efdRetryTestsById = new Map()
const efdScheduledOriginalTestKeys = new Set()
const efdStartedOriginalTestKeys = new Set()
const efdSlowAbortedTests = new Set()
const atfAbortedTestKeys = new Set()
const atfCompletedTestIds = new Set()
const atfPredecessorByTestId = new Map()
const atfWaitersByPredecessorId = new Map()
const atfWaitersByTestKey = new Map()
const nonRetriableFailedTestIds = new Set()
const dynamicAtrRetryCountByTestKey = new Map()
const automaticRetryProjects = new Set()
const ddPropertiesByTestId = new Map()
const ddPropertiesRequestsByTestId = new Map()
const disabledTestIds = new Set()
let activeDispatcher
let rootDir = ''
let sessionProjects = []

const MINIMUM_SUPPORTED_VERSION_RANGE_EFD = '>=1.38.0' // TODO: remove this once we drop support for v5
const MINIMUM_FAILURE_VIDEO_UPLOAD_VERSION_RANGE = '>=1.38.0'
const EFD_RETRY_COUNT_REQUEST = 'ddEfdRetryCountRequest'
const EFD_RETRY_COUNT_RESPONSE = 'ddEfdRetryCountResponse'
const DD_PROPERTIES_REQUEST = 'ddPropertiesRequest'
const DD_PROPERTIES_RESPONSE = 'ddProperties'
const kDdPlaywrightDisabledTestIds = Symbol('ddPlaywrightDisabledTestIds')
const kDdPlaywrightReporterConfigured = Symbol('ddPlaywrightReporterConfigured')
const kDdPlaywrightWorkerHostInstrumented = Symbol('ddPlaywrightWorkerHostInstrumented')
const kDdPlaywrightWorkerInstrumented = Symbol('ddPlaywrightWorkerInstrumented')
const instrumentedPlaywrightReporters = new WeakSet()
const workerFailureMedia = new WeakMap()
const PLAYWRIGHT_FAILURE_SCREENSHOT_PATH_RE = /(?:^|[\\/])test-failed-\d+\.png$/
const PLAYWRIGHT_FAILURE_VIDEO_PATH_RE = /(?:^|[\\/])video(?:-\d+)?\.webm$/
const automaticFailureScreenshotPaths = new Set()
const automaticFailureVideoPaths = new Set()

/**
 * Returns whether Playwright's internal screenshot recorder created an attachment.
 *
 * @param {object} attachment - Playwright attachment payload
 */
function isAutomaticFailureScreenshotAttachment (attachment) {
  return typeof attachment?.path === 'string' && automaticFailureScreenshotPaths.delete(attachment.path)
}

/**
 * Returns whether Playwright's internal video recorder created an attachment.
 *
 * @param {object} attachment - Playwright attachment payload
 */
function isAutomaticFailureVideoAttachment (attachment) {
  return typeof attachment?.path === 'string' && automaticFailureVideoPaths.delete(attachment.path)
}

function isValidKnownTests (receivedKnownTests) {
  return !!receivedKnownTests?.playwright
}

function getTestFullyQualifiedName (test) {
  const fullname = getTestFullname(test)
  return `${test._requireFile} ${fullname}`
}

/**
 * @param {object} test
 * @returns {string|undefined}
 */
function getTestProjectKey (test) {
  const { _projectIndex, _projectId } = test
  if (_projectIndex !== undefined) {
    return `index:${_projectIndex}`
  }
  if (_projectId !== undefined) {
    return `id:${_projectId}`
  }

  const projectSuite = getSuiteType(test, 'project')
  const projectName = projectSuite?._fullProject?.project?.name ||
    projectSuite?._fullProject?.name ||
    projectSuite?.title
  if (projectName) {
    return `name:${projectName}`
  }
}

/**
 * @param {object} test
 * @returns {number|undefined}
 */
function getTestEfdRepeatEachIndex (test) {
  if (Object.hasOwn(test, '_ddEfdOriginalRepeatEachIndex')) {
    return test._ddEfdOriginalRepeatEachIndex
  }
  return test.repeatEachIndex
}

/**
 * @param {object} test
 * @returns {string|undefined}
 */
function getTestRepeatEachKey (test) {
  const repeatEachIndex = getTestEfdRepeatEachIndex(test)
  if (repeatEachIndex !== undefined) {
    return `repeat:${repeatEachIndex}`
  }
}

/**
 * @param {object} test
 */
function getTestEfdKey (test) {
  const projectKey = getTestProjectKey(test)
  const repeatEachKey = getTestRepeatEachKey(test)
  const testFqn = getTestFullyQualifiedName(test)
  return [projectKey, repeatEachKey, testFqn].filter(Boolean).join(' ')
}

function markEfdManagedTest (test) {
  test._ddIsEfdManagedTest = true
  efdManagedTestKeys.add(getTestEfdKey(test))
}

function markEfdRetryTest (test, retryIndex, originalTest) {
  test._ddIsEfdRetry = true
  test._ddEfdRetryIndex = retryIndex
  if (originalTest) {
    test._ddEfdOriginalRepeatEachIndex = getTestEfdRepeatEachIndex(originalTest)
    if (originalTest._ddSerialEfdGroup) test._ddSerialEfdGroup = originalTest._ddSerialEfdGroup
  }
}

function registerEfdRetryTest (test) {
  if (!test._ddIsEfdRetry) {
    return
  }

  efdRetryTestsById.set(test.id, {
    retryIndex: test._ddEfdRetryIndex,
    testEfdKey: getTestEfdKey(test),
  })
}

function shouldRunEarlyFlakeDetection () {
  return isEarlyFlakeDetectionEnabled && hasEfdRetries(earlyFlakeDetectionRetryPolicy)
}

function isTestEfdManaged (test) {
  if (test._ddIsEfdManagedTest === false) return false
  return !test._ddIsAutomaticRetryExcluded && !getTestAnnotations(test.fn).noAutoRetry && (
    !!test._ddIsEfdManagedTest || (
      (test._ddIsNew || test._ddIsModified) &&
      !test._ddIsAttemptToFix &&
      shouldRunEarlyFlakeDetection()
    )
  )
}

function getFileSuiteRepeatEachIndex (fileSuite) {
  const test = fileSuite.allTests()[0]
  return test ? getTestEfdRepeatEachIndex(test) || 0 : 0
}

function getEfdRetryRepeatEachIndex (fileSuite, projectSuite, retryIndex, retryCount) {
  const nativeRepeatEach = projectSuite._fullProject?.project?.repeatEach || 1
  const originalRepeatEachIndex = getFileSuiteRepeatEachIndex(fileSuite)
  return nativeRepeatEach + (originalRepeatEachIndex * retryCount) + retryIndex - 1
}

function getEfdRetryCountForTest (test) {
  return efdRetryCountByTestKey.get(getTestEfdKey(test)) ??
    earlyFlakeDetectionRetryPolicy.schedulingRetryCount
}

/**
 * @param {string} testEfdKey
 * @param {number} retryCount
 */
function publishEfdRetryCount (testEfdKey, retryCount) {
  efdRetryCountByTestKey.set(testEfdKey, retryCount)

  const requests = efdRetryCountRequestsByTestKey.get(testEfdKey)
  if (requests) {
    efdRetryCountRequestsByTestKey.delete(testEfdKey)
    for (const resolveRequest of requests) {
      resolveRequest(retryCount)
    }
  }
}

/**
 * Each serial round must be runnable in full. Wait for the scheduled originals before
 * releasing any clone, then use the smallest budget so no member exceeds its limit.
 * @param {object} test
 * @param {number} duration
 */
function recordEfdDuration (test, duration) {
  const key = getTestEfdKey(test)
  const count = getEfdRetryCountForDuration(duration, earlyFlakeDetectionRetryPolicy)
  const group = test._ddSerialEfdGroup
  if (!group) {
    if (count === 0) efdSlowAbortedTests.add(key)
    publishEfdRetryCount(key, count)
    return
  }
  if (!group.pending.delete(key)) return
  if (count === 0) efdSlowAbortedTests.add(key)
  group.limit = Math.min(group.limit, count)
  if (group.pending.size === 0) {
    for (const member of group.keys) publishEfdRetryCount(member, group.limit)
  }
}

/**
 * A serial original may reach the exporter before or after its group finishes. Resolve
 * its finality from the shared budget, never from the arrival order of parallel clones.
 * @param {string} testId
 * @param {(isFinal: boolean) => void} finish
 */
function resolveSerialEfdFinality (testId, finish) {
  const key = pendingSerialEfdKeys.get(testId)
  if (!key) return
  pendingSerialEfdKeys.delete(testId)
  const count = efdRetryCountByTestKey.get(key)
  if (count !== undefined) return finish(count === 0)
  queueEfdRetryCountRequest(key, limit => finish(limit === 0))
}

function sendEfdRetryCountToWorker (workerProcess, testId, retryIndex, retryCount) {
  if (!workerProcess || workerProcess.connected === false) return
  try {
    workerProcess.send({
      type: EFD_RETRY_COUNT_RESPONSE,
      testId,
      isEfdRetry: retryIndex !== undefined,
      retryIndex,
      retryCount,
    })
  } catch {}
}

function sendEfdRetryCountToWorkerWhenAvailable (workerProcess, testId) {
  const efdRetryTest = efdRetryTestsById.get(testId)
  if (!efdRetryTest) {
    if (atfPredecessorByTestId.has(testId)) {
      sendAtfRetryDecisionToWorkerWhenAvailable(workerProcess, testId)
      return
    }
    sendEfdRetryCountToWorker(workerProcess, testId)
    return
  }

  const { retryIndex, testEfdKey } = efdRetryTest

  if (!testEfdKey || !efdManagedTestKeys.has(testEfdKey)) {
    sendEfdRetryCountToWorker(workerProcess, testId)
    return
  }

  const retryCount = efdRetryCountByTestKey.get(testEfdKey)
  if (retryCount !== undefined) {
    sendEfdRetryCountToWorker(workerProcess, testId, retryIndex, retryCount)
    return
  }

  if (!efdStartedOriginalTestKeys.has(testEfdKey) && !efdScheduledOriginalTestKeys.has(testEfdKey)) {
    sendEfdRetryCountToWorker(workerProcess, testId, retryIndex, 0)
    return
  }

  queueEfdRetryCountRequest(testEfdKey, retryCount => {
    sendEfdRetryCountToWorker(workerProcess, testId, retryIndex, retryCount)
  })
}

/**
 * @param {string} key
 * @param {(count: number) => void} onReady
 */
function queueEfdRetryCountRequest (key, onReady) {
  let requests = efdRetryCountRequestsByTestKey.get(key)
  if (!requests) {
    requests = []
    efdRetryCountRequestsByTestKey.set(key, requests)
  }
  requests.push(onReady)
}

function sendDdPropertiesToWorker (workerProcess, testId, properties) {
  workerProcess.send({
    type: DD_PROPERTIES_RESPONSE,
    testId,
    properties,
  })
}

function setDdPropertiesForTest (workerProcess, testId, properties) {
  ddPropertiesByTestId.set(testId, properties)

  const requests = ddPropertiesRequestsByTestId.get(testId)
  if (requests) {
    ddPropertiesRequestsByTestId.delete(testId)
    for (const resolveRequest of requests) {
      resolveRequest(properties)
    }
  }

  sendDdPropertiesToWorker(workerProcess, testId, properties)
}

function sendDdPropertiesToWorkerWhenAvailable (workerProcess, testId) {
  const properties = ddPropertiesByTestId.get(testId)
  if (properties) {
    sendDdPropertiesToWorker(workerProcess, testId, properties)
    return
  }

  if (!ddPropertiesRequestsByTestId.has(testId)) {
    ddPropertiesRequestsByTestId.set(testId, [])
  }
  ddPropertiesRequestsByTestId.get(testId).push((properties) => {
    sendDdPropertiesToWorker(workerProcess, testId, properties)
  })
}

/**
 * @param {object} test
 */
function shouldRequestEfdRetryCount (test) {
  // The main process remains the source of truth. repeatEachIndex is only used as
  // a cheap worker-side filter so first executions do not block on coordination.
  return test._ddIsEfdRetry || test._ddIsAttemptToFixRetry || test.repeatEachIndex > 0
}

function requestWorkerRetryMessage (requestPayload, responseType, testId, onResponse) {
  return new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      process.removeListener('message', messageHandler)
      process.removeListener('disconnect', finish)
      resolve()
    }
    const messageHandler = (message) => {
      if (!message || typeof message !== 'object') return
      if (message.type === responseType && message.testId === testId) {
        onResponse(message)
        finish()
      }
    }

    process.on('message', messageHandler)
    process.once('disconnect', finish)
    try {
      process.send(requestPayload)
    } catch {
      finish()
    }
  })
}

function waitForEfdRetryCount (test) {
  if (!process.send || process.connected === false || !shouldRequestEfdRetryCount(test)) {
    return Promise.resolve()
  }

  const testEfdKey = getTestEfdKey(test)
  return requestWorkerRetryMessage(
    { type: EFD_RETRY_COUNT_REQUEST, testId: test.id },
    EFD_RETRY_COUNT_RESPONSE,
    test.id,
    (message) => {
      if (message.isEfdRetry) {
        test._ddIsEfdRetry = true
        test._ddEfdRetryIndex = message.retryIndex
        test._ddEfdRetryCount = message.retryCount
        efdRetryCountByTestKey.set(testEfdKey, message.retryCount)
      }
      if (message.isAttemptToFixRetry) {
        test._ddIsAttemptToFixRetry = true
        if (message.shouldSkipAttemptToFixRetry) {
          test._ddShouldSkipAttemptToFixRetry = true
        }
      }
    }
  )
}

function shouldSkipEfdRetryTest (test) {
  if (!test._ddIsEfdRetry) {
    return false
  }
  const retryCount = test._ddEfdRetryCount ?? efdRetryCountByTestKey.get(getTestEfdKey(test))
  return shouldSkipEfdRetry(test._ddEfdRetryIndex, retryCount)
}

/** @param {object} test */
function shouldSkipAttemptToFixRetryTest (test) {
  return Boolean(test._ddIsAttemptToFixRetry && atfAbortedTestKeys.has(getTestEfdKey(test)))
}

function sendAtfRetryDecisionToWorker (workerProcess, testId, shouldSkip) {
  if (!workerProcess || workerProcess.connected === false) return
  try {
    workerProcess.send({
      type: EFD_RETRY_COUNT_RESPONSE,
      testId,
      isEfdRetry: false,
      isAttemptToFixRetry: true,
      shouldSkipAttemptToFixRetry: shouldSkip,
    })
  } catch {}
}

function sendAtfRetryDecisionToWorkerWhenAvailable (workerProcess, testId) {
  const entry = atfPredecessorByTestId.get(testId)
  if (!entry) {
    sendAtfRetryDecisionToWorker(workerProcess, testId, false)
    return
  }

  const { testAtfKey, predecessorTestId } = entry
  if (atfAbortedTestKeys.has(testAtfKey)) {
    sendAtfRetryDecisionToWorker(workerProcess, testId, true)
    return
  }
  if (atfCompletedTestIds.has(predecessorTestId)) {
    sendAtfRetryDecisionToWorker(workerProcess, testId, false)
    return
  }

  let resolved = false
  const resolveDecision = (shouldSkip) => {
    if (resolved) return
    resolved = true
    sendAtfRetryDecisionToWorker(workerProcess, testId, shouldSkip)
  }

  let predecessorWaiters = atfWaitersByPredecessorId.get(predecessorTestId)
  if (!predecessorWaiters) {
    predecessorWaiters = []
    atfWaitersByPredecessorId.set(predecessorTestId, predecessorWaiters)
  }
  predecessorWaiters.push(resolveDecision)

  let keyWaiters = atfWaitersByTestKey.get(testAtfKey)
  if (!keyWaiters) {
    keyWaiters = []
    atfWaitersByTestKey.set(testAtfKey, keyWaiters)
  }
  keyWaiters.push(resolveDecision)
}

/**
 * Updates Attempt to Fix retry coordination after one execution completes.
 *
 * @param {object} test
 * @param {string} testStatus
 */
function markAttemptToFixExecutionFinished (test, testStatus) {
  const testAtfKey = getTestEfdKey(test)
  if (testStatus === 'fail') {
    atfAbortedTestKeys.add(testAtfKey)
    atfWaitersByPredecessorId.delete(test.id)
    const keyWaiters = atfWaitersByTestKey.get(testAtfKey)
    if (keyWaiters) {
      atfWaitersByTestKey.delete(testAtfKey)
      for (const resolveDecision of keyWaiters) {
        resolveDecision(true)
      }
    }
    return
  }

  if (atfAbortedTestKeys.has(testAtfKey)) {
    return
  }

  atfCompletedTestIds.add(test.id)
  const predecessorWaiters = atfWaitersByPredecessorId.get(test.id)
  if (predecessorWaiters) {
    atfWaitersByPredecessorId.delete(test.id)
    for (const resolveDecision of predecessorWaiters) {
      resolveDecision(false)
    }
  }
}

/**
 * Reports whether an enclosing serial suite will re-run `test` after synthesizing a skipped
 * result for it on the current retry attempt.
 *
 * @param {object} test
 * @param {object} result
 */
function willSerialSuiteRetryAfterSkippedTest (test, result) {
  if (
    activeDispatcher?._isStopped ||
    activeDispatcher?._failureTracker?.hasReachedMaxFailures?.() ||
    activeDispatcher?._testRun?.hasReachedMaxFailures?.()
  ) {
    return false
  }
  const outermostSerialSuite = getOutermostSerialSuite(test)
  if (!outermostSerialSuite || typeof outermostSerialSuite.allTests !== 'function') {
    return false
  }
  const retryIndex = result?.retry ?? Math.max(0, (test.results?.length ?? 1) - 1)
  const testResultCount = Math.max(test.results?.length ?? 0, retryIndex + 1)
  // Playwright <1.66 does not propagate a failing sibling's retries onto other tests in the
  // serial suite, so `test` is only requeued when its own retry limit allows another run.
  const syncsSerialRetries = Array.isArray(test._retries)
  if (!syncsSerialRetries && testResultCount >= (test.retries ?? 0) + 1) {
    return false
  }
  for (const sibling of outermostSerialSuite.allTests()) {
    if (sibling === test) break
    const siblingResult = sibling.results?.[retryIndex]
    if (!siblingResult || siblingResult.status === 'skipped' || siblingResult.status === sibling.expectedStatus) {
      continue
    }
    if (siblingResult.status === 'interrupted' || nonRetriableFailedTestIds.has(sibling.id)) {
      return false
    }
    const siblingRetries = getEffectiveTestRetries(
      sibling, siblingResult.status, sibling.expectedStatus, siblingResult.errors
    )
    if (
      testWillRetry(sibling, siblingResult.status, sibling.expectedStatus, siblingResult.errors) &&
      (!syncsSerialRetries || testResultCount < siblingRetries + 1)
    ) {
      return true
    }
  }
  return false
}

/** @param {object} test */
function getExclusionTags (test) {
  const { mustFail, noAutoRetry } = getTestAnnotations(test.fn)
  const properties = test._ddAssignedProperties
  const tags = {}
  if (mustFail) tags['test.test_management.prevent_failure_suppression'] = 'true'
  if (noAutoRetry) tags['test.test_management.no_auto_retry'] = 'true'
  if (properties?.attempt_to_fix) tags['test.test_management.is_attempt_to_fix'] = 'true'
  if (properties?.disabled) tags['test.test_management.is_test_disabled'] = 'true'
  if (properties?.quarantined) tags['test.test_management.is_quarantined'] = 'true'
  return tags
}

function getTestProperties (test) {
  const testName = getTestFullname(test)
  const testSuite = getTestSuitePath(test._requireFile, rootDir)

  const { attempt_to_fix: attemptToFix, disabled, quarantined } =
    testManagementTests?.playwright?.suites?.[testSuite]?.tests?.[testName]?.properties || {}
  const { mustFail, noAutoRetry } = getTestAnnotations(test.fn)
  return {
    attemptToFix: attemptToFix && !noAutoRetry && !test._ddIsAutomaticRetryExcluded,
    disabled: disabled && !mustFail,
    quarantined: quarantined && !mustFail,
  }
}

function isNewTest (test) {
  if (!isValidKnownTests(knownTests)) {
    return false
  }
  const testSuite = getTestSuitePath(test._requireFile, rootDir)
  const testsForSuite = knownTests.playwright[testSuite] || []

  return !testsForSuite.includes(getTestFullname(test))
}

function getSuiteType (test, type) {
  let suite = test.parent
  while (suite && suite._type !== type) {
    suite = suite.parent
  }
  return suite
}

function isSuiteEntry (entry) {
  return entry.constructor.name === 'Suite' || entry.constructor.name === '_Suite'
}

// Copy of Suite#_deepClone but with a function to filter tests
function deepCloneSuite (suite, filterTest, tags = [], configureCopiedTest) {
  const copy = suite._clone()
  for (const entry of suite._entries) {
    if (isSuiteEntry(entry)) {
      copy._addSuite(deepCloneSuite(entry, filterTest, tags, configureCopiedTest))
    } else {
      if (filterTest(entry)) {
        const copiedTest = entry._clone()
        copiedTest._ddAssignedProperties = entry._ddAssignedProperties
        originalTestIdsByRetry.set(copiedTest, originalTestIdsByRetry.get(entry) ?? entry.id)
        if (configureCopiedTest) {
          configureCopiedTest(copiedTest, entry)
        }
        for (const tag of tags) {
          const resolvedTag = typeof tag === 'function' ? tag(entry) : tag

          if (resolvedTag) {
            copiedTest[resolvedTag] = true
          }
        }
        copy._addTest(copiedTest)
      }
    }
  }
  return copy
}

function getTestsBySuiteFromTestGroups (testGroups) {
  return testGroups.reduce((acc, { requireFile, tests }) => {
    if (acc[requireFile]) {
      acc[requireFile].push(...tests)
    } else {
      // Copy the tests, otherwise we modify the original tests
      acc[requireFile] = [...tests]
    }
    return acc
  }, {})
}

function getTestsBySuiteFromTestsById (testsById) {
  const testsByTestSuite = {}
  for (const { test } of testsById.values()) {
    const { _requireFile } = test
    if (test._type === 'beforeAll' || test._type === 'afterAll') {
      continue
    }
    if (testsByTestSuite[_requireFile]) {
      testsByTestSuite[_requireFile].push(test)
    } else {
      testsByTestSuite[_requireFile] = [test]
    }
  }
  return testsByTestSuite
}

function getPlaywrightConfig (playwrightRunner) {
  if (!playwrightRunner) return {}

  try {
    return playwrightRunner._configLoader.fullConfig()
  } catch {
    try {
      return playwrightRunner._loader.fullConfig()
    } catch {
      return playwrightRunner._config || {}
    }
  }
}

function getRootDir (playwrightRunner, configArg) {
  const config = configArg?.config || getPlaywrightConfig(playwrightRunner)
  if (config.rootDir) {
    return config.rootDir
  }
  if (playwrightRunner._configDir) {
    return playwrightRunner._configDir
  }
  if (playwrightRunner._config) {
    return playwrightRunner._config.config?.rootDir || process.cwd()
  }
  return process.cwd()
}

function getProjectEntriesFromRunner (runner, configArg) {
  const config = configArg?.projects ? configArg : getPlaywrightConfig(runner)
  return config.projects?.map((entry) => ({
    internal: entry.project ? entry : undefined,
    project: entry.project || entry,
  }))
}

/**
 * Updates a test's retry limit, keeping Playwright 1.66+'s `_retries` entries in sync.
 *
 * @param {object} test
 * @param {number} retries
 */
function setTestRetries (test, retries) {
  test.retries = retries
  if (Array.isArray(test._retries)) {
    test._retries = [{ count: retries }]
  }
  const outermostSerialSuite = getOutermostSerialSuite(test)
  const cached = outermostSerialSuite && serialGroupRetryInfoBySuite.get(outermostSerialSuite)
  if (cached?.pendingDynamicKeys?.has(getTestEfdKey(test)) && retries > cached.maxRetries) {
    cached.maxRetries = retries
  }
}

/**
 * Returns whether at least one Playwright project captures automatic screenshots for failed tests.
 *
 * @param {Array<object>} projects - Playwright projects with resolved use options
 */
function isFailureScreenshotCaptureEnabled (projects) {
  for (const project of projects) {
    const screenshot = project.use?.screenshot
    const mode = typeof screenshot === 'object' && screenshot !== null ? screenshot.mode : screenshot
    if (mode === 'on' || mode === 'only-on-failure' || mode === 'on-first-failure') {
      return true
    }
  }
  return false
}

/**
 * Returns whether at least one Playwright project records videos that can be retained for failures.
 *
 * @param {Array<object>} projects - Playwright projects with resolved use options
 */
function isFailureVideoCaptureEnabled (projects) {
  for (const project of projects) {
    const video = project.use?.video
    const mode = typeof video === 'object' && video !== null ? video.mode : video
    if (mode === 'on' || mode === 'retain-on-failure') return true
  }
  return false
}

function getProjectsFromDispatcher (dispatcher) {
  const bundledConfig = dispatcher._testRun?.config?.config?.projects
  if (bundledConfig) {
    return bundledConfig
  }
  const newConfig = dispatcher._config?.config?.projects
  if (newConfig) {
    return newConfig
  }
  // old
  return dispatcher._loader?.fullConfig()?.projects
}

/**
 * Resolves the configured project by Playwright's unique ID or legacy index.
 * @param {object[]} projects
 * @param {object} test
 */
function getTestProject (projects, test) {
  if (!projects || !test) {
    return null
  }
  const { _projectIndex, _projectId: testProjectId } = test

  if (_projectIndex !== undefined) {
    return projects[_projectIndex]
  }

  return projects.find(({ __projectId, _id, name }) => {
    if (__projectId !== undefined) {
      return __projectId === testProjectId
    }
    if (_id !== undefined) {
      return _id === testProjectId
    }
    return name === testProjectId
  })
}

function getBrowserNameFromProjects (projects, test) {
  const project = getTestProject(projects, test)
  return project && project.name
}

function formatTestHookError (error, hookType, isTimeout) {
  let hookError = error
  if (error) {
    hookError.message = `Error in ${hookType} hook: ${error.message}`
  }
  if (!hookError && isTimeout) {
    hookError = new Error(`${hookType} hook timed out`)
  }
  return hookError
}

function addErrorToTestSuite (testSuiteAbsolutePath, error) {
  if (testSuiteToErrors.has(testSuiteAbsolutePath)) {
    testSuiteToErrors.get(testSuiteAbsolutePath).push(error)
  } else {
    testSuiteToErrors.set(testSuiteAbsolutePath, [error])
  }
}

function getTestSuiteError (testSuiteAbsolutePath) {
  const errors = testSuiteToErrors.get(testSuiteAbsolutePath)
  if (!errors) {
    return null
  }
  if (errors.length === 1) {
    return errors[0]
  }
  let errorMessages = ''
  let isFirstError = true
  for (const error of errors) {
    if (!isFirstError) errorMessages += '\n------\n'
    errorMessages += error.message || error.value || ''
    isFirstError = false
  }

  return new Error(`${errors.length} errors in this test suite:\n${errorMessages}`)
}

function getTestByTestId (dispatcher, testId) {
  if (dispatcher._testById) {
    return dispatcher._testById.get(testId)?.test
  }
  const allTests = dispatcher._allTests || dispatcher._ddAllTests
  if (allTests) {
    return allTests.find(({ id }) => id === testId)
  }
}

/**
 * Mirrors Playwright 1.66+'s `computeRetries` over `test._retries` without mutating
 * stateful RegExp instances before Playwright evaluates them.
 *
 * @param {Array<{ count: number, condition?: RegExp }>} entries
 * @param {Array<{ message?: string }>} [errors]
 */
function computePlaywrightRetries (entries, errors) {
  let max = 0
  let retryConditions
  for (const entry of entries) {
    if (!entry.condition) {
      if (entry.count > max) max = entry.count
      continue
    }
    if (errors) {
      const { condition } = entry
      let retryCondition = condition
      if (condition.global || condition.sticky) {
        retryConditions ??= new Map()
        retryCondition = retryConditions.get(condition)
        if (!retryCondition) {
          retryCondition = new RegExp(condition)
          retryCondition.lastIndex = condition.lastIndex
          retryConditions.set(condition, retryCondition)
        }
      }
      for (const error of errors) {
        if (retryCondition.global) retryCondition.lastIndex = 0
        if (retryCondition.test(error?.message ?? '')) {
          if (entry.count > max) max = entry.count
          break
        }
      }
    }
  }
  return max
}

/**
 * Returns the retry limit Playwright will enforce for a test result before
 * `JobDispatcher._reportTestEnd` updates `test.retries` from `test._retries`.
 *
 * @param {object} test
 * @param {string} status
 * @param {string} [expectedStatus]
 * @param {Array<{ message?: string }>} [errors]
 */
function getEffectiveTestRetries (test, status, expectedStatus, errors) {
  const resolvedExpectedStatus = expectedStatus ?? test.expectedStatus
  if (status !== resolvedExpectedStatus && Array.isArray(test._retries)) {
    return computePlaywrightRetries(test._retries, errors)
  }
  return test.retries
}

// Inspired by https://github.com/microsoft/playwright/blob/2b77ed4d7aafa85a600caa0b0d101b72c8437eeb/packages/playwright/src/reporters/base.ts#L293
// We can't use test.outcome() directly because it's set on follow up handlers:
// our `testEndHandler` is called before the outcome is set.
function testWillRetry (test, status, expectedStatus, errors) {
  const resolvedExpectedStatus = expectedStatus ?? test.expectedStatus
  return status !== 'skipped' &&
    status !== resolvedExpectedStatus &&
    test.results.length <= getEffectiveTestRetries(test, status, resolvedExpectedStatus, errors)
}

function getFinalStatus ({
  isFinalExecution,
  isDisabled,
  isQuarantined,
  isAtrRetry,
  isEfdManagedTest,
  isAttemptToFix,
  hasFailedAttemptToFixRetries,
  hasPassedAnyEfdAttempt,
  testStatus,
}) {
  if (!isFinalExecution) {
    return
  }
  if (isDisabled || isQuarantined || testStatus === 'skip') {
    return 'skip'
  }
  if (isAtrRetry) {
    return testStatus
  }
  if (isEfdManagedTest) {
    return hasPassedAnyEfdAttempt ? 'pass' : 'fail'
  }
  if (isAttemptToFix) {
    return hasFailedAttemptToFixRetries ? 'fail' : 'pass'
  }
  return testStatus
}

/**
 * Returns the outermost serial suite containing `test`, matching Playwright's
 * serial retry scope in `JobDispatcher._onDone`.
 *
 * @param {object} test
 */
function getOutermostSerialSuite (test) {
  let outermostSerialSuite
  for (let suite = test.parent; suite; suite = suite.parent) {
    if (suite._parallelMode === 'serial') outermostSerialSuite = suite
  }
  return outermostSerialSuite
}

/**
 * Reports whether another test in the serial group can trigger this test to run again.
 * @param {object} test
 */
function isSerialTest (test) {
  return getOutermostSerialSuite(test) !== undefined
}

/**
 * Reports whether a suite has an `afterAll` hook.
 *
 * @param {object} suite
 */
function hasAfterAllHook (suite) {
  if (!Array.isArray(suite?._hooks)) return false
  for (const hook of suite._hooks) {
    if (hook?.type === 'afterAll') return true
  }
  return false
}

/**
 * Reports whether a statically skipped test can own suite `afterAll` teardown
 * for an enclosing suite activated by an earlier runnable test.
 *
 * @param {object} test
 * @param {object} [nextTest]
 * @param {Set<object>} activeSuites
 */
function canSkippedTestOwnAfterAll (test, nextTest, activeSuites) {
  for (let suite = test.parent; suite; suite = suite.parent) {
    if (!activeSuites.has(suite) || !hasAfterAllHook(suite)) continue
    let nextSharesSuite = false
    for (let nextSuite = nextTest?.parent; nextSuite; nextSuite = nextSuite.parent) {
      if (nextSuite === suite) {
        nextSharesSuite = true
        break
      }
    }
    if (!nextSharesSuite) return true
  }
  return false
}

/**
 * Returns the maximum static retry limit and whether any test in the outermost
 * serial suite can dynamically extend retries via ATR on Playwright 1.66+.
 *
 * @param {object} test
 * @param {object[]} projects
 */
function getSerialGroupRetryInfo (test, projects) {
  const outermostSerialSuite = getOutermostSerialSuite(test)
  if (!outermostSerialSuite || !Array.isArray(test._retries) || typeof outermostSerialSuite.allTests !== 'function') {
    return { canExtendDynamically: false, maxRetries: test.retries }
  }
  let cached = serialGroupRetryInfoBySuite.get(outermostSerialSuite)
  if (!cached) {
    const scheduledTests = []
    for (const sibling of outermostSerialSuite.allTests()) {
      if (sibling._ddIsDisabled && !sibling._ddIsAttemptToFix) continue
      scheduledTests.push(sibling)
    }
    const activeSuites = new Set()
    let pendingDynamicKeys
    let maxRetries = 0
    for (let index = 0; index < scheduledTests.length; index++) {
      const sibling = scheduledTests[index]
      const isStaticallySkipped = (sibling._ddInitialExpectedStatus ?? sibling.expectedStatus) === 'skipped'
      if (!isStaticallySkipped) {
        for (let suite = sibling.parent; suite; suite = suite.parent) {
          activeSuites.add(suite)
        }
      } else if (!canSkippedTestOwnAfterAll(sibling, scheduledTests[index + 1], activeSuites)) {
        continue
      }
      if (sibling._ddIsAttemptToFix || isTestEfdManaged(sibling)) {
        continue
      }
      const isPendingDynamicAtr = isDynamicAtrEnabled && isFlakyTestRetriesEnabled &&
        !getTestAnnotations(sibling.fn).noAutoRetry &&
        hasAutomaticRetries(sibling, projects) &&
        !dynamicAtrRetryCountByTestKey.has(getTestEfdKey(sibling))
      if (isPendingDynamicAtr) {
        pendingDynamicKeys ??= new Set()
        pendingDynamicKeys.add(getTestEfdKey(sibling))
        // Do not include the un-narrowed project retry placeholder in maxRetries while pending;
        // setTestRetries updates maxRetries once this test receives its actual dynamic budget.
        continue
      }
      if (sibling.retries > maxRetries) {
        maxRetries = sibling.retries
      }
      if (Array.isArray(sibling._retries)) {
        for (const entry of sibling._retries) {
          if (entry.count > maxRetries) maxRetries = entry.count
        }
      }
    }
    cached = { maxRetries, pendingDynamicKeys }
    serialGroupRetryInfoBySuite.set(outermostSerialSuite, cached)
  }
  return {
    canExtendDynamically: (cached.pendingDynamicKeys?.size ?? 0) > 0,
    maxRetries: cached.maxRetries,
  }
}

/**
 * Reports whether an Attempt to Fix or EFD-managed test is being re-executed as a
 * serial-suite prerequisite after another execution of the same test already entered
 * managed attempt accounting.
 *
 * @param {object} test
 */
function isManagedSerialPrerequisiteRerun (test) {
  if (!isSerialTest(test)) return false
  if (!getTestProperties(test).attemptToFix && !isTestEfdManaged(test)) return false
  const countedAttemptIndex = managedTestExecutionRetry.get(test)
  return countedAttemptIndex !== undefined && countedAttemptIndex !== test.results.length - 1
}

function getTestFullname (test) {
  let parent = test.parent
  const names = [test.title]
  while (parent?._type === 'describe' || parent?._isDescribe) {
    if (parent.title) {
      names.unshift(parent.title)
    }
    parent = parent.parent
  }
  return names.join(' ')
}

function shouldFinishTestSuite (testSuiteAbsolutePath) {
  const remainingTests = remainingTestsByFile[testSuiteAbsolutePath]
  return !remainingTests.length || remainingTests.every(test =>
    test.expectedStatus === 'skipped' && !reportedTestExecutions.has(test)
  )
}

function testBeginHandler (test, browserName, shouldCreateTestSpan) {
  const { _requireFile: testSuiteAbsolutePath, location, _type } = test

  if (_type === 'beforeAll' || _type === 'afterAll') {
    return
  }
  if (shouldSkipEfdRetryTest(test)) {
    test._ddShouldSkipEfdRetry = true
    return
  }
  if (shouldSkipAttemptToFixRetryTest(test)) {
    test._ddShouldSkipAttemptToFixRetry = true
    return
  }
  test._ddStartTime = performance.now()
  if (isTestEfdManaged(test) && !test._ddIsEfdRetry) {
    efdStartedOriginalTestKeys.add(getTestEfdKey(test))
  }
  // this means that a skipped test is being handled
  if (!remainingTestsByFile[testSuiteAbsolutePath].length) {
    return
  }

  const isNewTestSuite = !startedSuites.includes(testSuiteAbsolutePath)

  if (isNewTestSuite) {
    startedSuites.push(testSuiteAbsolutePath)
    const testSuiteCtx = { testSuiteAbsolutePath, testSourceFileAbsolutePath: location?.file }
    testSuiteToCtx.set(testSuiteAbsolutePath, testSuiteCtx)
    testSuiteStartCh.runStores(testSuiteCtx, () => {})
  }

  // We disable retries by default if attemptToFix is true
  if (getTestProperties(test).attemptToFix) {
    setTestRetries(test, 0)
    logAttemptToFixTestExecution(
      getTestSuitePath(testSuiteAbsolutePath, rootDir),
      getTestFullname(test),
      loggedAttemptToFixTests
    )
  }

  // this handles tests that do not go through the worker process (because they're skipped)
  if (shouldCreateTestSpan) {
    const testName = getTestFullname(test)
    const testCtx = {
      extraTags: getExclusionTags(test),
      testName,
      testSuiteAbsolutePath,
      testSourceFileAbsolutePath: location?.file,
      testSourceLine: location?.line,
      testSourceColumn: location?.column,
      testTitle: test.title,
      browserName,
      isDisabled: test._ddIsDisabled,
    }
    testToCtx.set(test, testCtx)

    testStartCh.runStores(testCtx, () => {})
  }
}

/**
 * Records a skipped managed test for the end-of-session report.
 *
 * @param {object} test
 * @param {string} testSuiteAbsolutePath
 */
function recordSkippedTestOptimizationExecution (test, testSuiteAbsolutePath) {
  if (recordedTestOptimizationExecutions.has(test) ||
    !test._ddIsAttemptToFix && !test._ddIsDisabled) return

  const execution = {
    testSuite: getTestSuitePath(testSuiteAbsolutePath, rootDir),
    testName: getTestFullname(test),
    status: 'skip',
    isDisabled: test._ddIsDisabled,
    isQuarantined: test._ddIsQuarantined,
  }

  if (test._ddIsAttemptToFix) {
    recordAttemptToFixExecution(attemptToFixExecutions, execution)
  } else {
    recordTestManagementExecution(execution)
  }
  recordedTestOptimizationExecutions.add(test)
}

function finishTestSuiteIfDone (testSuiteAbsolutePath, projects) {
  if (!shouldFinishTestSuite(testSuiteAbsolutePath)) {
    return
  }

  const skippedTests = remainingTestsByFile[testSuiteAbsolutePath]
    .filter(test => test.expectedStatus === 'skipped' && !reportedTestExecutions.has(test) &&
      !shouldSkipEfdRetryTest(test))

  for (const test of skippedTests) {
    const browserName = getBrowserNameFromProjects(projects, test)
    recordSkippedTestOptimizationExecution(test, testSuiteAbsolutePath)
    testSkipCh.publish({
      extraTags: getExclusionTags(test),
      finalStatus: getSkippedFinalStatus(test),
      isEfdRetry: test._ddIsEfdRetry,
      testName: getTestFullname(test),
      testSuiteAbsolutePath,
      testSourceFileAbsolutePath: test.location?.file,
      testSourceLine: test.location?.line,
      testSourceColumn: test.location?.column,
      testTitle: test.title,
      browserName,
      isNew: test._ddIsNew,
      isAttemptToFix: test._ddIsAttemptToFix,
      isDisabled: test._ddIsDisabled,
      isModified: test._ddIsModified,
      isQuarantined: test._ddIsQuarantined,
    })
  }
  remainingTestsByFile[testSuiteAbsolutePath] = []

  const testStatuses = testSuiteToTestStatuses.get(testSuiteAbsolutePath)
  let testSuiteStatus = 'pass'
  if (testStatuses?.includes('fail')) {
    testSuiteStatus = 'fail'
  } else if (testStatuses?.every(status => status === 'skip')) {
    testSuiteStatus = 'skip'
  }

  const suiteError = getTestSuiteError(testSuiteAbsolutePath)
  const testSuiteCtx = testSuiteToCtx.get(testSuiteAbsolutePath)
  if (testSuiteCtx) {
    testSuiteFinishCh.publish({ status: testSuiteStatus, error: suiteError, ...testSuiteCtx.currentStore })
  }
}

/**
 * Checks whether a test inherits the retry limit assigned by Test Optimization.
 * @param {object} test
 * @param {object[]} projects
 */
function hasAutomaticRetries (test, projects) {
  if (test._ddIsAutomaticRetryExcluded || !automaticRetryProjects.has(getTestProject(projects, test))) return false
  for (let suite = test.parent; suite; suite = suite.parent) {
    if (suite._retries !== undefined) return false
  }
  return true
}

/**
 * Records a completed test in its suite and removes it from pending executions.
 * @param {object} test
 * @param {string} testStatus
 * @param {object} [error]
 */
function recordFinalTestStatus (test, testStatus, error) {
  const testSuiteAbsolutePath = test._requireFile
  if (testSuiteToTestStatuses.has(testSuiteAbsolutePath)) {
    testSuiteToTestStatuses.get(testSuiteAbsolutePath).push(testStatus)
  } else {
    testSuiteToTestStatuses.set(testSuiteAbsolutePath, [testStatus])
  }
  if (error) addErrorToTestSuite(testSuiteAbsolutePath, error)
  remainingTestsByFile[testSuiteAbsolutePath] = remainingTestsByFile[testSuiteAbsolutePath]
    .filter(currentTest => currentTest !== test)
}

function testEndHandler ({
  test,
  annotations,
  testStatus,
  error,
  errors,
  isTimeout,
  shouldCreateTestSpan,
  projects,
  testDuration,
  testResultStatus,
  expectedStatus = test.expectedStatus,
  hasNonRetriableError,
}) {
  const {
    _requireFile: testSuiteAbsolutePath,
    results,
    _type,
  } = test

  let annotationTags
  if (annotations.length) {
    annotationTags = parseAnnotations(annotations)
  }

  if (_type === 'beforeAll' || _type === 'afterAll') {
    const hookError = formatTestHookError(error, _type, isTimeout)

    if (hookError) {
      addErrorToTestSuite(testSuiteAbsolutePath, hookError)
      reporterSuiteHookErrorCh.publish(testSuiteAbsolutePath)
    }
    return
  }

  if (
    test._ddShouldSkipEfdRetry ||
    shouldSkipEfdRetryTest(test) ||
    test._ddShouldSkipAttemptToFixRetry ||
    shouldSkipAttemptToFixRetryTest(test)
  ) {
    if (shouldSkipEfdRetryTest(test)) test._ddShouldSkipEfdRetry = true
    if (shouldSkipAttemptToFixRetryTest(test)) test._ddShouldSkipAttemptToFixRetry = true
    remainingTestsByFile[testSuiteAbsolutePath] = remainingTestsByFile[testSuiteAbsolutePath]
      .filter(currentTest => currentTest !== test)
    finishTestSuiteIfDone(testSuiteAbsolutePath, projects)
    return
  }

  const isEfdManagedTest = isTestEfdManaged(test)
  const testProperties = getTestProperties(test)
  const isSerialPrerequisiteRerun = isManagedSerialPrerequisiteRerun(test)
  const testFqn = getTestFullyQualifiedName(test)
  // Dynamic ATR budgets and retry status must be isolated per Playwright project.
  const testStatusKey = (isEfdManagedTest || isDynamicAtrEnabled || testProperties.attemptToFix)
    ? getTestEfdKey(test)
    : testFqn
  const testStatuses = testsToTestStatuses.get(testStatusKey) || []

  if (!isSerialPrerequisiteRerun && !test._ddSerialSkipAttempt) {
    if (testStatuses.length === 0) {
      testsToTestStatuses.set(testStatusKey, testStatuses)
      if (test._ddIsNew && DYNAMIC_NAME_RE.test(getTestFullname(test))) {
        newTestsWithDynamicNames.add(`${getTestSuitePath(test._requireFile, rootDir)} › ${getTestFullname(test)}`)
      }
    }
    testStatuses.push(testStatus)
    if (testProperties.attemptToFix || isEfdManagedTest) {
      managedTestExecutionRetry.set(test, results.length - 1)
    }
    if (testStatus === 'pass' || testStatus === 'fail') {
      reportedTestExecutions.set(test, { status: testStatus, error })
    }
  }

  const testEfdKey = getTestEfdKey(test)
  const dynamicAtrTestKey = testEfdKey
  if (isEfdManagedTest && !test._ddIsEfdRetry && !efdRetryCountByTestKey.has(testEfdKey)) {
    const testResult = results.at(-1)
    const duration = testResult?.duration > 0 ? testResult.duration : performance.now() - test._ddStartTime
    recordEfdDuration(test, duration)
  }

  if (
    isDynamicAtrEnabled &&
    isFlakyTestRetriesEnabled && !getTestAnnotations(test.fn).noAutoRetry &&
    !testProperties.attemptToFix &&
    !test._ddIsEfdRetry &&
    !isEfdManagedTest &&
    hasAutomaticRetries(test, projects) &&
    !dynamicAtrRetryCountByTestKey.has(dynamicAtrTestKey)
  ) {
    const testResult = results.at(-1)
    const duration = testDuration ??
      (testResult?.duration > 0 ? testResult.duration : performance.now() - test._ddStartTime)
    const retryCount = getDynamicAtrRetryCount(duration, earlyFlakeDetectionRetryPolicy, dynamicAtrBuckets)
    dynamicAtrRetryCountByTestKey.set(dynamicAtrTestKey, retryCount)
    // Serial groups may skip this test before its first actual execution.
    setTestRetries(test, (testResult?.retry ?? 0) + retryCount)
    const outermostSerialSuite = getOutermostSerialSuite(test)
    const cachedSerialInfo = outermostSerialSuite && serialGroupRetryInfoBySuite.get(outermostSerialSuite)
    cachedSerialInfo?.pendingDynamicKeys?.delete(dynamicAtrTestKey)
  }
  const hasRecordedTestOptimizationExecution = recordedTestOptimizationExecutions.has(test)

  if (!hasRecordedTestOptimizationExecution) {
    recordTestManagementExecution({
      testSuite: getTestSuitePath(test._requireFile, rootDir),
      testName: getTestFullname(test),
      status: testStatus,
      isAttemptToFix: testProperties.attemptToFix,
      isDisabled: testProperties.disabled,
      isQuarantined: testProperties.quarantined,
    })
  }

  if (testProperties.attemptToFix) {
    test._ddHasFailedAttemptToFixRetries = false
    test._ddHasFailedAllRetries = false
    test._ddHasPassedAttemptToFixRetries = false

    if (!hasRecordedTestOptimizationExecution) {
      recordAttemptToFixExecution(attemptToFixExecutions, {
        testSuite: getTestSuitePath(test._requireFile, rootDir),
        testName: getTestFullname(test),
        status: testStatus,
        isDisabled: testProperties.disabled,
        isQuarantined: testProperties.quarantined,
      })
    }
  }

  if (!hasRecordedTestOptimizationExecution &&
    (testProperties.attemptToFix || testProperties.disabled || testProperties.quarantined)) {
    recordedTestOptimizationExecutions.add(test)
  }

  if (!isSerialPrerequisiteRerun && (test._ddIsAttemptToFix || testProperties.attemptToFix)) {
    markAttemptToFixExecutionFinished(test, testStatus)
  }

  const isLastAttemptToFix = testStatus === 'fail' ||
    testStatuses.length === testManagementAttemptToFixRetries + 1 ||
    (test._ddIsAttemptToFixRetry === true && test._ddAtfRetryIndex === testManagementAttemptToFixRetries)
  if (!isSerialPrerequisiteRerun && isLastAttemptToFix && testProperties.attemptToFix) {
    if (testStatuses.includes('fail')) {
      test._ddHasFailedAttemptToFixRetries = true
    }
    if (testStatuses.every(status => status === 'fail')) {
      test._ddHasFailedAllRetries = true
    } else if (testStatuses.every(status => status === 'pass')) {
      test._ddHasPassedAttemptToFixRetries = true
    }
  }

  // Check if all EFD retries failed
  const efdRetryCount = getEfdRetryCountForTest(test)
  if (!isSerialPrerequisiteRerun && isEfdManagedTest && efdRetryCount > 0 &&
    testStatuses.length === efdRetryCount + 1 &&
    testStatuses.every(status => status === 'fail')) {
    test._ddHasFailedAllRetries = true
  }

  const willRetry = testWillRetry(test, testResultStatus, expectedStatus, errors)

  // ATR: use the effective native limit for tests with explicit Playwright retries.
  const atrRetryCount = isDynamicAtrEnabled
    ? dynamicAtrRetryCountByTestKey.get(dynamicAtrTestKey) ?? test.retries
    : flakyTestRetriesCount
  if (!test._ddIsAutomaticRetryExcluded && !getTestAnnotations(test.fn).noAutoRetry &&
    isFlakyTestRetriesEnabled &&
    !testProperties.attemptToFix && !test._ddIsEfdRetry &&
    !(test._ddIsNew || test._ddIsModified) &&
    atrRetryCount != null && atrRetryCount > 0 &&
    // Serial suites can add skipped results before a test's first execution.
    results.some((result, index) => index < results.length - 1 && result.status !== 'skipped') &&
    !willRetry && testResultStatus !== expectedStatus &&
    testStatuses.every(status => status === 'fail')) {
    test._ddHasFailedAllRetries = true
  }

  // Legacy Playwright also creates executed test spans in the main process.
  if (shouldCreateTestSpan) {
    const testResult = results.at(-1)
    const testCtx = testToCtx.get(test)
    const isSerial = isSerialTest(test)
    const {
      canExtendDynamically: deferSerialDynamicAtr,
      maxRetries: serialMaxRetries,
    } = isSerial
      ? getSerialGroupRetryInfo(test, projects)
      : { canExtendDynamically: false, maxRetries: test.retries }
    const canSerialSkipRerun = isSerial && !test._ddIsDisabled && (deferSerialDynamicAtr || serialMaxRetries > 0)
    const retryTestId = (testStatus !== 'skip' || canSerialSkipRerun) && !isEfdManagedTest &&
      !test._ddIsAttemptToFix && (deferSerialDynamicAtr || serialMaxRetries > 0)
      ? test.id ?? test._id
      : undefined
    const deferFinalStatus = retryTestId !== undefined &&
      (willRetry || (isSerial && testResultStatus === expectedStatus &&
        (deferSerialDynamicAtr || test.results.length <= serialMaxRetries)))
    const isAtrRetry = testResult?.retry > 0 &&
      isFlakyTestRetriesEnabled && !test._ddIsAutomaticRetryExcluded &&
      !getTestAnnotations(test.fn).noAutoRetry && hasAutomaticRetries(test, projects) &&
      !test._ddIsAttemptToFix &&
      !test._ddIsEfdRetry &&
      !isEfdManagedTest

    const finalStatus = test._ddSerialSkipAttempt
      ? getSkippedFinalStatus(test)
      : getFinalStatus({
        isFinalExecution: !isSerialPrerequisiteRerun && (retryTestId !== undefined || !willRetry),
        isDisabled: test._ddIsDisabled,
        isQuarantined: test._ddIsQuarantined,
        isAtrRetry,
        isEfdManagedTest,
        isAttemptToFix: test._ddIsAttemptToFix,
        hasFailedAttemptToFixRetries: test._ddHasFailedAttemptToFixRetries,
        hasPassedAnyEfdAttempt: testStatuses.includes('pass'),
        testStatus,
      })

    // if there is no testCtx, the skipped test will be created later
    if (testCtx) {
      testFinishCh.publish({
        testStatus,
        isExpectedFailure: testResultStatus === 'failed' && expectedStatus === 'failed',
        hasNonRetriableError,
        steps: testResult?.steps || [],
        isRetry: testResult?.retry > 0,
        error,
        extraTags: { ...annotationTags, ...getExclusionTags(test) },
        isNew: test._ddIsNew,
        hasDynamicName: test._ddIsNew && DYNAMIC_NAME_RE.test(getTestFullname(test)),
        isAttemptToFix: test._ddIsAttemptToFix,
        isAttemptToFixRetry: test._ddIsAttemptToFixRetry,
        isQuarantined: test._ddIsQuarantined,
        isEfdRetry: test._ddIsEfdRetry,
        hasFailedAllRetries: test._ddHasFailedAllRetries,
        hasPassedAttemptToFixRetries: test._ddHasPassedAttemptToFixRetries,
        hasFailedAttemptToFixRetries: test._ddHasFailedAttemptToFixRetries,
        isAtrRetry,
        isModified: test._ddIsModified,
        finalStatus,
        retryTestId,
        deferFinalStatus,
        earlyFlakeAbortReason: efdSlowAbortedTests.has(testEfdKey) ? 'slow' : undefined,
        ...testCtx.currentStore,
      })
    }
  }

  if (!willRetry && !isSerialPrerequisiteRerun) recordFinalTestStatus(test, testStatus, error)

  finishTestSuiteIfDone(testSuiteAbsolutePath, projects)
}

function dispatcherRunWrapper (run) {
  return function (...args) {
    remainingTestsByFile = getTestsBySuiteFromTestsById(this._testById)
    for (const tests of Object.values(remainingTestsByFile)) {
      if (tests.length > 0) {
        hasTestsAssignedToShard = true
        break
      }
    }
    return run.apply(this, args)
  }
}

function recordTestsBeforeSharding (testGroups) {
  hasTestsBeforeSharding = testGroups.some(group => group.tests.length > 0)
}

function testGroupsHook (testGroupsPackage) {
  const filterForShard = testGroupsPackage.filterForShard
  const wrappedFilterForShard = function (...args) {
    recordTestsBeforeSharding(args.at(-1))
    return filterForShard.apply(this, args)
  }

  return new Proxy(testGroupsPackage, {
    get (target, prop, receiver) {
      if (prop === 'filterForShard') return wrappedFilterForShard
      return Reflect.get(target, prop, receiver)
    },
  })
}

function deferEfdRetryGroups (testGroups) {
  const groupsWithOriginalTests = []
  const efdRetryOnlyGroups = []

  for (const group of testGroups) {
    const originalTests = []
    const efdRetryTests = []

    for (const test of group.tests) {
      if (test._ddIsEfdRetry) {
        efdRetryTests.push(test)
      } else {
        originalTests.push(test)
        if (isTestEfdManaged(test)) {
          const key = getTestEfdKey(test)
          efdScheduledOriginalTestKeys.add(key)
          if (test._ddSerialEfdGroup) {
            test._ddSerialEfdGroup.keys.push(key)
            test._ddSerialEfdGroup.pending.add(key)
          }
        }
      }
    }

    if (efdRetryTests.length && originalTests.length) {
      group.tests = [...originalTests, ...efdRetryTests]
    }

    if (originalTests.length) {
      groupsWithOriginalTests.push(group)
    } else {
      efdRetryOnlyGroups.push(group)
    }
  }

  return [...groupsWithOriginalTests, ...efdRetryOnlyGroups]
}

/** @param {object} test */
function getAtfRetryIndex (test) {
  return test._ddIsAttemptToFixRetry ? (test._ddAtfRetryIndex || 1) : 0
}

/** @param {{ tests: object[] }} group */
function getAtfGroupRetryIndex (group) {
  let minRetryIndex = Infinity
  for (const test of group.tests) {
    const retryIndex = getAtfRetryIndex(test)
    if (retryIndex < minRetryIndex) minRetryIndex = retryIndex
  }
  return minRetryIndex === Infinity ? 0 : minRetryIndex
}

/**
 * Orders Attempt to Fix test groups by attempt index and records each retry's predecessor
 * so retries execute sequentially and stop immediately on the first failure.
 *
 * @param {Array<{ tests: object[] }>} testGroups
 */
function prepareAttemptToFixGroups (testGroups) {
  for (const group of testGroups) {
    if (group.tests.some(test => test._ddIsAttemptToFixRetry)) {
      group.tests.sort((a, b) => getAtfRetryIndex(a) - getAtfRetryIndex(b))
    }
  }

  const orderedGroups = [...testGroups].sort((a, b) => getAtfGroupRetryIndex(a) - getAtfGroupRetryIndex(b))
  const lastScheduledByKey = new Map()
  for (const group of orderedGroups) {
    for (const test of group.tests) {
      if (!test._ddIsAttemptToFix) continue
      const testAtfKey = getTestEfdKey(test)
      const predecessorTestId = lastScheduledByKey.get(testAtfKey)
      if (predecessorTestId !== undefined) {
        atfPredecessorByTestId.set(test.id, { testAtfKey, predecessorTestId })
      }
      lastScheduledByKey.set(testAtfKey, test.id)
    }
  }

  return orderedGroups
}

function prepareDispatcherRun (dispatcher, args) {
  activeDispatcher = dispatcher
  let testGroups = args[0]

  for (const group of testGroups) {
    if (group.tests.length > 0) {
      hasTestsAssignedToShard = true
      break
    }
  }

  // Filter out disabled tests from testGroups before they get scheduled,
  // unless they have attemptToFix (in which case they should still run and be retried)
  if (isTestManagementTestsEnabled) {
    for (const group of testGroups) {
      group.tests = group.tests.filter(test => !test._ddIsDisabled || test._ddIsAttemptToFix)
    }
    // Remove empty groups
    testGroups = testGroups.filter(group => group.tests.length > 0)
    testGroups = prepareAttemptToFixGroups(testGroups)
  }

  if (shouldRunEarlyFlakeDetection()) {
    testGroups = deferEfdRetryGroups(testGroups)
  }

  if (!dispatcher._allTests) {
    // Removed in https://github.com/microsoft/playwright/commit/1e52c37b254a441cccf332520f60225a5acc14c7
    // Not available from >=1.44.0
    dispatcher._ddAllTests = testGroups.flatMap(g => g.tests)
  }
  remainingTestsByFile = getTestsBySuiteFromTestGroups(testGroups)
  args[0] = testGroups
}

function dispatcherRunWrapperNew (run) {
  return function () {
    prepareDispatcherRun(this, arguments)
    return run.apply(this, arguments)
  }
}

/**
 * @param {string} testId
 * @param {number} retry
 */
function getMediaAttemptId (testId, retry) {
  return `${testId}:${retry}`
}

function onDispatcherCreateWorker (dispatcher, worker) {
  if (!worker) {
    return worker
  }

  const projects = getProjectsFromDispatcher(dispatcher)
  sessionProjects = projects
  const automaticFailureScreenshotsByTestId = new Map()
  const failureVideosByTestId = new Map()
  let activeTestId

  if (disabledTestIds.size && !worker[kDdPlaywrightWorkerHostInstrumented] &&
      typeof worker.runTestGroup === 'function') {
    Object.defineProperty(worker, kDdPlaywrightWorkerHostInstrumented, { value: true })
    shimmer.wrap(worker, 'runTestGroup', runTestGroup => function (runPayload) {
      // Serial retries can restore disabled tests that were filtered from the initial dispatcher groups.
      let disabledIds
      for (const { testId } of runPayload.entries) {
        if (disabledTestIds.has(testId)) {
          disabledIds ??= []
          disabledIds.push(testId)
        }
      }
      if (disabledIds) {
        runPayload._ddDisabledTestIds = disabledIds
      }
      return runTestGroup.apply(this, arguments)
    })
  }

  worker.on('testBegin', ({ testId }) => {
    activeTestId = testId
    workerFailureMedia.delete(worker)
    const test = getTestByTestId(dispatcher, testId)
    if (!test) return

    automaticFailureScreenshotsByTestId.clear()
    failureVideosByTestId.clear()
    const browser = getBrowserNameFromProjects(projects, test)
    // Snapshot initial expectedStatus before JobDispatcher._onTestEnd can mutate it on a runtime test.skip().
    test._ddInitialExpectedStatus ??= test.expectedStatus
    const shouldCreateTestSpan = test._ddInitialExpectedStatus === 'skipped'
    testBeginHandler(test, browser, shouldCreateTestSpan)
  })
  worker.on('attach', (attachment) => {
    const { testId, _ddIsAutomaticFailureScreenshot, _ddIsAutomaticFailureVideo } = attachment
    if (_ddIsAutomaticFailureScreenshot) {
      let screenshots = automaticFailureScreenshotsByTestId.get(testId)
      if (!screenshots) {
        screenshots = []
        automaticFailureScreenshotsByTestId.set(testId, screenshots)
      }
      screenshots.push(attachment)
    } else if (isFailureVideoUploadEnabled && _ddIsAutomaticFailureVideo) {
      let videos = failureVideosByTestId.get(testId)
      if (!videos) {
        videos = []
        failureVideosByTestId.set(testId, videos)
      }
      videos.push(attachment)
    }
  })
  worker.on('testEnd', ({ testId, status, errors, annotations, duration, expectedStatus, hasNonRetriableError }) => {
    if (activeTestId === testId) {
      activeTestId = undefined
    }
    const test = getTestByTestId(dispatcher, testId)
    if (!test) return
    if (hasNonRetriableError) {
      nonRetriableFailedTestIds.add(test.id)
    }

    const isTimeout = status === 'timedOut'
    const testStatus = STATUS_TO_TEST_STATUS[status]
    test._ddInitialExpectedStatus ??= test.expectedStatus
    const shouldCreateTestSpan = test._ddInitialExpectedStatus === 'skipped'
    if (shouldCreateTestSpan && !testToCtx.has(test)) {
      testBeginHandler(test, getBrowserNameFromProjects(projects, test), true)
    }
    testEndHandler(
      {
        test,
        annotations,
        testStatus,
        error: errors && errors[0],
        errors,
        isTimeout,
        shouldCreateTestSpan,
        projects,
        testDuration: duration,
        testResultStatus: status,
        expectedStatus,
        hasNonRetriableError,
      }
    )
    const testResult = test.results.at(-1)
    if ((isFailureScreenshotUploadEnabled || isFailureVideoUploadEnabled) &&
        testStatus === 'fail' && testResult &&
        !shouldCreateTestSpan &&
        !test._ddShouldSkipEfdRetry &&
        !disabledTestIds.has(testId)) {
      let screenshots
      if (isFailureScreenshotUploadEnabled) {
        screenshots = automaticFailureScreenshotsByTestId.get(testId)
        if (!screenshots) {
          screenshots = []
          automaticFailureScreenshotsByTestId.set(testId, screenshots)
        }
      }
      workerFailureMedia.set(worker, {
        attemptId: getMediaAttemptId(testId, testResult.retry),
        screenshots,
        videos: isFailureVideoUploadEnabled ? failureVideosByTestId.get(testId) : undefined,
      })
    }
    const isEfdManagedTest = isTestEfdManaged(test)
    const isAtrRetry = testResult?.retry > 0 &&
      isFlakyTestRetriesEnabled && !test._ddIsAutomaticRetryExcluded &&
      !getTestAnnotations(test.fn).noAutoRetry && hasAutomaticRetries(test, projects) &&
      !test._ddIsAttemptToFix &&
      !test._ddIsEfdRetry &&
      !isEfdManagedTest

    // EFD retries (new or modified tests) are implemented as clones with retries=0,
    // so testWillRetry always returns false for them. Instead, we track how many
    // executions have been reported via testsToTestStatuses (updated by testEndHandler
    // above) and mark the execution final once the count reaches the expected total.
    // This mirrors how ATF finality is detected and centralizes the decision in the
    // main process, so workers only need to act on the _ddIsFinalExecution flag.
    const isSerialPrerequisiteRerun = isManagedSerialPrerequisiteRerun(test)
    let isFinalExecution
    if (isSerialPrerequisiteRerun) {
      isFinalExecution = false
    } else if (isEfdManagedTest) {
      const efdTestStatuses = testsToTestStatuses.get(getTestEfdKey(test)) || []
      isFinalExecution = efdTestStatuses.length === getEfdRetryCountForTest(test) + 1
    } else if (test._ddIsAttemptToFix) {
      isFinalExecution = !!(test._ddHasPassedAttemptToFixRetries || test._ddHasFailedAttemptToFixRetries)
    } else {
      isFinalExecution = !testWillRetry(test, status, expectedStatus, errors)
    }

    const isSerial = isSerialTest(test)
    // On Playwright 1.66+, a failing serial sibling propagates its retry limit across the whole
    // serial group and can add a dynamic ATR budget to its first actual retry index.
    const {
      canExtendDynamically: deferSerialDynamicAtr,
      maxRetries: serialMaxRetries,
    } = isSerial
      ? getSerialGroupRetryInfo(test, projects)
      : { canExtendDynamically: false, maxRetries: test.retries }
    // An original can finish before a slower serial sibling reduces their shared budget to zero.
    let retryTestId
    if (!test._ddIsEfdRetry && test._ddSerialEfdGroup?.pending.size) {
      retryTestId = test.id
      pendingSerialEfdKeys.set(test.id, getTestEfdKey(test))
    } else if (!isEfdManagedTest && !test._ddIsAttemptToFix && (deferSerialDynamicAtr || serialMaxRetries > 0)) {
      retryTestId = test.id
    }
    const resolvedExpectedStatus = expectedStatus ?? test.expectedStatus
    const deferFinalStatus = retryTestId !== undefined &&
      (!isFinalExecution || (isSerial && status === resolvedExpectedStatus &&
        (deferSerialDynamicAtr || test.results.length <= serialMaxRetries)))

    const ddProperties = {
      _ddAssignedProperties: test._ddAssignedProperties,
      _ddRetryTestId: retryTestId,
      _ddDeferFinalStatus: deferFinalStatus,
      _ddIsDisabled: test._ddIsDisabled,
      _ddIsQuarantined: test._ddIsQuarantined,
      _ddIsAttemptToFix: test._ddIsAttemptToFix,
      _ddIsAttemptToFixRetry: test._ddIsAttemptToFixRetry,
      _ddIsNew: test._ddIsNew,
      _ddIsEfdRetry: test._ddIsEfdRetry,
      _ddHasFailedAllRetries: test._ddHasFailedAllRetries,
      _ddHasPassedAttemptToFixRetries: test._ddHasPassedAttemptToFixRetries,
      _ddHasFailedAttemptToFixRetries: test._ddHasFailedAttemptToFixRetries,
      _ddIsAtrRetry: isAtrRetry,
      _ddIsModified: test._ddIsModified,
      _ddIsFinalExecution: isFinalExecution,
      _ddIsEfdManagedTest: isEfdManagedTest,
      _ddEarlyFlakeAbortReason: efdSlowAbortedTests.has(getTestEfdKey(test)) ? 'slow' : undefined,
      _ddHasPassedAnyEfdAttempt: (testsToTestStatuses.get(getTestEfdKey(test)) || []).includes('pass'),
    }

    setDdPropertiesForTest(worker.process, test.id, ddProperties)
  })
  worker.on('exit', () => {
    if (activeTestId === undefined) return
    const exitedTestId = activeTestId
    activeTestId = undefined
    const test = getTestByTestId(dispatcher, exitedTestId)
    if (!test || isManagedSerialPrerequisiteRerun(test)) return
    if (test._ddIsAttemptToFix || getTestProperties(test).attemptToFix) {
      markAttemptToFixExecutionFinished(test, 'fail')
    }
  })

  return worker
}

function dispatcherHook (dispatcherExport) {
  shimmer.wrap(dispatcherExport.Dispatcher.prototype, 'run', dispatcherRunWrapper)
  shimmer.wrap(dispatcherExport.Dispatcher.prototype, '_createWorker', createWorker => function (...args) {
    const dispatcher = this
    const worker = createWorker.apply(this, args)
    const projects = getProjectsFromDispatcher(dispatcher)
    sessionProjects = projects

    // for older versions of playwright, `shouldCreateTestSpan` should always be true,
    // since the `_runTest` function wrapper is not available for older versions
    worker.process.on('message', (message) => {
      if (!message || typeof message !== 'object') return
      const { method, params } = message
      if (method === 'testBegin' && params) {
        const { test } = dispatcher._testById.get(params.testId)
        const browser = getBrowserNameFromProjects(projects, test)
        testBeginHandler(test, browser, true)
      } else if (method === 'testEnd' && params) {
        const { test } = dispatcher._testById.get(params.testId)

        const { results } = test
        const testResult = results.at(-1)

        const isTimeout = testResult.status === 'timedOut'
        testEndHandler(
          {
            test,
            annotations: params.annotations,
            testStatus: STATUS_TO_TEST_STATUS[testResult.status],
            testResultStatus: testResult.status,
            expectedStatus: params.expectedStatus,
            hasNonRetriableError: params.hasNonRetriableError,
            error: testResult.error,
            isTimeout,
            shouldCreateTestSpan: true,
            projects,
          }
        )
      }
    })
    return worker
  })
  return dispatcherExport
}

function dispatcherHookNew (dispatcherExport, runWrapper) {
  shimmer.wrap(dispatcherExport.Dispatcher.prototype, 'run', runWrapper)
  shimmer.wrap(dispatcherExport.Dispatcher.prototype, '_createWorker', createWorker => function (...args) {
    const dispatcher = this
    const worker = createWorker.apply(this, args)
    return onDispatcherCreateWorker(dispatcher, worker)
  })
  return dispatcherExport
}

function runAllTestsWrapper (runAllTests, playwrightVersion) {
  // Config parameter is only available from >=1.55.0
  return async function (config, options) {
    // A later run must not inherit ATR settings when configuration fails or the plugin is disabled.
    isFlakyTestRetriesEnabled = false
    flakyTestRetriesCount = 0
    isDynamicAtrEnabled = false
    dynamicAtrBuckets = undefined
    impactRepositoryRoot = undefined
    if (!libraryConfigurationCh.hasSubscribers) {
      // Instrumentation hooks still run when the plugin is disabled between runs.
      isKnownTestsEnabled = false
      isEarlyFlakeDetectionEnabled = false
      isTestManagementTestsEnabled = false
      knownTests = {}
      testManagementTests = {}
      return runAllTests.apply(this, arguments)
    }

    testsToTestStatuses.clear()
    nonRetriableFailedTestIds.clear()
    reportedTestExecutions = new WeakMap()
    managedTestExecutionRetry = new WeakMap()
    serialGroupRetryInfoBySuite = new WeakMap()
    dynamicAtrRetryCountByTestKey.clear()
    automaticRetryProjects.clear()
    reporterError = undefined
    hasReporterError = false
    playwrightRunSummary = undefined
    hasTestsAssignedToShard = false
    hasTestsBeforeSharding = false
    let restoreReporterConsoleError
    if (satisfies(playwrightVersion, '>=1.60.0') && config?.config) {
      const DatadogPlaywrightReporter = require('./playwright-reporter')
      restoreReporterConsoleError = DatadogPlaywrightReporter.restoreConsoleError
      if (!config.config[kDdPlaywrightReporterConfigured]) {
        Object.defineProperty(config.config, kDdPlaywrightReporterConfigured, { value: true })
        config.config.reporter.unshift([require.resolve('./playwright-reporter')])
      }
    }
    const runnerConfig = getPlaywrightConfig(this)
    const playwrightConfig = config?.config || runnerConfig.config || runnerConfig
    rootDir = getRootDir(this, config)
    const projectEntries = getProjectEntriesFromRunner(this, config)
    const projects = projectEntries?.map(({ project }) => project)
    sessionProjects = projects
    const isFailureScreenshotEnabled = isFailureScreenshotCaptureEnabled(projects)
    const isFailureVideoEnabled = isFailureVideoCaptureEnabled(projects)
    const isFailureVideoUploadSupported = satisfies(playwrightVersion, MINIMUM_FAILURE_VIDEO_UPLOAD_VERSION_RANGE)
    const processArgv = process.argv.slice(2).join(' ')
    const command = `playwright ${processArgv}`
    testSessionStartCh.publish({
      command,
      frameworkVersion: playwrightVersion,
      rootDir,
      isFailureScreenshotEnabled,
      isFailureVideoEnabled,
      isFailureVideoUploadSupported,
    })

    const isTestOptimizationSupported = satisfies(playwrightVersion, MINIMUM_SUPPORTED_VERSION_RANGE_EFD)
    try {
      const { err, libraryConfig, repositoryRoot } = await getChannelPromise(
        libraryConfigurationCh,
        { frameworkVersion: playwrightVersion }
      )
      if (!err) {
        isKnownTestsEnabled = libraryConfig.isKnownTestsEnabled
        isEarlyFlakeDetectionEnabled = libraryConfig.isEarlyFlakeDetectionEnabled
        earlyFlakeDetectionRetryPolicy = libraryConfig.earlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY
        earlyFlakeDetectionFaultyThreshold = libraryConfig.earlyFlakeDetectionFaultyThreshold
        isFlakyTestRetriesEnabled = libraryConfig.isFlakyTestRetriesEnabled
        flakyTestRetriesCount = libraryConfig.flakyTestRetriesCount
        isDynamicAtrEnabled = libraryConfig.isDynamicAtrEnabled
        dynamicAtrBuckets = libraryConfig.dynamicAtrBuckets
        isTestManagementTestsEnabled = libraryConfig.isTestManagementEnabled
        testManagementAttemptToFixRetries = libraryConfig.testManagementAttemptToFixRetries
        if (isTestOptimizationSupported && libraryConfig.isImpactedTestsEnabled) {
          impactRepositoryRoot = repositoryRoot || process.cwd()
        }
      }
    } catch (e) {
      isEarlyFlakeDetectionEnabled = false
      isKnownTestsEnabled = false
      isTestManagementTestsEnabled = false
      log.error('Playwright session start error', e)
    }

    testSessionConfigurationCh.publish({
      isFailureScreenshotEnabled,
      isFailureVideoEnabled,
      isFailureVideoUploadSupported,
    })

    const shouldGetKnownTests = isKnownTestsEnabled && isTestOptimizationSupported
    const shouldGetTestManagementTests = isTestManagementTestsEnabled && isTestOptimizationSupported

    const {
      knownTestsResponse,
      testManagementTestsResponse,
    } = await getTestOptimizationRequestResults({
      isKnownTestsEnabled: shouldGetKnownTests,
      isTestManagementTestsEnabled: shouldGetTestManagementTests,
      getKnownTests: () => getChannelPromise(knownTestsCh),
      getTestManagementTests: () => getChannelPromise(testManagementTestsCh),
    })

    if (shouldGetKnownTests) {
      try {
        const { err, knownTests: receivedKnownTests } =
          knownTestsResponse || await getChannelPromise(knownTestsCh)
        if (err) {
          isEarlyFlakeDetectionEnabled = false
          isKnownTestsEnabled = false
        } else {
          knownTests = receivedKnownTests
          if (!isValidKnownTests(receivedKnownTests)) {
            isEarlyFlakeDetectionFaulty = true
            isEarlyFlakeDetectionEnabled = false
            isKnownTestsEnabled = false
          }
        }
      } catch (err) {
        isEarlyFlakeDetectionEnabled = false
        isKnownTestsEnabled = false
        log.error('Playwright known tests error', err)
      }
    }

    if (shouldGetTestManagementTests) {
      try {
        const { err, testManagementTests: receivedTestManagementTests } =
          testManagementTestsResponse || await getChannelPromise(testManagementTestsCh)
        if (err) {
          isTestManagementTestsEnabled = false
        } else {
          testManagementTests = receivedTestManagementTests
        }
      } catch (err) {
        isTestManagementTestsEnabled = false
        log.error('Playwright test management tests error', err)
      }
    }

    // ATR and `--retries` are now compatible with Test Management.
    // Test Management tests have their retries set to 0 at the test level,
    // preventing them from being retried by ATR or `--retries`.
    const shouldSetATRRetries = isFlakyTestRetriesEnabled &&
      (isDynamicAtrEnabled || flakyTestRetriesCount > 0)
    const projectsWithAutomaticRetries = []
    if (shouldSetATRRetries) {
      // Dynamic ATR starts at the maximum budget, then narrows each test after
      // its initial duration is known.
      const maximumDynamicAtrRetries = dynamicAtrBuckets
        ? Math.max(...dynamicAtrBuckets)
        : earlyFlakeDetectionRetryPolicy.schedulingRetryCount
      const atrRetries = isDynamicAtrEnabled
        ? Math.max(1, maximumDynamicAtrRetries)
        : flakyTestRetriesCount
      if (projectEntries) {
        for (const { internal, project } of projectEntries) {
          if (project.retries === 0) { // Only if it hasn't been set by the user
            const originalInternalRetries = Array.isArray(internal?.retries) ? internal.retries : undefined
            projectsWithAutomaticRetries.push({ internal, originalInternalRetries, project })
            automaticRetryProjects.add(project)
            project.retries = atrRetries
            if (originalInternalRetries !== undefined) {
              internal.retries = [{ count: atrRetries }]
            }
          }
        }
      }
    }

    let runAllTestsReturn
    try {
      runAllTestsReturn = await runAllTests.apply(this, arguments)
    } catch (error) {
      try {
        await getChannelPromise(testSessionFinishCh, {
          status: 'fail',
          error: hasReporterError ? reporterError : error,
          isEarlyFlakeDetectionEnabled,
          isEarlyFlakeDetectionFaulty,
          isTestManagementTestsEnabled,
        })
      } catch (finalizationError) {
        log.error('Playwright test session finalization error: %s', finalizationError)
      }
      reporterError = undefined
      hasReporterError = false
      throw error
    } finally {
      for (const { internal, originalInternalRetries, project } of projectsWithAutomaticRetries) {
        project.retries = 0
        if (originalInternalRetries !== undefined) {
          internal.retries = originalInternalRetries
        }
      }
      restoreReporterConsoleError?.()
      activeDispatcher = undefined
      impactRepositoryRoot = undefined
    }

    // Tests that have only skipped tests may reach this point
    // Skipped tests may or may not go through `testBegin` or `testEnd`
    // depending on the playwright configuration
    for (const tests of Object.values(remainingTestsByFile)) {
      // `tests` should normally be empty, but if it isn't,
      // there were tests that did not go through `testBegin` or `testEnd`,
      // because they were skipped
      for (const test of tests) {
        const lastExecution = reportedTestExecutions.get(test)
        if (lastExecution) {
          // Preserve a reported execution whose retry was canceled. Playwright can
          // also synthesize failed results after hook errors without emitting testEnd.
          recordFinalTestStatus(test, lastExecution.status, lastExecution.error)
          finishTestSuiteIfDone(test._requireFile, projects)
          continue
        }
        const alreadyReported = testsReportedInGenerateSummary.has(test)
        const browser = getBrowserNameFromProjects(projects, test)
        testBeginHandler(test, browser, !alreadyReported)
        testEndHandler({
          test,
          annotations: [],
          testStatus: 'skip',
          testResultStatus: 'skipped',
          error: null,
          isTimeout: false,
          shouldCreateTestSpan: !alreadyReported,
          projects,
        })
      }
    }

    let preventedToFail = false

    const sessionStatus = runAllTestsReturn.status || runAllTestsReturn

    if (isTestManagementTestsEnabled && sessionStatus === 'failed') {
      const { failureCount, quarantinedFailureCount, hasIncompleteTests } = playwrightRunSummary || {}
      if (!hasIncompleteTests && quarantinedFailureCount > 0 && quarantinedFailureCount === failureCount) {
        runAllTestsReturn = 'passed'
        preventedToFail = true
      }
    }

    logTestOptimizationSummary({ attemptToFixExecutions, newTestsWithDynamicNames })
    loggedAttemptToFixTests.clear()

    const finalizationError = reporterError
    const finalStatus = hasReporterError
      ? 'fail'
      : (preventedToFail ? 'pass' : STATUS_TO_TEST_STATUS[sessionStatus])
    const isTestDiscovery = finalStatus === 'pass' &&
      Boolean(
        config?.listOnly ||
        config?.cliListOnly ||
        runnerConfig.cliListOnly ||
        runnerConfig._internal?.listOnly ||
        options?.listMode
      )
    const isEmptyShard = Boolean(playwrightConfig.shard) &&
      hasTestsBeforeSharding &&
      !hasTestsAssignedToShard &&
      testsReportedInGenerateSummary.size === 0
    const hasExecutedTests = [...testsToTestStatuses.values()].some(statuses =>
      statuses.some(status => status !== 'skip')
    )
    const hasSkippedTests = testsToTestStatuses.size > 0 || testsReportedInGenerateSummary.size > 0
    const testSessionEmptyReason = finalStatus === 'pass' && !hasExecutedTests
      ? (isTestDiscovery
          ? 'test_discovery'
          : isEmptyShard ? 'zero_test_shard' : hasSkippedTests ? 'all_tests_skipped' : 'zero_tests')
      : undefined
    await getChannelPromise(testSessionFinishCh, {
      status: testSessionEmptyReason ? 'skip' : finalStatus,
      testSessionEmptyReason,
      error: finalizationError,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty,
      isTestManagementTestsEnabled,
    })
    if (hasReporterError) {
      if (typeof runAllTestsReturn === 'string') runAllTestsReturn = 'failed'
      else runAllTestsReturn.status = 'failed'
    }

    startedSuites = []
    remainingTestsByFile = {}
    playwrightRunSummary = undefined
    recordedTestOptimizationExecutions = new Set()
    testsReportedInGenerateSummary = new Set()
    hasTestsAssignedToShard = false
    hasTestsBeforeSharding = false
    efdManagedTestKeys.clear()
    efdRetryCountByTestKey.clear()
    efdRetryCountRequestsByTestKey.clear()
    pendingSerialEfdKeys.clear()
    efdRetryTestsById.clear()
    efdScheduledOriginalTestKeys.clear()
    efdStartedOriginalTestKeys.clear()
    efdSlowAbortedTests.clear()
    atfAbortedTestKeys.clear()
    atfCompletedTestIds.clear()
    atfPredecessorByTestId.clear()
    atfWaitersByPredecessorId.clear()
    atfWaitersByTestKey.clear()
    nonRetriableFailedTestIds.clear()
    ddPropertiesByTestId.clear()
    ddPropertiesRequestsByTestId.clear()
    disabledTestIds.clear()
    reporterError = undefined
    hasReporterError = false

    // TODO: we can trick playwright into thinking the session passed by returning
    // 'passed' here. We might be able to use this for both EFD and Test Management tests.
    return runAllTestsReturn
  }
}

/**
 * Records errors thrown or rejected by Playwright reporters before Playwright converts them into run status.
 *
 * @param {object} reportersPackage
 * @returns {object}
 */
function reportersHook (reportersPackage) {
  return shimmer.wrap(reportersPackage, 'createReporters', createReporters => async function () {
    const reporters = await createReporters.apply(this, arguments)
    const DatadogPlaywrightReporter = require('./playwright-reporter')
    reporters.unshift(new DatadogPlaywrightReporter({ captureReporterErrors: false }))
    for (const reporter of reporters) {
      if (instrumentedPlaywrightReporters.has(reporter)) continue

      const onEnd = reporter.onEnd
      const onExit = reporter.onExit
      try {
        if (typeof onEnd === 'function') {
          reporter.onEnd = async function () {
            try {
              return await onEnd.apply(this, arguments)
            } catch (error) {
              recordReporterError(error)
              throw error
            }
          }
        }
        if (typeof onExit === 'function') {
          reporter.onExit = async function () {
            try {
              return await onExit.apply(this, arguments)
            } catch (error) {
              recordReporterError(error)
              throw error
            }
          }
        }
      } catch {
        continue
      }
      if (reporter.onEnd !== onEnd || reporter.onExit !== onExit) instrumentedPlaywrightReporters.add(reporter)
    }
    return reporters
  }, { replaceGetter: true })
}

/**
 * Records errors from the reporter multiplexer used by Playwright before 1.38.
 *
 * @param {object} reportersPackage
 * @returns {object}
 */
function reporterMultiplexerHook (reportersPackage) {
  shimmer.wrap(reportersPackage.Multiplexer.prototype, 'onEnd', onEnd => async function () {
    try {
      return await onEnd.apply(this, arguments)
    } catch (error) {
      recordReporterError(error)
      throw error
    }
  })
  return reportersPackage
}

function runnerHook (runnerExport, playwrightVersion) {
  shimmer.wrap(
    runnerExport.Runner.prototype,
    'runAllTests',
    runAllTests => runAllTestsWrapper(runAllTests, playwrightVersion)
  )
}

function runnerHookNew (runnerExport, playwrightVersion) {
  runnerExport = shimmer.wrap(runnerExport, 'runAllTestsWithConfig', function (originalGetter) {
    const originalFunction = originalGetter.call(this)
    return function () {
      return runAllTestsWrapper(originalFunction, playwrightVersion)
    }
  })

  return runnerExport
}

function runnerIndexHook (runnerExport, playwrightVersion) {
  let wrappedTestRunner
  runnerExport = shimmer.wrap(runnerExport, 'testRunner', function (originalGetter) {
    return function () {
      if (!wrappedTestRunner) {
        wrappedTestRunner = runnerHookNew(originalGetter.call(this), playwrightVersion)
      }
      return wrappedTestRunner
    }
  })

  const baseReporter = runnerExport.base?.TerminalReporter
  if (baseReporter) {
    shimmer.wrap(baseReporter.prototype, 'generateSummary', generateSummaryWrapper)
  }

  return runnerExport
}

function commonIndexHook (commonExport) {
  applyRepeatEachIndex = commonExport.suiteUtils?.applyRepeatEachIndex

  let wrappedStartProcessRunner
  commonExport = shimmer.wrap(commonExport, 'startProcessRunner', function (originalGetter) {
    return function () {
      if (!wrappedStartProcessRunner) {
        const startProcessRunner = originalGetter.call(this)
        wrappedStartProcessRunner = function (create) {
          return startProcessRunner.call(this, function () {
            const processRunner = create.apply(this, arguments)
            instrumentWorkerMainMethods(processRunner)
            return processRunner
          })
        }
      }
      return wrappedStartProcessRunner
    }
  })

  return commonExport
}

dispatcherRunCh.subscribe({
  start (ctx) {
    prepareDispatcherRun(ctx.self, ctx.arguments)
  },
})

fullProjectInternalCh.subscribe({
  end ({ self, error }) {
    if (error || !libraryConfigurationCh.hasSubscribers) return

    // Workers reload the config, so apply capture settings as each project is resolved in either process.
    const { project } = self
    if (shouldEnableFailureScreenshots && !isFailureScreenshotCaptureEnabled([project])) {
      const screenshot = project.use.screenshot
      project.use.screenshot = typeof screenshot === 'object' && screenshot !== null
        ? { ...screenshot, mode: 'only-on-failure' }
        : 'only-on-failure'
    }
    if (shouldEnableFailureVideos && !isFailureVideoCaptureEnabled([project])) {
      const video = project.use.video
      project.use.video = typeof video === 'object' && video !== null
        ? { ...video, mode: 'retain-on-failure' }
        : 'retain-on-failure'
    }
  },
})

dispatcherCreateWorkerCh.subscribe({
  end (ctx) {
    onDispatcherCreateWorker(ctx.self, ctx.result)
  },
})

filterForShardCh.subscribe({
  start (ctx) {
    recordTestsBeforeSharding(ctx.arguments.at(-1))
  },
})

processHostStartRunnerCh.subscribe({
  start (ctx) {
    prepareProcessHostStartRunner(ctx.self)
  },
  asyncEnd (ctx) {
    finishProcessHostStartRunner(ctx.self)
  },
})

createRootSuiteCh.subscribe({
  asyncEnd (ctx) {
    if (ctx.error) {
      return
    }
    // Orchestrion returns ctx.result from the promise chain, so dispatch waits for the scoped patch.
    ctx.result = processRootSuite(ctx.result, ctx.arguments?.[0])
  },
})

pageGotoCh.subscribe({
  asyncEnd (ctx) {
    // Playwright library consumers such as Vitest have no Playwright test span and may navigate during page startup.
    if (!isPlaywrightWorker) return

    // The Page.goto rewriter waits for this so tests closing immediately after navigation still get RUM tags.
    const rumDetectionPromise = handlePageGoto(ctx.self)
    ctx.resolveCallback = onDone => rumDetectionPromise.then(onDone, onDone)
  },
})

// Retry clones exist only after discovery, so persist their original IDs for --last-failed.
lastRunTestIdCh.subscribe({
  end (ctx) {
    const originalId = originalTestIdsByRetry.get(ctx.arguments[0])
    if (originalId !== undefined) ctx.result = originalId
  },
})

reporterErrorCh.subscribe((error) => {
  recordReporterError(error)
})

reporterRunSummaryCh.subscribe((runSummary) => {
  playwrightRunSummary = runSummary
})

/**
 * A dispatcher skip describes this attempt, not the outcome of previous serial rounds.
 * @param {object} test
 */
function getSkippedFinalStatus (test) {
  if (!test._ddSerialSkipAttempt) return 'skip'
  const statuses = testsToTestStatuses.get(getTestEfdKey(test)) || []
  if (statuses.length > test._ddSerialSkipAttempt) return
  if (test._ddIsDisabled || test._ddIsQuarantined) return 'skip'
  if (statuses.includes('pass')) return 'pass'
  return statuses.includes('fail') ? 'fail' : 'skip'
}

reporterTestEndCh.subscribe(({ test, result }) => {
  if (test?._ddSerialEfdGroup && result) {
    // A serial failure can skip later tests without a worker testEnd. Count the skip
    // before releasing waiting clones, and don't count it again at session cleanup.
    if (result.status === 'skipped' && !test._ddSerialSkipAttempt &&
      !managedTestExecutionRetry.has(test) && !shouldSkipEfdRetryTest(test)) {
      const key = getTestEfdKey(test)
      const statuses = testsToTestStatuses.get(key) || []
      test._ddSerialSkipAttempt = statuses.push('skip')
      testsToTestStatuses.set(key, statuses)
    }
    if (!test._ddIsEfdRetry) recordEfdDuration(test, result.duration ?? 0)
    return
  }
  if (!test || !result || !test._ddIsAttemptToFix || isManagedSerialPrerequisiteRerun(test)) {
    return
  }
  if (result.status === 'failed' || result.status === 'timedOut' || result.status === 'interrupted') {
    markAttemptToFixExecutionFinished(test, 'fail')
    return
  }
  if (result.status === 'skipped') {
    if (willSerialSuiteRetryAfterSkippedTest(test, result)) {
      return
    }
    markAttemptToFixExecutionFinished(test, 'skip')
    return
  }
  if (result.status === 'passed') {
    markAttemptToFixExecutionFinished(test, 'pass')
  }
})

/**
 * Records a reporter failure even when the reporter throws a falsy value.
 *
 * @param {unknown} error
 */
function recordReporterError (error) {
  if (hasReporterError) return

  let normalizedError
  try {
    const errorObject = error && typeof error === 'object' ? error : undefined
    normalizedError = new Error(errorObject?.message || errorObject?.value || String(error))
    normalizedError.name = errorObject?.name || normalizedError.name
    normalizedError.stack = errorObject?.stack || normalizedError.stack
  } catch {
    normalizedError = new Error('Playwright reporter failed')
  }
  reporterError = normalizedError
  hasReporterError = true
}

/**
 * Records a path created by Playwright's automatic screenshot recorder.
 *
 * @param {object} ctx - Orchestrion context
 */
function recordAutomaticFailureScreenshotPath (ctx) {
  if (isFailureScreenshotUploadEnabled &&
    typeof ctx.result === 'string' &&
    PLAYWRIGHT_FAILURE_SCREENSHOT_PATH_RE.test(ctx.result)) {
    automaticFailureScreenshotPaths.add(ctx.result)
  }
}

/**
 * Records only the destination used by Playwright's automatic video recorder.
 *
 * @param {object} ctx - Orchestrion context
 */
function recordAutomaticFailureVideoPath (ctx) {
  const video = ctx.arguments?.[0]
  if (!isFailureVideoUploadEnabled || typeof video?.saveAs !== 'function') return

  const saveAs = video.saveAs
  ctx.arguments[0] = new Proxy(video, {
    get (target, property, receiver) {
      if (property !== 'saveAs') return Reflect.get(target, property, receiver)
      return function (filePath) {
        if (typeof filePath === 'string' && PLAYWRIGHT_FAILURE_VIDEO_PATH_RE.test(filePath)) {
          automaticFailureVideoPaths.add(filePath)
        }
        return Reflect.apply(saveAs, target, arguments)
      }
    },
  })
}

artifactsRecorderScreenshotPathCh.subscribe({ end: recordAutomaticFailureScreenshotPath })
snapshotRecorderScreenshotPathCh.subscribe({ end: recordAutomaticFailureScreenshotPath })
saveAutomaticVideoCh.subscribe({ start: recordAutomaticFailureVideoPath })

if (DD_MAJOR < 6) { // <1.38.0 is only supported up to version 5
  tracingChannel('orchestrion:@playwright/test:Multiplexer_onError').subscribe({
    start (ctx) {
      recordReporterError(ctx.arguments[0])
    },
  })

  addHook({
    name: '@playwright/test',
    file: 'lib/runner.js',
    versions: ['>=1.18.0 <=1.30.0'],
  }, runnerHook)

  addHook({
    name: '@playwright/test',
    file: 'lib/dispatcher.js',
    versions: ['>=1.18.0 <1.30.0'],
  }, dispatcherHook)

  addHook({
    name: '@playwright/test',
    file: 'lib/dispatcher.js',
    versions: ['>=1.30.0 <1.31.0'],
  }, (dispatcher) => dispatcherHookNew(dispatcher, dispatcherRunWrapper))

  addHook({
    name: '@playwright/test',
    file: 'lib/runner/dispatcher.js',
    versions: ['>=1.31.0 <1.38.0'],
  }, (dispatcher) => dispatcherHookNew(dispatcher, dispatcherRunWrapperNew))

  addHook({
    name: '@playwright/test',
    file: 'lib/runner/runner.js',
    versions: ['>=1.31.0 <1.38.0'],
  }, runnerHook)

  addHook({
    name: '@playwright/test',
    file: 'lib/reporters/multiplexer.js',
    versions: ['>=1.18.0 <1.38.0'],
  }, reporterMultiplexerHook)
}

addHook({
  name: 'playwright',
  file: 'lib/runner/index.js',
  versions: ['>=1.60.0'],
}, runnerIndexHook)

addHook({
  name: 'playwright',
  file: 'lib/common/index.js',
  versions: ['>=1.60.0'],
}, commonIndexHook)

addHook({
  name: 'playwright',
  file: 'lib/runner/runner.js',
  versions: ['>=1.38.0 <1.60.0'],
}, runnerHook)

addHook({
  name: 'playwright',
  file: 'lib/runner/reporters.js',
  versions: ['>=1.38.0 <1.60.0'],
}, reportersHook)

addHook({
  name: 'playwright',
  file: 'lib/runner/testRunner.js',
  versions: ['>=1.55.0 <1.60.0'],
}, runnerHookNew)

addHook({
  name: 'playwright',
  file: 'lib/runner/dispatcher.js',
  versions: ['>=1.38.0 <1.60.0'],
}, (dispatcher) => dispatcherHookNew(dispatcher, dispatcherRunWrapperNew))

addHook({
  name: 'playwright',
  file: 'lib/runner/testGroups.js',
  versions: ['>=1.38.0 <1.60.0'],
}, testGroupsHook)

addHook({
  name: 'playwright',
  file: 'lib/common/suiteUtils.js',
  versions: ['>=1.38.0 <1.60.0'],
}, suiteUtilsPackage => {
  // We grab `applyRepeatEachIndex` to use it later
  // `applyRepeatEachIndex` needs to be applied to a cloned suite
  applyRepeatEachIndex = suiteUtilsPackage.applyRepeatEachIndex
  return suiteUtilsPackage
})

/**
 * @typedef {Record<string, unknown>} PlaywrightTest
 */

/**
 * @typedef {Record<string, unknown>} PlaywrightSuite
 */

/**
 * @typedef {{ _fullProject: unknown, _addSuite: (suite: unknown) => void }} PlaywrightProjectSuite
 */

/**
 * @typedef {(
 *   copiedTest: PlaywrightTest, originalTest: PlaywrightTest, repeatEachIndex: number
 * ) => void} ConfigureCopiedTest
 */

/**
 * @typedef {(
 *   fileSuite: PlaywrightSuite, projectSuite: PlaywrightProjectSuite, repeatEachIndex: number, numRetries: number
 * ) => number} GetRetryRepeatEachIndex
 */

/**
 * We could repeat the logic of `applyRepeatEachIndex` here, but it'd be more risky
 * as playwright could change it at any time.
 *
 * `applyRepeatEachIndex` goes through all the tests in a suite and applies the "repeat" logic
 * for a single repeat index.
 *
 * This means that the clone logic is cumbersome:
 * - we grab the unique file suites that have new tests
 * - we store its project suite
 * - we clone each of these file suites for each repeat index
 * - we execute `applyRepeatEachIndex` for each of these cloned file suites
 * - we add the cloned file suites to the project suite
 *
 * @param {Map<PlaywrightSuite, PlaywrightProjectSuite>} fileSuitesWithTestsToRetry
 * @param {(test: PlaywrightTest) => unknown} filterTest
 * @param {Array<string | ((test: PlaywrightTest) => unknown)>} tagsToApply
 * @param {number} numRetries
 * @param {ConfigureCopiedTest} [configureCopiedTest]
 * @param {GetRetryRepeatEachIndex} [getRetryRepeatEachIndex]
 */
function applyRetriesToTests (
  fileSuitesWithTestsToRetry,
  filterTest,
  tagsToApply,
  numRetries,
  configureCopiedTest,
  getRetryRepeatEachIndex
) {
  for (const [fileSuite, projectSuite] of fileSuitesWithTestsToRetry.entries()) {
    for (let repeatEachIndex = 1; repeatEachIndex <= numRetries; repeatEachIndex++) {
      const copyFileSuite = deepCloneSuite(fileSuite, filterTest, tagsToApply, (copiedTest, originalTest) => {
        if (configureCopiedTest) {
          configureCopiedTest(copiedTest, originalTest, repeatEachIndex)
        }
      })
      const retryRepeatEachIndex = getRetryRepeatEachIndex
        ? getRetryRepeatEachIndex(fileSuite, projectSuite, repeatEachIndex, numRetries)
        : repeatEachIndex + 1
      applyRepeatEachIndex(projectSuite._fullProject, copyFileSuite, retryRepeatEachIndex)
      projectSuite._addSuite(copyFileSuite)
      for (const copiedTest of copyFileSuite.allTests()) {
        registerEfdRetryTest(copiedTest)
      }
    }
  }
}

/**
 * @param {Array<{ _requireFile?: string, location?: { file?: string } }>} tests
 * @param {string} repositoryRoot
 */
async function getModifiedFilesForTests (tests, repositoryRoot) {
  const files = new Set()
  for (const test of tests) {
    // A change to shared setup in the loading suite can also affect imported declarations.
    if (test._requireFile) files.add(test._requireFile)
    if (test.location?.file) files.add(test.location.file)
  }
  // An empty candidate list would request a repository-wide patch.
  if (!files.size) return

  try {
    const candidateFiles = Array.from(files, file => getTestSuitePath(file, repositoryRoot))
    const response = await getChannelPromise(modifiedFilesCh, { candidateFiles })
    if (!response?.err) return response?.modifiedFiles
  } catch (err) {
    log.error('Playwright impacted tests error: %s', err)
  }
}

async function processRootSuite (createRootSuiteReturnValue, testRun) {
  // Playwright 1.56 wrapped the returned suite; 1.60+ assigns it to testRun and returns void.
  const rootSuite = createRootSuiteReturnValue?.rootSuite ?? createRootSuiteReturnValue ?? testRun?.rootSuite
  if (typeof rootSuite?.allTests !== 'function') {
    return createRootSuiteReturnValue
  }

  const allTests = rootSuite.allTests()
  const modifiedFiles = impactRepositoryRoot && await getModifiedFilesForTests(allTests, impactRepositoryRoot)
  const excludedSerialSuites = new Set()
  for (const test of allTests) {
    if (!getTestAnnotations(test.fn).noAutoRetry) continue
    for (let suite = test.parent; suite; suite = suite.parent) {
      if (suite._parallelMode === 'serial') excludedSerialSuites.add(suite)
    }
  }
  for (const test of allTests) {
    test._ddAssignedProperties = isTestManagementTestsEnabled
      ? testManagementTests?.playwright?.suites
        ?.[getTestSuitePath(test._requireFile, rootDir)]?.tests?.[getTestFullname(test)]?.properties
      : undefined
    test._ddIsAutomaticRetryExcluded = false
    const hasInjectedRetries = isFlakyTestRetriesEnabled && hasAutomaticRetries(test, sessionProjects)
    let excludeRetries = getTestAnnotations(test.fn).noAutoRetry
    // Serial retries need every prerequisite, so exclude the group from both ATR and EFD.
    for (let suite = test.parent; !excludeRetries && suite; suite = suite.parent) {
      excludeRetries = excludedSerialSuites.has(suite)
    }
    test._ddIsAutomaticRetryExcluded = excludeRetries
    if (hasInjectedRetries && excludeRetries) setTestRetries(test, 0)
  }

  if (isTestManagementTestsEnabled) {
    const fileSuitesWithManagedTestsToProjects = new Map()
    for (const test of allTests) {
      const testProperties = getTestProperties(test)
      // Disabled tests are skipped unless they have attemptToFix
      if (testProperties.disabled) {
        test._ddIsDisabled = true
        if (!testProperties.attemptToFix) {
          disabledTestIds.add(test.id)
          test.expectedStatus = 'skipped'
          // setting test.expectedStatus to 'skipped' does not work for every case,
          // so we need to filter out disabled tests in dispatcherRunWrapperNew,
          // so they don't get to the workers
          continue
        }
      }
      if (testProperties.quarantined) {
        test._ddIsQuarantined = true
      }
      if (testProperties.attemptToFix) {
        test._ddIsAttemptToFix = true
        // Prevent ATR or `--retries` from retrying attemptToFix tests
        setTestRetries(test, 0)
        const fileSuite = getSuiteType(test, 'file')

        if (!fileSuitesWithManagedTestsToProjects.has(fileSuite)) {
          fileSuitesWithManagedTestsToProjects.set(fileSuite, getSuiteType(test, 'project'))
        }
      }
    }
    applyRetriesToTests(
      fileSuitesWithManagedTestsToProjects,
      (test) => test._ddIsAttemptToFix,
      [
        (test) => test._ddIsQuarantined && '_ddIsQuarantined',
        (test) => test._ddIsDisabled && '_ddIsDisabled',
        '_ddIsAttemptToFix',
        '_ddIsAttemptToFixRetry',
      ],
      testManagementAttemptToFixRetries,
      (copiedTest, originalTest, retryIndex) => {
        copiedTest._ddAtfRetryIndex = retryIndex
        copiedTest._ddEfdOriginalRepeatEachIndex = getTestEfdRepeatEachIndex(originalTest)
      }
    )
  }

  const efdTests = new Set()
  const serialSuites = new Set()
  const impactedFiles = new Set()
  if (modifiedFiles) {
    for (const test of allTests) {
      isModifiedCh.publish({
        filePath: test._requireFile,
        location: test.location,
        testTitle: test.title,
        modifiedFiles,
        onDone: (isModified) => { test._ddIsModified = isModified },
      })
      if (!test._ddIsModified) continue
      if (isKnownTestsEnabled) impactedFiles.add(test._requireFile)
      if (!shouldRunEarlyFlakeDetection() || test._ddIsAutomaticRetryExcluded ||
        test.expectedStatus === 'skipped' || test._ddIsAttemptToFix) continue
      const serial = getOutermostSerialSuite(test)
      if (serial) serialSuites.add(serial)
      else efdTests.add(test)
    }
  }

  if (isKnownTestsEnabled) {
    const newTests = allTests.filter(isNewTest)

    const isFaulty = getIsFaultyEarlyFlakeDetection(
      allTests.map(test => getTestSuitePath(test._requireFile, rootDir)),
      knownTests.playwright,
      earlyFlakeDetectionFaultyThreshold
    )

    if (isFaulty) {
      isEarlyFlakeDetectionEnabled = false
      isKnownTestsEnabled = false
      isEarlyFlakeDetectionFaulty = true
      // The dispatcher will not register originals for EFD budget requests in a faulty session.
      return createRootSuiteReturnValue
    }
    for (const newTest of newTests) {
      newTest._ddIsNew = true
      if (!newTest._ddIsAutomaticRetryExcluded &&
        shouldRunEarlyFlakeDetection() && newTest.expectedStatus !== 'skipped' &&
        !newTest._ddIsAttemptToFix) {
        // The edited declaration can be outside the new dependent's serial group.
        const serial = impactedFiles.has(newTest._requireFile) && getOutermostSerialSuite(newTest)
        if (serial) serialSuites.add(serial)
        else efdTests.add(newTest)
      }
    }
  }

  // Never clone a partial impacted serial group. A prerequisite owned by Attempt to Fix
  // cannot also participate in EFD, even if its dependent was independently marked new.
  for (const suite of serialSuites) {
    const members = suite.allTests().filter(test => {
      if (test.expectedStatus !== 'skipped') return true
      test._ddIsEfdManagedTest = false
      return false
    })
    if (members.some(test => test._ddIsAutomaticRetryExcluded || test._ddIsAttemptToFix)) {
      for (const test of members) {
        efdTests.delete(test)
        test._ddIsEfdManagedTest = false
      }
      continue
    }
    const group = { keys: [], pending: new Set(), limit: earlyFlakeDetectionRetryPolicy.schedulingRetryCount }
    for (const test of members) {
      test._ddSerialEfdGroup = group
      efdTests.add(test)
    }
  }

  if (efdTests.size) {
    const fileSuites = new Map()
    for (const test of efdTests) {
      // Prevent ATR or native retries from duplicating EFD executions.
      setTestRetries(test, 0)
      markEfdManagedTest(test)
      const fileSuite = getSuiteType(test, 'file')
      if (!fileSuites.has(fileSuite)) fileSuites.set(fileSuite, getSuiteType(test, 'project'))
    }
    applyRetriesToTests(
      fileSuites,
      test => efdTests.has(test),
      [
        test => test._ddIsModified && '_ddIsModified',
        test => test._ddIsNew && '_ddIsNew',
        test => test._ddIsQuarantined && '_ddIsQuarantined',
      ],
      earlyFlakeDetectionRetryPolicy.schedulingRetryCount,
      (copiedTest, originalTest, retryIndex) => {
        markEfdRetryTest(copiedTest, retryIndex, originalTest)
        markEfdManagedTest(copiedTest)
      },
      getEfdRetryRepeatEachIndex
    )
  }

  return createRootSuiteReturnValue
}

addHook({
  name: 'playwright',
  file: 'lib/runner/loadUtils.js',
  versions: ['>=1.38.0 <1.60.0'],
}, (loadUtilsPackage) => {
  const oldCreateRootSuite = loadUtilsPackage.createRootSuite

  async function newCreateRootSuite () {
    return processRootSuite(await oldCreateRootSuite.apply(this, arguments))
  }

  // We need to proxy the createRootSuite function because the function is not configurable
  return new Proxy(loadUtilsPackage, {
    get (target, prop) {
      if (prop === 'createRootSuite') {
        return newCreateRootSuite
      }
      return target[prop]
    },
  })
})

function prepareProcessHostStartRunner (processHost) {
  processHost._extraEnv = {
    ...processHost._extraEnv,
    // Used to detect that we're in a playwright worker
    DD_PLAYWRIGHT_WORKER: '1',
  }
}

function finishProcessHostStartRunner (processHost) {
  if (!processHost.process) {
    return
  }

  /** @param {string} attemptId */
  const takeFailureMedia = (attemptId) => {
    const media = workerFailureMedia.get(processHost)
    if (!media || media.attemptId !== attemptId) return

    workerFailureMedia.delete(processHost)
    return media
  }

  // We add a new listener to `processHost.process`, which represents the worker
  processHost.process.on('message', (message) => {
    if (message?.type === EFD_RETRY_COUNT_REQUEST) {
      sendEfdRetryCountToWorkerWhenAvailable(processHost.process, message.testId)
      return
    }
    if (message?.type === DD_PROPERTIES_REQUEST) {
      sendDdPropertiesToWorkerWhenAvailable(processHost.process, message.testId)
      return
    }
    // These messages are [code, payload]. The payload is test data
    if (Array.isArray(message) && message[0] === PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE) {
      workerReportCh.publish({ traces: message[1], takeFailureMedia, resolveSerialEfdFinality })
    } else if (Array.isArray(message) && message[0] === PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE) {
      workerReportTelemetryCh.publish(message[1])
    }
  })
}

// main process hook
addHook({
  name: 'playwright',
  file: 'lib/runner/processHost.js',
  versions: ['>=1.38.0 <1.60.0'],
}, (processHostPackage) => {
  shimmer.wrap(processHostPackage.ProcessHost.prototype, 'startRunner', startRunner => async function () {
    prepareProcessHostStartRunner(this)

    const res = await startRunner.apply(this, arguments)
    finishProcessHostStartRunner(this)

    return res
  })

  return processHostPackage
})

async function handlePageGoto (page) {
  if (!testPageGotoCh.hasSubscribers || !page || typeof page.evaluate !== 'function') {
    return
  }

  let rumState
  try {
    rumState = await page.evaluate(detectRum)
  } catch (error) {
    // Redirects and closed contexts can make page evaluation fail after a successful navigation.
    log.error('Playwright RUM detection error', error)
    return
  }

  if (!rumState) {
    return
  }

  const { isRumInstrumented, isRumActive, rumSamplingRate } = rumState
  if (isRumInstrumented && rumSamplingRate < 100 && !isRumActive) {
    log.debug("RUM was detected on the page, but it isn't active because the sampling rate is below 100%")
  }
  if (!isRumActive) {
    return
  }

  activeRumPages.add(page)

  let browserVersion
  try {
    browserVersion = page.context().browser()?.version()
  } catch (error) {
    log.error('Playwright browser metadata error', error)
  }

  const context = {
    isRumActive,
    browserVersion,
    testExecutionId: undefined,
  }
  try {
    testPageGotoCh.publish(context)
  } catch (error) {
    log.error('Playwright RUM correlation channel error', error)
    return
  }

  if (!context.testExecutionId) {
    return
  }

  try {
    const domain = new URL(page.url()).hostname
    await page.context().addCookies([{
      name: RUM_COOKIE_NAME,
      value: context.testExecutionId,
      domain,
      path: '/',
    }])
  } catch (error) {
    log.error('Playwright RUM correlation cookie error', error)
  }
}

/**
 * Stops a RUM session and expires its correlation cookie.
 *
 * @param {import('playwright-core').Page} page
 * @returns {Promise<void>}
 */
async function cleanupRumPage (page) {
  try {
    const isRumActive = await page.evaluate(stopRumSession)

    if (!isRumActive) {
      return
    }

    // Give some time RUM to flush data, similar to what we do in selenium
    await new Promise(resolve => realSetTimeout(resolve, RUM_FLUSH_WAIT_TIME))
    const url = page.url()
    if (url) {
      const domain = new URL(url).hostname
      await page.context().addCookies([{
        name: RUM_COOKIE_NAME,
        value: '',
        domain,
        path: '/',
        expires: 0,
      }])
    } else {
      log.error('RUM is active but page.url() is not available')
    }
  } catch (error) {
    // Cleanup must not change the test result.
    log.error('afterEach hook error', error)
  }
}

/**
 * Stops RUM sessions and expires correlation cookies for pages visited by the current test.
 *
 * @returns {Promise<void[]>|undefined}
 */
function cleanupRumPages () {
  if (activeRumPages.size === 0) return

  const cleanupPromises = Array.from(activeRumPages, cleanupRumPage)
  activeRumPages.clear()
  return Promise.all(cleanupPromises)
}

addHook({
  name: 'playwright-core',
  file: 'lib/client/page.js',
  versions: ['>=1.38.0 <1.60.0'],
}, (pagePackage) => {
  shimmer.wrap(pagePackage.Page.prototype, 'goto', goto => async function (url, options) {
    const response = await goto.apply(this, arguments)

    await handlePageGoto(this)

    return response
  })

  return pagePackage
})

function instrumentWorkerMainMethods (workerMain) {
  if (!workerMain || workerMain[kDdPlaywrightWorkerInstrumented] ||
      typeof workerMain._runTest !== 'function' || typeof workerMain.dispatchEvent !== 'function' ||
      typeof workerMain.gracefullyClose !== 'function') {
    return workerMain
  }

  Object.defineProperty(workerMain, kDdPlaywrightWorkerInstrumented, { value: true })

  // we assume there's only a test running at a time
  let steps = []
  const stepInfoByStepId = {}

  shimmer.wrap(workerMain, 'runTestGroup', runTestGroup => function (runPayload) {
    const disabledIds = runPayload._ddDisabledTestIds
    this[kDdPlaywrightDisabledTestIds] = disabledIds ? new Set(disabledIds) : undefined
    return runTestGroup.apply(this, arguments)
  })

  // Playwright >=1.60 creates WorkerMain through a runtime factory, which Orchestrion cannot wrap statically.
  shimmer.wrap(workerMain, 'gracefullyClose', gracefullyClose => async function () {
    try {
      return await gracefullyClose.apply(this, arguments)
    } finally {
      await getChannelPromise(logSubmissionFlushCh)
    }
  })

  shimmer.wrap(workerMain, '_runTest', _runTest => async function (test) {
    if (this[kDdPlaywrightDisabledTestIds]?.has(test.id)) {
      test._ddIsDisabled = true
      test.expectedStatus = 'skipped'
    }
    await waitForEfdRetryCount(test)
    if (shouldSkipEfdRetryTest(test)) {
      test._ddShouldSkipEfdRetry = true
      test.expectedStatus = 'skipped'
    }
    if (test._ddShouldSkipAttemptToFixRetry || shouldSkipAttemptToFixRetryTest(test)) {
      test._ddShouldSkipAttemptToFixRetry = true
      test.expectedStatus = 'skipped'
    }
    if (test.expectedStatus === 'skipped') {
      return _runTest.apply(this, arguments)
    }
    test._ddStartTime = performance.now()
    steps = []
    activeRumPages.clear()

    const { _requireFile: testSuiteAbsolutePath, location } = test
    let res

    let testInfo
    const testName = getTestFullname(test)
    const browserName = this._project.project.name

    // If test events are created in the worker process I need to stop creating it in the main process
    // Probably yet another test worker exporter is needed in addition to the ones for mocha, jest and cucumber
    // it's probably hard to tell that's a playwright worker though, as I don't think there is a specific env variable
    const testCtx = {
      extraTags: getExclusionTags(test),
      testName,
      testSuiteAbsolutePath,
      testSourceFileAbsolutePath: location?.file,
      testSourceLine: location?.line,
      testSourceColumn: location?.column,
      testTitle: test.title,
      browserName,
    }
    testToCtx.set(test, testCtx)

    // Wait for ddProperties to be received and processed. The main process sends
    // this during Playwright's testEnd event, which can happen before _runTest
    // resolves in 1.60 when retry clones run across multiple workers.
    let hasDdProperties = false
    let ddPropertiesSettled = false
    const ddPropertiesDeferred = {}
    const ddPropertiesPromise = new Promise(resolve => {
      ddPropertiesDeferred.resolve = resolve
    })
    const finishDdProperties = () => {
      if (ddPropertiesSettled) return
      ddPropertiesSettled = true
      process.removeListener('message', ddPropertiesMessageHandler)
      process.removeListener('disconnect', finishDdProperties)
      ddPropertiesDeferred.resolve()
    }
    const ddPropertiesMessageHandler = (message) => {
      if (!message || typeof message !== 'object') return
      const { type, testId, properties } = message
      if (type === DD_PROPERTIES_RESPONSE && testId === test.id) {
        hasDdProperties = true
        if (properties) {
          Object.assign(test, properties)
        }
        finishDdProperties()
      }
    }
    process.on('message', ddPropertiesMessageHandler)
    process.once('disconnect', finishDdProperties)

    // TODO - In the future we may need to implement a mechanism to send test properties
    // to the worker process before _runTest is called
    try {
      testStartCh.runStores(testCtx, () => {
        let existAfterEachHook = false

        // We try to find an existing afterEach hook with _ddHook to avoid adding a new one
        for (const hook of test.parent._hooks) {
          if (hook.type === 'afterEach' && hook._ddHook) {
            existAfterEachHook = true
            break
          }
        }

        // In cases where there is no afterEach hook with _ddHook, we need to add one
        // Playwright 1.64 builds the hook step stack from hook.location, so an undefined
        // location ends up as [undefined] and breaks trace writing
        if (!existAfterEachHook) {
          test.parent._hooks.push({
            type: 'afterEach',
            fn: cleanupRumPages,
            title: 'afterEach hook',
            location: location || test.parent.location,
            _ddHook: true,
          })
        }

        res = _runTest.apply(this, arguments)

        testInfo = this._currentTest
      })
      await res
    } catch (err) {
      finishDdProperties()
      throw err
    }

    const { status, error, annotations, retry, testId } = testInfo

    if (!hasDdProperties && process.send && process.connected !== false) {
      try {
        process.send({
          type: DD_PROPERTIES_REQUEST,
          testId: test.id,
        })
      } catch {
        finishDdProperties()
      }
    } else if (!hasDdProperties) {
      finishDdProperties()
    }

    // testInfo.errors could be better than "error",
    // which will only include timeout error (even though the test failed because of a different error)

    let annotationTags
    if (annotations.length) {
      annotationTags = parseAnnotations(annotations)
    }

    // Wait for the properties to be received, but do not block the worker forever if IPC fails.
    const ddPropertiesTimeoutPromise = new Promise(resolve => {
      const ddPropertiesTimeout = realSetTimeout(() => {
        finishDdProperties()
        resolve()
      }, DD_PROPERTIES_TIMEOUT)
      ddPropertiesTimeout.unref?.()
      ddPropertiesPromise.then(() => {
        realClearTimeout(ddPropertiesTimeout)
      })
    })
    await Promise.race([ddPropertiesPromise, ddPropertiesTimeoutPromise])

    const retryTestId = test._ddRetryTestId
    const finalStatus = getFinalStatus({
      // Retain a candidate final status while a native retry is possible. The main
      // process removes it when another execution arrives, or keeps it if retries stop.
      isFinalExecution: retryTestId !== undefined || test._ddIsFinalExecution,
      isDisabled: test._ddIsDisabled,
      isQuarantined: test._ddIsQuarantined,
      isAtrRetry: test._ddIsAtrRetry,
      isEfdManagedTest: test._ddIsEfdManagedTest,
      isAttemptToFix: test._ddIsAttemptToFix,
      hasFailedAttemptToFixRetries: test._ddHasFailedAttemptToFixRetries,
      hasPassedAnyEfdAttempt: test._ddHasPassedAnyEfdAttempt,
      testStatus: STATUS_TO_TEST_STATUS[status],
    })

    await getChannelPromise(testFinishCh, {
      testStatus: STATUS_TO_TEST_STATUS[status],
      mediaAttemptId: STATUS_TO_TEST_STATUS[status] === 'fail' ? getMediaAttemptId(testId, retry) : undefined,
      isExpectedFailure: status === 'failed' && testInfo.expectedStatus === 'failed',
      hasNonRetriableError: testInfo._hasNonRetriableError,
      retryTestId,
      deferFinalStatus: test._ddDeferFinalStatus,
      steps: steps.filter(step => step.testId === testId),
      error,
      extraTags: { ...annotationTags, ...getExclusionTags(test) },
      isNew: test._ddIsNew,
      hasDynamicName: test._ddIsNew && DYNAMIC_NAME_RE.test(getTestFullname(test)),
      isRetry: retry > 0,
      isEfdRetry: test._ddIsEfdRetry,
      isAttemptToFix: test._ddIsAttemptToFix,
      isDisabled: test._ddIsDisabled,
      isQuarantined: test._ddIsQuarantined,
      isAttemptToFixRetry: test._ddIsAttemptToFixRetry,
      hasFailedAllRetries: test._ddHasFailedAllRetries,
      hasPassedAttemptToFixRetries: test._ddHasPassedAttemptToFixRetries,
      hasFailedAttemptToFixRetries: test._ddHasFailedAttemptToFixRetries,
      isAtrRetry: test._ddIsAtrRetry,
      isModified: test._ddIsModified,
      finalStatus,
      earlyFlakeAbortReason: test._ddEarlyFlakeAbortReason,
      ...testCtx.currentStore,
    })

    return res
  })

  // We reproduce what happens in `Dispatcher#_onStepBegin` and `Dispatcher#_onStepEnd`,
  // since `startTime` and `duration` are not available directly in the worker process
  shimmer.wrap(workerMain, 'dispatchEvent', dispatchEvent => function (event, payload) {
    if (event === 'testBegin') {
      automaticFailureScreenshotPaths.clear()
      automaticFailureVideoPaths.clear()
    } else if (event === 'stepBegin') {
      stepInfoByStepId[payload.stepId] = {
        startTime: payload.wallTime,
        title: payload.title,
        testId: payload.testId,
      }
    } else if (event === 'stepEnd') {
      const stepInfo = stepInfoByStepId[payload.stepId]
      delete stepInfoByStepId[payload.stepId]
      if (!stepInfo) return dispatchEvent.apply(this, arguments)

      steps.push({
        testId: stepInfo.testId,
        startTime: new Date(stepInfo.startTime),
        title: stepInfo.title,
        duration: payload.wallTime - stepInfo.startTime,
        error: payload.error,
      })
    } else if (event === 'attach') {
      if (isAutomaticFailureScreenshotAttachment(payload)) {
        payload._ddIsAutomaticFailureScreenshot = true
      } else if (isAutomaticFailureVideoAttachment(payload)) {
        payload._ddIsAutomaticFailureVideo = true
      }
    }
    return dispatchEvent.apply(this, arguments)
  })

  return workerMain
}

// Only in worker
addHook({
  name: 'playwright',
  file: 'lib/worker/workerMain.js',
  versions: ['>=1.38.0 <1.60.0'],
}, (workerPackage) => {
  instrumentWorkerMainMethods(workerPackage.WorkerMain.prototype)
  return workerPackage
})

function generateSummaryWrapper (generateSummary) {
  return function (...args) {
    for (const test of this.suite.allTests()) {
      // Fail-fast can leave surplus clones in the suite without ever reaching the worker budget guard.
      if (shouldSkipEfdRetryTest(test)) continue
      // https://github.com/microsoft/playwright/blob/bf92ffecff6f30a292b53430dbaee0207e0c61ad/packages/playwright/src/reporters/base.ts#L279
      const shouldReportAsSkipped = test.outcome() === 'skipped' &&
        (disabledTestIds.has(test.id) || !test.results.length || test.expectedStatus !== 'skipped')
      if (shouldReportAsSkipped && !testsReportedInGenerateSummary.has(test)) {
        testsReportedInGenerateSummary.add(test)
        const {
          _requireFile: testSuiteAbsolutePath,
          location,
          _ddIsNew: isNew,
          _ddIsAttemptToFix: isAttemptToFix,
          _ddIsDisabled: isDisabled,
          _ddIsModified: isModified,
          _ddIsQuarantined: isQuarantined,
        } = test
        const browserName = getBrowserNameFromProjects(sessionProjects, test)

        recordSkippedTestOptimizationExecution(test, testSuiteAbsolutePath)
        testSkipCh.publish({
          extraTags: getExclusionTags(test),
          finalStatus: getSkippedFinalStatus(test),
          isEfdRetry: test._ddIsEfdRetry,
          testName: getTestFullname(test),
          testSuiteAbsolutePath,
          testSourceFileAbsolutePath: location?.file,
          testSourceLine: location?.line,
          testSourceColumn: location?.column,
          testTitle: test.title,
          browserName,
          isNew,
          isAttemptToFix,
          isDisabled,
          isModified,
          isQuarantined,
        })
      }
    }
    return generateSummary.apply(this, args)
  }
}

// If a playwright project B has a dependency on project A,
// and project A fails, the tests in project B will not run.
// This hook is used to report tests that did not run as skipped.
// Note: this is different from tests skipped via test.skip() or test.fixme()
addHook({
  name: 'playwright',
  file: 'lib/reporters/base.js',
  versions: ['>=1.38.0 <1.60.0'],
}, (reportersPackage) => {
  // v1.50.0 changed the name of the base reporter from BaseReporter to TerminalReporter
  if (reportersPackage.TerminalReporter) {
    shimmer.wrap(reportersPackage.TerminalReporter.prototype, 'generateSummary', generateSummaryWrapper)
  } else if (reportersPackage.BaseReporter) {
    shimmer.wrap(reportersPackage.BaseReporter.prototype, 'generateSummary', generateSummaryWrapper)
  }
  return reportersPackage
})
