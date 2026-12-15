'use strict'

// Capture real timers at module load, before any test can install fake timers.
const { performance } = require('perf_hooks')
const { basename } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const dateNow = Date.now

const { createCoverageMap } = require('../../../vendor/dist/istanbul-lib-coverage')
const satisfies = require('../../../vendor/dist/semifies')
const { RUM_TEST_EXECUTION_ID_COOKIE_NAME } = require('../../dd-trace/src/ci-visibility/rum')
const {
  EMPTY_EFD_RETRY_POLICY,
  getEfdRetryCountForDuration,
  hasEfdRetries,
  shouldSkipEfdRetry,
} = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const {
  getDynamicAtrRetryCount,
} = require('../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const {
  TEST_STATUS,
  setRumTestTags,
  TEST_CODE_OWNERS,
  getTestEnvironmentMetadata,
  getTestLevelsMetadataTags,
  CI_APP_ORIGIN,
  getTestParentSpan,
  getCodeOwnersFileEntries,
  getCodeOwnersForFilename,
  getTestCommonTags,
  getTestSessionCommonTags,
  getTestModuleCommonTags,
  getTestSuiteCommonTags,
  TEST_SUITE_ID,
  TEST_MODULE_ID,
  TEST_SESSION_ID,
  TEST_COMMAND,
  TEST_LEVELS_METADATA,
  TEST_MODULE,
  TEST_SOURCE_START,
  finishAllTraceSpans,
  getCoveredFilesFromCoverage,
  getExecutableFilesFromCoverage,
  getRelativeCoverageFiles,
  getTestCoverageLinesPercentage,
  applySkippedCoverageToCoverage,
  mergeCoverage,
  getTestSuitePath,
  addIntelligentTestRunnerSpanTags,
  TEST_SKIPPED_BY_ITR,
  TEST_ITR_UNSKIPPABLE,
  TEST_ITR_FORCED_RUN,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_ITR_SKIPPING_COUNT,
  TEST_ITR_TESTS_SKIPPED,
  ITR_CORRELATION_ID,
  TEST_SOURCE_FILE,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_EARLY_FLAKE_ABORT_REASON,
  getTestSessionName,
  TEST_SESSION_NAME,
  TEST_RETRY_REASON,
  DD_TEST_IS_USER_PROVIDED_SERVICE,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_HAS_FAILED_ALL_RETRIES,
  getLibraryCapabilitiesTags,
  TEST_RETRY_REASON_TYPES,
  getModifiedFilesForCheckout,
  getSessionRequestErrorTags,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
  getSessionItrSkippingEnabledTags,
  TEST_IS_MODIFIED,
  TEST_HAS_DYNAMIC_NAME,
  getIsFaultyEarlyFlakeDetection,
  DYNAMIC_NAME_RE,
  isMarkedAsUnskippable,
  recordAttemptToFixExecution,
  recordTestManagementExecution,
  logAttemptToFixTestExecution,
  logTestOptimizationSummary,
  TEST_FINAL_STATUS,
  getTestOptimizationRequestResults,
  setExpectedEmptyTestSessionTags,
} = require('../../dd-trace/src/plugins/util/test')
const { ORIGIN_KEY, COMPONENT } = require('../../dd-trace/src/constants')
const { RESOURCE_NAME } = require('../../../ext/tags')
const getConfig = require('../../dd-trace/src/config')
const { getRepositoryRoot } = require('../../dd-trace/src/plugins/util/git')
const {
  getUserProviderGitMetadata,
  validateGitCommitSha,
} = require('../../dd-trace/src/plugins/util/user-provided-git')
const { getValueFromEnvSources } = require('../../dd-trace/src/config/helper')
const {
  SCREENSHOT_UPLOAD_RESULT_ERROR,
  SCREENSHOT_UPLOAD_RESULT_UPLOADED,
  getScreenshotCapturedAtMs,
  getScreenshotUploadResult,
  setScreenshotUploadTags,
} = require('../../dd-trace/src/ci-visibility/test-screenshot')
const {
  VIDEO_UPLOAD_RESULT_ERROR,
  VIDEO_UPLOAD_RESULT_UPLOADED,
  VIDEO_UPLOAD_SCOPE_TEST_SUITE,
  setVideoUploadTags,
} = require('../../dd-trace/src/ci-visibility/test-video')
const { appClosing: appClosingTelemetry } = require('../../dd-trace/src/telemetry')
const log = require('../../dd-trace/src/log')

const {
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_EVENT_FINISHED,
  TELEMETRY_ITR_FORCED_TO_RUN,
  TELEMETRY_CODE_COVERAGE_EMPTY,
  TELEMETRY_ITR_UNSKIPPABLE,
  TELEMETRY_CODE_COVERAGE_NUM_FILES,
  incrementCountMetric,
  distributionMetric,
  TELEMETRY_ITR_SKIPPED,
  TELEMETRY_TEST_SESSION,
} = require('../../dd-trace/src/ci-visibility/telemetry')

const {
  GIT_REPOSITORY_URL,
  GIT_COMMIT_SHA,
  GIT_BRANCH,
  CI_PROVIDER_NAME,
  GIT_CHECKOUT_ROOT,
  GIT_CHECKOUT_IS_CUSTOM,
  GIT_COMMIT_MESSAGE,
  GIT_TAG,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_COMMIT_HEAD_SHA,
  GIT_COMMIT_HEAD_MESSAGE,
} = require('../../dd-trace/src/plugins/util/tags')
const {
  OS_VERSION,
  OS_PLATFORM,
  OS_ARCHITECTURE,
  RUNTIME_NAME,
  RUNTIME_VERSION,
} = require('../../dd-trace/src/plugins/util/env')
const { DD_MAJOR } = require('../../../version')
const observeRetryConfig = require('./retry-config-observer')
const observeSetupHandoff = require('./setup-handoff')
const {
  resolveOriginalSourceFile,
  resolveSourceLineForTest,
  shouldTrustInvocationDetailsLine,
} = require('./source-map-utils')

const TEST_FRAMEWORK_NAME = 'cypress'
let hasWarnedDeprecatedCypressVersion = false

const CYPRESS_STATUS_TO_TEST_STATUS = {
  passed: 'pass',
  failed: 'fail',
  pending: 'skip',
  skipped: 'skip',
}

const SCREENSHOT_ATTEMPT_RE = /\(attempt \d+\)/

function getScreenshotFilePath (screenshot) {
  return typeof screenshot === 'string' ? screenshot : screenshot?.path
}

function isFailureScreenshotByMetadata (screenshot, screenshotFilePath) {
  if (screenshot !== null && typeof screenshot === 'object' && screenshot.testFailure !== undefined) {
    return screenshot.testFailure === true
  }
  return screenshotFilePath.includes('(failed)')
}

function isFailureScreenshotForUpload (screenshot) {
  const screenshotFilePath = getScreenshotFilePath(screenshot)
  if (!screenshotFilePath) {
    return false
  }
  if (screenshot !== null && typeof screenshot === 'object') {
    // after:screenshot details omit testFailure for manual cy.screenshot() captures, so this
    // path cannot safely fall back to the '(failed)' filename marker.
    return screenshot.testFailure === true
  }
  return screenshotFilePath.includes('(failed)')
}

function isFailureScreenshot (screenshot) {
  const screenshotFilePath = getScreenshotFilePath(screenshot)
  // Require an explicit failure signal: prefer the `testFailure` metadata, and fall back to the
  // '(failed)' filename marker only when the RunResult omits `testFailure`. This keeps manual
  // cy.screenshot() captures out of the failure-screenshot upload (privacy).
  return !!screenshotFilePath && isFailureScreenshotByMetadata(screenshot, screenshotFilePath)
}

function getAttemptScreenshots (cypressTest, attemptIndex) {
  if (!Array.isArray(cypressTest.attempts)) {
    return []
  }
  const attempt = cypressTest.attempts[attemptIndex]
  if (!Array.isArray(attempt?.screenshots)) {
    return []
  }
  return attempt.screenshots.filter(isFailureScreenshot)
}

function isScreenshotForTestAttempt (screenshot, titleParts, attemptIndex) {
  const screenshotFilePath = getScreenshotFilePath(screenshot)
  if (!screenshotFilePath || !isFailureScreenshot(screenshot)) {
    return false
  }
  for (const titlePart of titleParts) {
    if (!screenshotFilePath.includes(titlePart)) {
      return false
    }
  }
  if (attemptIndex === 0) {
    return !SCREENSHOT_ATTEMPT_RE.test(screenshotFilePath)
  }
  return screenshotFilePath.includes(`(attempt ${attemptIndex + 1})`)
}

function getTestScreenshots (cypressTest, attemptIndex, specScreenshots) {
  const attemptScreenshots = getAttemptScreenshots(cypressTest, attemptIndex)
  if (attemptScreenshots.length > 0) {
    return attemptScreenshots
  }
  if (!Array.isArray(specScreenshots)) {
    return []
  }
  const titleParts = Array.isArray(cypressTest.title) ? cypressTest.title : []
  return specScreenshots.filter(screenshot => isScreenshotForTestAttempt(screenshot, titleParts, attemptIndex))
}

function getSessionStatus (summary, testSuiteStatuses) {
  if (!summary) {
    if (testSuiteStatuses.has('fail')) return 'fail'
    if (testSuiteStatuses.has('skip') && !testSuiteStatuses.has('pass')) return 'skip'
    return 'pass'
  }
  if (summary.status === 'failed' || summary.failures > 0 || summary.totalFailed > 0) {
    return 'fail'
  }
  if ((summary.totalSkipped ?? 0) + (summary.totalPending ?? 0) === summary.totalTests) {
    return 'skip'
  }
  return 'pass'
}

function getCypressVersion (details) {
  if (details?.cypressVersion) {
    return details.cypressVersion
  }
  if (details?.config?.version) {
    return details.config.version
  }
  return ''
}

function warnDeprecatedCypressVersion (version) {
  if (DD_MAJOR >= 6 || hasWarnedDeprecatedCypressVersion || !version || !satisfies(version, '<12.0.0')) {
    return
  }

  hasWarnedDeprecatedCypressVersion = true
  // console.warn does not seem to work reliably in Cypress, so use console.log instead.
  // eslint-disable-next-line no-console
  console.log(
    'WARNING: dd-trace support for Cypress<12.0.0 is deprecated' +
    ' and will not be supported in dd-trace v6. Please upgrade Cypress to >=12.0.0.'
  )
}

function getRootDir (details) {
  if (details?.config) {
    return details.config.projectRoot || details.config.repoRoot || process.cwd()
  }
  return process.cwd()
}

function getCypressCommand (details) {
  if (!details) {
    return TEST_FRAMEWORK_NAME
  }
  return `${TEST_FRAMEWORK_NAME} ${details.specPattern || ''}`
}

function getIsTestIsolationEnabled (cypressConfig) {
  if (!cypressConfig) {
    // If we can't read testIsolation config parameter, we default to allowing retries
    return true
  }
  return cypressConfig.testIsolation === undefined ? true : cypressConfig.testIsolation
}

function getLibraryConfiguration (tracer, testConfiguration) {
  return new Promise(resolve => {
    if (!tracer._tracer._exporter?.getLibraryConfiguration) {
      return resolve({ err: new Error('Test Optimization was not initialized correctly') })
    }

    tracer._tracer._exporter.getLibraryConfiguration(testConfiguration, (err, libraryConfig) => {
      resolve({ err, libraryConfig })
    })
  })
}

function getSkippableTests (tracer, testConfiguration) {
  return new Promise(resolve => {
    if (!tracer._tracer._exporter?.getSkippableSuites) {
      return resolve({ err: new Error('Test Optimization was not initialized correctly') })
    }
    tracer._tracer._exporter.getSkippableSuites(
      testConfiguration,
      (err, skippableTests, correlationId, skippableTestsCoverage) => {
        resolve({
          err,
          skippableTests,
          correlationId,
          skippableTestsCoverage,
        })
      }
    )
  })
}

/**
 * @param {{ suite: string, name: string }[] | undefined} tests
 * @returns {Map<string, Set<string>> | undefined}
 */
function indexSkippableTests (tests) {
  if (!tests?.length) return

  const bySuite = new Map()
  for (const { suite, name } of tests) {
    let names = bySuite.get(suite)
    if (!names) {
      names = new Set()
      bySuite.set(suite, names)
    }
    names.add(name)
  }
  return bySuite
}

function getKnownTests (tracer, testConfiguration) {
  return new Promise(resolve => {
    if (!tracer._tracer._exporter?.getKnownTests) {
      return resolve({ err: new Error('Test Optimization was not initialized correctly') })
    }
    tracer._tracer._exporter.getKnownTests(testConfiguration, (err, knownTests) => {
      resolve({
        err,
        knownTests,
      })
    })
  })
}

function getTestManagementTests (tracer, testConfiguration) {
  return new Promise(resolve => {
    if (!tracer._tracer._exporter?.getTestManagementTests) {
      return resolve({ err: new Error('Test Optimization was not initialized correctly') })
    }
    const configuration = { ...testConfiguration, testManagementModule: TEST_FRAMEWORK_NAME }
    tracer._tracer._exporter.getTestManagementTests(configuration, (err, testManagementTests) => {
      resolve({
        err,
        testManagementTests,
      })
    })
  })
}

function getSuiteStatus (suiteStats) {
  if (!suiteStats) {
    return 'skip'
  }
  if (suiteStats.failures !== undefined && suiteStats.failures > 0) {
    return 'fail'
  }
  if (suiteStats.tests !== undefined &&
    suiteStats.tests === (suiteStats.pending ?? 0) + (suiteStats.skipped ?? 0)) {
    return 'skip'
  }
  return 'pass'
}

function isCypressHookFailure (cypressTest) {
  // Duplicate titles can leave the aggregate state passed even when the final attempt has a hook failure.
  const lastAttempt = cypressTest.attempts?.at(-1)
  return (cypressTest.state === 'failed' || lastAttempt?.state === 'failed') &&
    /\bhook\b/.test(String(cypressTest.displayError || ''))
}

const FINAL_STATUS_RETRY_KIND = {
  none: 'none',
  atr: 'atr',
  efd: 'efd',
  atf: 'atf',
}

function getFinalStatusRetryKind ({
  finishedTest,
  finishedTestAttempts,
  flakyTestRetriesCount,
  isDynamicAtrEnabled,
}) {
  // Infer retry kind from the executions we actually saw so ATR enabled with
  // a retry count of 0 is still treated as a single final execution.
  if (finishedTest.isAttemptToFix) {
    return FINAL_STATUS_RETRY_KIND.atf
  }

  if (finishedTestAttempts.some(testAttempt => testAttempt.isEfdRetry)) {
    return FINAL_STATUS_RETRY_KIND.efd
  }

  if (!finishedTest.noAutoRetry && finishedTestAttempts.length > 1 &&
    (isDynamicAtrEnabled || flakyTestRetriesCount > 0)) {
    return FINAL_STATUS_RETRY_KIND.atr
  }

  return FINAL_STATUS_RETRY_KIND.none
}

function getFinalStatus ({
  status,
  retryKind,
  hasFailedAllAttempts,
  hasPassedAllAtfRetries,
  isQuarantined,
  isDisabled,
}) {
  // If the test is quarantined or disabled, its final status is skip unless attempt-to-fix takes precedence.
  if (status === 'skip' || (retryKind !== FINAL_STATUS_RETRY_KIND.atf && (isQuarantined || isDisabled))) {
    return 'skip'
  }

  switch (retryKind) {
    case FINAL_STATUS_RETRY_KIND.atr:
    case FINAL_STATUS_RETRY_KIND.efd:
      // These modes report the aggregate result across attempts.
      return hasFailedAllAttempts ? 'fail' : 'pass'
    case FINAL_STATUS_RETRY_KIND.atf:
      // Attempt-to-fix only passes if every execution passed.
      return hasPassedAllAtfRetries ? 'pass' : 'fail'
    default:
      return status
  }
}

/**
 * Copies retry configuration without sharing nested experimental options with user code.
 *
 * @template T
 * @param {T} retries
 * @returns {T}
 */
function copyCypressRetries (retries) {
  // Cypress 6 supports Node.js 12, which does not provide structuredClone.
  // eslint-disable-next-line unicorn/prefer-structured-clone
  return retries !== null && typeof retries === 'object' ? JSON.parse(JSON.stringify(retries)) : retries
}

// Cypress treats omitted/undefined object fields as defaults, while null replaces them.
function mergeNativeRetries (baseline, supplied) {
  if (supplied === undefined) return copyCypressRetries(baseline)
  if (!supplied || typeof supplied !== 'object') return supplied
  const result = baseline && typeof baseline === 'object' ? copyCypressRetries(baseline) : {}
  for (const key of Object.keys(supplied)) result[key] = mergeNativeRetries(result[key], supplied[key])
  return result
}

function updateNativeRetries (native, baseline, supplied, path) {
  if (!path.length) return mergeNativeRetries(baseline, supplied)
  if (typeof native === 'number') native = { runMode: native, openMode: native }
  if (typeof baseline === 'number') baseline = { runMode: baseline, openMode: baseline }
  const [key, ...rest] = path
  const result = native && typeof native === 'object' ? copyCypressRetries(native) : {}
  result[key] = updateNativeRetries(result[key], baseline && baseline[key], supplied && supplied[key], rest)
  return result
}

function reconcileNativeRetries (native, baseline, configured, actual) {
  if (isDeepStrictEqual(configured, actual)) return native
  if (!actual || typeof actual !== 'object' || !configured || typeof configured !== 'object') {
    return mergeNativeRetries(baseline, actual)
  }
  if (typeof native === 'number') native = { runMode: native, openMode: native }
  if (typeof baseline === 'number') baseline = { runMode: baseline, openMode: baseline }
  const result = native && typeof native === 'object' ? copyCypressRetries(native) : {}
  for (const key of Object.keys(actual)) {
    if (!isDeepStrictEqual(configured[key], actual[key])) {
      result[key] = reconcileNativeRetries(result[key], baseline && baseline[key], configured[key], actual[key])
    }
  }
  for (const key of Object.keys(configured)) {
    // Cypress 6's plugin process uses Node 12, which predates Object.hasOwn.
    // eslint-disable-next-line prefer-object-has-own
    if (!Object.prototype.hasOwnProperty.call(actual, key)) {
      result[key] = copyCypressRetries(baseline && baseline[key])
    }
  }
  return result
}

class CypressPlugin {
  #pendingTestSuiteSpans = new Map()
  // Cypress 16.3.0+ runs every after:spec handler, including user handlers that forward to the
  // legacy helper after the plugin's own handler, so each spec execution is finalized once.
  #specFinalizations = new WeakMap()
  // Cypress 16.3.0+ also runs user after:screenshot handlers after the plugin's, so a renamed screenshot
  // reaches after:spec under a new path. Its capture time still identifies the uploaded screenshot.
  #uploadedScreenshotCaptures = new Set()

  _isInit = false
  testEnvironmentMetadata = getTestEnvironmentMetadata(TEST_FRAMEWORK_NAME)

  finishedTestsByFile = {}
  hasTestsReported = false
  testSuiteStatuses = new Set()
  testStatuses = {}
  hasLibraryConfiguration = false
  isItrEnabled = false
  isTestsSkipped = false
  isSuitesSkippingEnabled = false
  isCodeCoverageEnabled = false
  isCoverageReportUploadEnabled = false
  isFlakyTestRetriesEnabled = false
  flakyTestRetriesCount = 0
  isDynamicAtrEnabled = false
  dynamicAtrBuckets = undefined
  dynamicAtrRetryCountByTest = new Map()
  isEarlyFlakeDetectionEnabled = false
  isEarlyFlakeDetectionFaulty = false
  isKnownTestsEnabled = false
  earlyFlakeDetectionRetryPolicy = EMPTY_EFD_RETRY_POLICY
  efdRetryCountByTest = {}
  efdSlowAbortedTests = {}
  earlyFlakeDetectionFaultyThreshold = 0
  #skippableTestsBySuite
  skippedTests = []
  skippedTestIds = new Set()
  skippableTestsCoverage
  testSessionCoverageMap = createCoverageMap()
  hasForcedToRunSuites = false
  hasUnskippableSuites = false
  #unskippableSuites = new Set()
  testAnnotationsBySuite = new Map()
  knownTests = []
  isTestManagementTestsEnabled = false
  testManagementAttemptToFixRetries = 0
  isImpactedTestsEnabled = false
  modifiedFiles = []
  newTestsWithDynamicNames = new Set()
  attemptToFixExecutions = new Map()
  loggedAttemptToFixTests = new Set()
  uploadedScreenshotPaths = new Set()
  uploadedVideoPaths = new Set()
  pendingVideoUploads = []
  screenshotUploadPromisesByTraceId = new Map()
  screenshotUploadAbortControllers = new Set()
  afterScreenshotHandler = undefined
  lastFinishedTest = null
  pendingScreenshotUploads = []

  constructor () {
    const {
      [GIT_REPOSITORY_URL]: repositoryUrl,
      [GIT_COMMIT_SHA]: sha,
      [OS_VERSION]: osVersion,
      [OS_PLATFORM]: osPlatform,
      [OS_ARCHITECTURE]: osArchitecture,
      [RUNTIME_NAME]: runtimeName,
      [RUNTIME_VERSION]: runtimeVersion,
      [GIT_BRANCH]: branch,
      [CI_PROVIDER_NAME]: ciProviderName,
      [GIT_CHECKOUT_ROOT]: gitRoot,
      [GIT_CHECKOUT_IS_CUSTOM]: isCustomCheckout,
      [GIT_COMMIT_MESSAGE]: commitMessage,
      [GIT_TAG]: tag,
      [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: pullRequestBaseSha,
      [GIT_COMMIT_HEAD_SHA]: commitHeadSha,
      [GIT_COMMIT_HEAD_MESSAGE]: commitHeadMessage,
    } = this.testEnvironmentMetadata

    this.repositoryRoot = gitRoot || getRepositoryRoot() || process.cwd()
    this.ciProviderName = ciProviderName
    this.codeOwnersEntries = getCodeOwnersFileEntries(this.repositoryRoot)

    this.testConfiguration = {
      repositoryUrl,
      // The `git.commit.sha` tag reports malformed values as provided, but they must not select backend data.
      sha: validateGitCommitSha(sha) ? sha : undefined,
      gitRoot: this.repositoryRoot,
      osVersion,
      osPlatform,
      osArchitecture,
      runtimeName,
      runtimeVersion,
      branch,
      testLevel: 'test',
      commitMessage,
      tag,
      pullRequestBaseSha,
      // Only an explicit PR head can override the selected commit in a custom checkout.
      commitHeadSha: isCustomCheckout === 'true'
        ? getUserProviderGitMetadata()[GIT_COMMIT_HEAD_SHA]
        : commitHeadSha,
      commitHeadMessage: isCustomCheckout === 'true' ? undefined : commitHeadMessage,
    }
  }

  /**
   * Resets state that is scoped to a single Cypress run so the singleton plugin
   * can be reused safely across multiple programmatic cypress.run() calls.
   *
   */
  resetRunState () {
    this.#pendingTestSuiteSpans.clear()
    this._isInit = false
    this.finishedTestsByFile = {}
    this.resolvedCypressRetries = undefined
    this.hasTestsReported = false
    this.testSuiteStatuses = new Set()
    this.testStatuses = {}
    this.hasLibraryConfiguration = false
    this.isItrEnabled = false
    this.isTestsSkipped = false
    this.isSuitesSkippingEnabled = false
    this.isCodeCoverageEnabled = false
    this.isCoverageReportUploadEnabled = false
    this.isFlakyTestRetriesEnabled = false
    this.flakyTestRetriesCount = 0
    this.isDynamicAtrEnabled = false
    this.dynamicAtrBuckets = undefined
    this.dynamicAtrRetryCountByTest = new Map()
    this.isEarlyFlakeDetectionEnabled = false
    this.isEarlyFlakeDetectionFaulty = false
    this.isKnownTestsEnabled = false
    this.earlyFlakeDetectionRetryPolicy = EMPTY_EFD_RETRY_POLICY
    this.efdRetryCountByTest = {}
    this.efdSlowAbortedTests = {}
    this.earlyFlakeDetectionFaultyThreshold = 0
    this.#skippableTestsBySuite = undefined
    this.skippedTests = []
    this.skippedTestIds = new Set()
    this.skippableTestsCoverage = undefined
    this.testSessionCoverageMap = createCoverageMap()
    this.hasForcedToRunSuites = false
    this.hasUnskippableSuites = false
    this.#unskippableSuites.clear()
    this.knownTests = []
    this.knownTestsByTestSuite = undefined
    this.isTestManagementTestsEnabled = false
    this.testManagementAttemptToFixRetries = 0
    this.testManagementTests = undefined
    this.testAnnotationsBySuite = new Map()
    this.isImpactedTestsEnabled = false
    this.modifiedFiles = []
    this.attemptToFixExecutions = new Map()
    this.loggedAttemptToFixTests = new Set()
    this.uploadedScreenshotPaths = new Set()
    this.#uploadedScreenshotCaptures = new Set()
    this.uploadedVideoPaths = new Set()
    this.pendingVideoUploads = []
    this.screenshotUploadPromisesByTraceId = new Map()
    this.screenshotUploadAbortControllers = new Set()
    this.lastFinishedTest = null
    this.pendingScreenshotUploads = []
    this.activeTestSpan = null
    this.testSuiteSpan = null
    this.testModuleSpan = null
    this.testSessionSpan = null
    this.command = undefined
    this.frameworkVersion = undefined
    this.rootDir = undefined
    this.itrCorrelationId = undefined
    this.isTestIsolationEnabled = undefined
    this.rumFlushWaitMillis = undefined
    this._pendingRequestErrorTags = []
    this.libraryConfigurationPromise = undefined
    this._timeOrigin = 0
    this._perfOrigin = 0
  }

  /**
   * Returns a stable after:screenshot handler so auto-instrumentation can recognize
   * the handler registered by the manual plugin and avoid treating it as a user hook.
   *
   * @returns {Function} Datadog after:screenshot handler
   */
  getAfterScreenshotHandler () {
    if (!this.afterScreenshotHandler) {
      this.afterScreenshotHandler = this.afterScreenshot.bind(this)
    }
    return this.afterScreenshotHandler
  }

  /**
   * Tracks a screenshot upload by its owning test trace id so the test event can be tagged
   * before the span is finished.
   *
   * @param {string} traceId - Test trace id used for the upload
   * @param {Promise<string|undefined>} uploadPromise - Promise resolving to the upload outcome
   */
  addScreenshotUploadPromise (traceId, uploadPromise) {
    const uploadPromises = this.screenshotUploadPromisesByTraceId.get(traceId)
    if (uploadPromises) {
      uploadPromises.push(uploadPromise)
    } else {
      this.screenshotUploadPromisesByTraceId.set(traceId, [uploadPromise])
    }
  }

  /**
   * Returns the aggregate upload outcome for all screenshots associated with a test trace id.
   *
   * @param {string} traceId - Test trace id used for the upload
   * @returns {Promise<string|undefined>|undefined} Promise resolving to the aggregate upload outcome
   */
  getScreenshotUploadResultPromise (traceId) {
    const uploadPromises = this.screenshotUploadPromisesByTraceId.get(traceId)
    if (!uploadPromises?.length) {
      return
    }
    return Promise.all(uploadPromises).then(getScreenshotUploadResult)
  }

  /**
   * Cancels screenshot work that must not outlive an errored after:spec finalization boundary.
   *
   * @param {Error} error - Error that triggered finalization
   */
  abortPendingScreenshotUploads (error) {
    for (const controller of this.screenshotUploadAbortControllers) controller.abort(error)
    this.screenshotUploadAbortControllers.clear()
    this.screenshotUploadPromisesByTraceId.clear()
    this.pendingScreenshotUploads = []
  }

  /**
   * Returns the current time in the same coordinate system used by span
   * start/finish. Captured at session span creation so it shares the same
   * epoch as the trace without reaching into span internals.
   *
   */
  _now () {
    return this._timeOrigin + performance.now() - this._perfOrigin
  }

  /**
   * Returns the directory used to normalize coverage file names.
   *
   */
  getCoverageRootDir () {
    return this.repositoryRoot || this.rootDir || process.cwd()
  }

  /**
   * Returns whether skipped test coverage should be backfilled into the session coverage map.
   *
   */
  shouldBackfillSkippedCoverage () {
    return this.isItrEnabled &&
      this.isCoverageReportUploadEnabled &&
      this.isTestsSkipped &&
      this.skippableTestsCoverage !== undefined
  }

  /**
   * Adds a test's Istanbul coverage to the aggregated session coverage map.
   *
   * @param {object} coverage
   */
  addTestSessionCoverage (coverage) {
    mergeCoverage(coverage, this.testSessionCoverageMap)
  }

  /**
   * Applies backend skipped-test coverage to the aggregated session coverage map.
   *
   */
  applySkippedCoverageToTestSessionCoverage () {
    if (!this.shouldBackfillSkippedCoverage()) {
      return false
    }

    return applySkippedCoverageToCoverage(
      this.testSessionCoverageMap,
      this.skippableTestsCoverage,
      this.getCoverageRootDir()
    )
  }

  /**
   * Calculates the total session code coverage percentage when product rules allow reporting it.
   *
   * @param {boolean} hasBackfilledCoverage
   * @returns {number | undefined}
   */
  getTestCodeCoverageLinesTotal (hasBackfilledCoverage) {
    if (!this.testSessionCoverageMap.files().length || (this.isTestsSkipped && !hasBackfilledCoverage)) {
      return
    }

    return getTestCoverageLinesPercentage(this.testSessionCoverageMap, undefined, this.getCoverageRootDir())
  }

  /**
   * Returns repository-relative executable-line coverage files for the test session.
   *
   * @returns {Array<{ filename: string, bitmap: Buffer }>}
   */
  getTestSessionCoverageFiles () {
    return getRelativeCoverageFiles(
      getExecutableFilesFromCoverage(this.testSessionCoverageMap),
      this.getCoverageRootDir()
    )
  }

  /**
   * Uploads executable-line coverage for the test session when backend configuration enables it.
   *
   */
  reportTestSessionCoverage () {
    const exporter = this.tracer._tracer._exporter
    if (
      !this.testSessionSpan ||
      !this.isCoverageReportUploadEnabled ||
      !exporter?.exportCoverage
    ) {
      return
    }

    const files = this.getTestSessionCoverageFiles()
    if (!files.length) {
      return
    }

    exporter.exportCoverage({
      sessionId: this.testSessionSpan.context()._traceId,
      files,
    })
  }

  /**
   * Warns when screenshot upload is enabled but Cypress cannot produce or send the screenshots.
   *
   * @param {object} cypressConfig - Cypress resolved config
   * @param {object} tracer - dd-trace proxy tracer
   * @param {object} testOptimizationConfig - Test Optimization config
   */
  warnIfMisconfiguredTestFailureScreenshots (cypressConfig, tracer, testOptimizationConfig) {
    if (!testOptimizationConfig.DD_TEST_FAILURE_SCREENSHOTS_ENABLED) {
      return
    }

    if (cypressConfig.screenshotOnRunFailure === false) {
      log.warn(
        '%s %s',
        'DD_TEST_FAILURE_SCREENSHOTS_ENABLED is true, but Cypress screenshotOnRunFailure is false.',
        'Datadog cannot upload failure screenshots unless Cypress is configured to capture them.'
      )
      return
    }

    if (!tracer?._tracer?._exporter?.canUploadTestScreenshots?.()) {
      log.warn(
        '%s %s',
        'DD_TEST_FAILURE_SCREENSHOTS_ENABLED is true, but Cypress failure screenshot upload is only supported',
        'in agentless mode.'
      )
    }
  }

  /**
   * Warns when video upload is enabled but Cypress cannot produce or send videos.
   *
   * @param {object} cypressConfig - Cypress resolved config
   * @param {object} tracer - dd-trace proxy tracer
   * @param {object} testOptimizationConfig - Test Optimization config
   */
  warnIfMisconfiguredTestFailureVideos (cypressConfig, tracer, testOptimizationConfig) {
    if (!testOptimizationConfig.DD_TEST_FAILURE_VIDEOS_ENABLED) return

    if (cypressConfig.video === false) {
      log.warn(
        '%s %s',
        'DD_TEST_FAILURE_VIDEOS_ENABLED is true, but Cypress video capture is disabled.',
        'Datadog cannot upload failure videos unless Cypress is configured to record videos.'
      )
      return
    }

    if (!tracer?._tracer?._exporter?.canUploadTestVideos?.()) {
      log.warn(
        '%s %s',
        'DD_TEST_FAILURE_VIDEOS_ENABLED is true, but Cypress failure video upload is not supported',
        'by the active Test Optimization transport.'
      )
    }
  }

  // Init function returns a promise that resolves with the Cypress configuration
  // Depending on the received configuration, the Cypress configuration can be modified:
  // for example, to enable retries for failed tests.
  init (tracer, cypressConfig) {
    this.retryConfigObserver?.stop()
    this.retryConfigObserver = undefined
    this.stopSetupHandoff?.()
    this.stopSetupHandoff = undefined
    const isReusedConfig = this.cypressConfig === cypressConfig && this.hasOriginalCypressRetries
    const retryDescriptor = Object.getOwnPropertyDescriptor(cypressConfig, 'retries')
    if (retryDescriptor && !retryDescriptor.writable && !retryDescriptor.set) {
      // Setup may make the retry root read-only before initial or repeated use.
      // Work on a private copy without changing the external retry descriptor.
      cypressConfig = { ...cypressConfig }
    }
    if (isReusedConfig) {
      cypressConfig.retries = copyCypressRetries(this.originalCypressRetries)
    } else {
      this.originalCypressRetries = copyCypressRetries(cypressConfig.retries)
      this.hasOriginalCypressRetries = true
    }
    this.nativeCypressRetriesBaseline = copyCypressRetries(cypressConfig.retries)
    this.resetRunState()
    this._isInit = true
    this.tracer = tracer
    this.cypressConfig = cypressConfig
    warnDeprecatedCypressVersion(cypressConfig.version)

    this.isTestIsolationEnabled = getIsTestIsolationEnabled(cypressConfig)

    const testOptimizationConfig = getConfig().testOptimization
    this.rumFlushWaitMillis = testOptimizationConfig.DD_CIVISIBILITY_RUM_FLUSH_WAIT_MILLIS
    if (getValueFromEnvSources('DD_TEST_FAILURE_SCREENSHOTS_ENABLED', true) === true) {
      cypressConfig.screenshotOnRunFailure = true
    }
    if (getValueFromEnvSources('DD_TEST_FAILURE_VIDEOS_ENABLED', true) === true) {
      cypressConfig.video = true
    }
    this.warnIfMisconfiguredTestFailureScreenshots(cypressConfig, tracer, testOptimizationConfig)
    this.warnIfMisconfiguredTestFailureVideos(cypressConfig, tracer, testOptimizationConfig)

    if (!this.isTestIsolationEnabled) {
      log.warn('Test isolation is disabled, retries will not be enabled')
    }

    // we have to do it here because the tracer is not initialized in the constructor
    this.testEnvironmentMetadata[DD_TEST_IS_USER_PROVIDED_SERVICE] =
      tracer._tracer._config.isServiceUserProvided ? 'true' : 'false'

    this._pendingRequestErrorTags = []
    const handoff = { seen: false, hasReply: false, retries: undefined }
    const stopSetupHandoff = observeSetupHandoff((returnedConfig, event) => {
      handoff.seen = true
      if (event === 'setupTestingType:reply') {
        handoff.hasReply = true
        const retryProperty = returnedConfig && Object.getOwnPropertyDescriptor(returnedConfig, 'retries')
        handoff.retries = mergeNativeRetries(
          this.nativeCypressRetriesBaseline, retryProperty?.enumerable ? returnedConfig.retries : undefined
        )
      }
    })
    this.stopSetupHandoff = stopSetupHandoff
    this.libraryConfigurationPromise = getLibraryConfiguration(this.tracer, this.testConfiguration)
      .then((libraryConfigurationResponse) => {
        stopSetupHandoff()
        if (this.stopSetupHandoff === stopSetupHandoff) this.stopSetupHandoff = undefined
        if (handoff.hasReply) {
          // Keep the serialized retry snapshot independent of later child-local writes.
          const properties = Object.getOwnPropertyDescriptors(this.cypressConfig)
          for (const key of Reflect.ownKeys(properties)) {
            const property = properties[key]
            property.configurable = true
            if ('value' in property) property.writable = true
          }
          properties.retries = {
            value: copyCypressRetries(handoff.retries), enumerable: true, configurable: true, writable: true,
          }
          this.cypressConfig = Object.defineProperties({}, properties)
        }
        // Manual setup can make retries read-only while settings are pending.
        // Keep later SDK writes private without changing the user's retry descriptor.
        const pendingRetryDescriptor = Object.getOwnPropertyDescriptor(this.cypressConfig, 'retries')
        if (pendingRetryDescriptor && !pendingRetryDescriptor.writable && !pendingRetryDescriptor.set) {
          this.cypressConfig = { ...this.cypressConfig }
        }
        // Setup can change native retries while backend settings are resolving.
        // Capture them before the first SDK retry write, including on settings errors.
        this.cypressConfig.retries = mergeNativeRetries(
          this.nativeCypressRetriesBaseline, this.cypressConfig.retries
        )
        this.originalCypressRetries = copyCypressRetries(this.cypressConfig.retries)
        if (libraryConfigurationResponse.err) {
          log.error('Cypress plugin library config response error', libraryConfigurationResponse.err)
          this._pendingRequestErrorTags.push({
            tag: DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
            value: 'true',
          })
        } else {
          this.hasLibraryConfiguration = true
          const {
            libraryConfig: {
              isItrEnabled,
              isSuitesSkippingEnabled,
              isCodeCoverageEnabled,
              isCoverageReportUploadEnabled,
              isEarlyFlakeDetectionEnabled,
              earlyFlakeDetectionRetryPolicy,
              earlyFlakeDetectionFaultyThreshold,
              isFlakyTestRetriesEnabled,
              flakyTestRetriesCount,
              isDynamicAtrEnabled,
              dynamicAtrBuckets,
              isKnownTestsEnabled,
              isTestManagementEnabled,
              testManagementAttemptToFixRetries,
              isImpactedTestsEnabled,
            },
          } = libraryConfigurationResponse
          this.isItrEnabled = isItrEnabled
          this.isSuitesSkippingEnabled = isSuitesSkippingEnabled
          this.isCodeCoverageEnabled = isCodeCoverageEnabled
          this.isCoverageReportUploadEnabled = isCoverageReportUploadEnabled
          this.isEarlyFlakeDetectionEnabled = isEarlyFlakeDetectionEnabled
          this.earlyFlakeDetectionRetryPolicy = earlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY
          this.earlyFlakeDetectionFaultyThreshold = earlyFlakeDetectionFaultyThreshold
          this.isKnownTestsEnabled = isKnownTestsEnabled
          if (isFlakyTestRetriesEnabled && this.isTestIsolationEnabled) {
            this.isFlakyTestRetriesEnabled = true
            this.flakyTestRetriesCount = flakyTestRetriesCount ?? 0
            this.isDynamicAtrEnabled = isDynamicAtrEnabled ?? false
            this.dynamicAtrBuckets = dynamicAtrBuckets
            if (typeof this.cypressConfig.retries === 'number') {
              this.cypressConfig.retries = {
                openMode: this.cypressConfig.retries,
                runMode: this.cypressConfig.retries,
              }
            }
            // Dynamic ATR starts at the maximum budget, then narrows each test
            // after its initial duration is known.
            const retryCount = this.isDynamicAtrEnabled
              ? Math.max(
                1,
                this.dynamicAtrBuckets
                  ? Math.max(...this.dynamicAtrBuckets)
                  : this.earlyFlakeDetectionRetryPolicy.schedulingRetryCount
              )
              : this.flakyTestRetriesCount
            if (this.cypressConfig.retries.experimentalStrategy) {
              if (this.cypressConfig.isTextTerminal !== false) {
                if (this.cypressConfig.retries.runMode === true) {
                  // Keep an active native strategy and its budget floor.
                  this.cypressConfig.retries.experimentalOptions = {
                    ...this.cypressConfig.retries.experimentalOptions,
                    maxRetries: Math.max(this.cypressConfig.retries.experimentalOptions?.maxRetries ?? 0, retryCount),
                  }
                } else if (retryCount > 0) {
                  // An inactive experimental strategy must not change ordinary ATR policy.
                  const { openMode, experimentalOptions } = this.cypressConfig.retries
                  this.cypressConfig.retries = {
                    // Explicit nulls prevent Cypress's config merge from retaining inactive options.
                    experimentalStrategy: null,
                    experimentalOptions: null,
                    openMode: openMode === true ? experimentalOptions?.maxRetries ?? 0 : 0,
                    runMode: retryCount,
                  }
                }
              }
            } else {
              this.cypressConfig.retries.runMode = retryCount
            }
          } else {
            this.flakyTestRetriesCount = 0
          }
          this.isTestManagementTestsEnabled = isTestManagementEnabled
          this.testManagementAttemptToFixRetries = testManagementAttemptToFixRetries
          this.isImpactedTestsEnabled = isImpactedTestsEnabled
        }
        this.configuredCypressRetries = copyCypressRetries(this.cypressConfig.retries)
        if (!handoff.seen) {
          this.retryConfigObserver = observeRetryConfig(this.cypressConfig, (retries, path, provenance) => {
            this.originalCypressRetries = copyCypressRetries(provenance.retries)
          }, {
            nativeRetries: copyCypressRetries(this.originalCypressRetries),
            reconcileNative: (native, observed, actual) => reconcileNativeRetries(
              native, this.nativeCypressRetriesBaseline, observed, actual
            ),
            updateNative: (native, retries, path) => updateNativeRetries(
              native, this.nativeCypressRetriesBaseline, retries, path
            ),
          })
        }
        return this.cypressConfig
      })
    return this.libraryConfigurationPromise
  }

  getIsTestModified (testSuiteAbsolutePath) {
    const relativeTestSuitePath = getTestSuitePath(testSuiteAbsolutePath, this.repositoryRoot)
    if (!this.modifiedFiles) {
      return false
    }
    const lines = this.modifiedFiles[relativeTestSuitePath]
    if (!lines) {
      return false
    }
    return lines.length > 0
  }

  getTestSuiteProperties (testSuite) {
    return this.testManagementTests?.cypress?.suites?.[testSuite]?.tests || {}
  }

  getTestProperties (testSuite, testName) {
    const { attempt_to_fix: isAttemptToFix, disabled: isDisabled, quarantined: isQuarantined } =
      this.getTestSuiteProperties(testSuite)?.[testName]?.properties || {}

    return { isAttemptToFix, isDisabled, isQuarantined }
  }

  /**
   * Stores the selected EFD retry count for a test after its first execution duration is known.
   *
   * @param {string} testSuite
   * @param {string} testName
   * @param {number | undefined} duration
   */
  setEfdRetryCountForTest (testSuite, testName, duration) {
    if (!this.efdRetryCountByTest[testSuite]) {
      this.efdRetryCountByTest[testSuite] = {}
    }
    const retryCount = getEfdRetryCountForDuration(duration ?? 0, this.earlyFlakeDetectionRetryPolicy)
    this.efdRetryCountByTest[testSuite][testName] = retryCount
    if (retryCount === 0) {
      if (!this.efdSlowAbortedTests[testSuite]) {
        this.efdSlowAbortedTests[testSuite] = {}
      }
      this.efdSlowAbortedTests[testSuite][testName] = true
    }
    return retryCount
  }

  /**
   * Stores the dynamic ATR retry count for a test after its first execution duration is known.
   *
   * @param {string} testSuite
   * @param {string} testId
   * @param {number | undefined} duration
   * @param {number} [nativeRetryFloor]
   */
  setDynamicAtrRetryCountForTest (testSuite, testId, duration, nativeRetryFloor = 0) {
    if (!this.dynamicAtrRetryCountByTest) {
      this.dynamicAtrRetryCountByTest = new Map()
    }
    let retryCountByTestId = this.dynamicAtrRetryCountByTest.get(testSuite)
    if (!retryCountByTestId) {
      retryCountByTestId = new Map()
      this.dynamicAtrRetryCountByTest.set(testSuite, retryCountByTestId)
    }
    const retryCount = Math.max(nativeRetryFloor, getDynamicAtrRetryCount(
      duration ?? 0,
      this.earlyFlakeDetectionRetryPolicy,
      this.dynamicAtrBuckets
    ))
    retryCountByTestId.set(testId, retryCount)
    return retryCount
  }

  /**
   * Returns whether an EFD retry clone is beyond the selected retry count and should be discarded.
   *
   * @param {string} testSuite
   * @param {string} testName
   * @param {number} efdRetryIndex
   */
  shouldSkipEfdRetry (testSuite, testName, efdRetryIndex) {
    const testSuiteRetries = this.efdRetryCountByTest[testSuite]
    return shouldSkipEfdRetry(efdRetryIndex, testSuiteRetries?.[testName])
  }

  /**
   * @param {string} testSuite
   * @param {string} testId
   */
  getDynamicAtrRetryCountForTest (testSuite, testId) {
    return this.dynamicAtrRetryCountByTest.get(testSuite)?.get(testId)
  }

  getTestSuiteSpan ({ testSuite, testSuiteAbsolutePath }) {
    const testSuiteSpanMetadata = {
      ...getTestSuiteCommonTags(this.command, this.frameworkVersion, testSuite, TEST_FRAMEWORK_NAME),
      ...this.getSessionRequestErrorTags(),
      ...this.getSessionItrSkippingEnabledTags(),
    }

    if (this.isItrEnabled) {
      testSuiteSpanMetadata[TEST_ITR_SKIPPING_COUNT] = 0
      testSuiteSpanMetadata[TEST_ITR_TESTS_SKIPPED] = 'false'
    }

    this.ciVisEvent(TELEMETRY_EVENT_CREATED, 'suite')

    if (testSuiteAbsolutePath) {
      const resolvedSuiteAbsolutePath = resolveOriginalSourceFile(testSuiteAbsolutePath) || testSuiteAbsolutePath
      const testSourceFile = getTestSuitePath(resolvedSuiteAbsolutePath, this.repositoryRoot)
      testSuiteSpanMetadata[TEST_SOURCE_FILE] = testSourceFile
      testSuiteSpanMetadata[TEST_SOURCE_START] = 1
      const codeOwners = this.getTestCodeOwners({ testSuite, testSourceFile })
      if (codeOwners) {
        testSuiteSpanMetadata[TEST_CODE_OWNERS] = codeOwners
      }
    }

    const testSuiteSpan = this.tracer.startSpan(`${TEST_FRAMEWORK_NAME}.test_suite`, {
      childOf: this.testModuleSpan,
      tags: {
        [COMPONENT]: TEST_FRAMEWORK_NAME,
        ...this.testEnvironmentMetadata,
        ...testSuiteSpanMetadata,
      },
      integrationName: TEST_FRAMEWORK_NAME,
    })
    this.#pendingTestSuiteSpans.set(testSuite, testSuiteSpan)
    return testSuiteSpan
  }

  getTestSpan ({
    testName, testSuite, isUnskippable, isForcedToRun, testSourceFile, isDisabled, isQuarantined,
    isAttemptToFix, annotations, startTime,
  }) {
    const testSuiteTags = {
      [TEST_MODULE]: TEST_FRAMEWORK_NAME,
    }
    if (this.testSuiteSpan) {
      testSuiteTags[TEST_SUITE_ID] = this.testSuiteSpan.context().toSpanId()
    }
    if (this.testSessionSpan && this.testModuleSpan) {
      testSuiteTags[TEST_SESSION_ID] = this.testSessionSpan.context().toTraceId()
      testSuiteTags[TEST_MODULE_ID] = this.testModuleSpan.context().toSpanId()
      Object.assign(testSuiteTags, this.getSessionRequestErrorTags())
      // If testSuiteSpan couldn't be created, we'll use the testModuleSpan as the parent
      if (!this.testSuiteSpan) {
        testSuiteTags[TEST_SUITE_ID] = this.testModuleSpan.context().toSpanId()
      }
    }

    const childOf = getTestParentSpan(this.tracer)
    const {
      resource,
      ...testSpanMetadata
    } = getTestCommonTags(testName, testSuite, this.cypressConfig.version, TEST_FRAMEWORK_NAME)

    if (testSourceFile) {
      testSpanMetadata[TEST_SOURCE_FILE] = testSourceFile
    }
    Object.assign(testSpanMetadata, this.getSessionItrSkippingEnabledTags())

    const codeOwners = this.getTestCodeOwners({ testSuite, testSourceFile })
    if (codeOwners) {
      testSpanMetadata[TEST_CODE_OWNERS] = codeOwners
    }

    if (isUnskippable) {
      this.hasUnskippableSuites = true
      incrementCountMetric(TELEMETRY_ITR_UNSKIPPABLE, { testLevel: 'suite' })
      testSpanMetadata[TEST_ITR_UNSKIPPABLE] = 'true'
    }

    if (isForcedToRun) {
      this.hasForcedToRunSuites = true
      incrementCountMetric(TELEMETRY_ITR_FORCED_TO_RUN, { testLevel: 'suite' })
      testSpanMetadata[TEST_ITR_FORCED_RUN] = 'true'
    }

    if (annotations && annotations.mustFail) testSpanMetadata[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] = 'true'
    if (annotations && annotations.noAutoRetry) testSpanMetadata[TEST_MANAGEMENT_NO_AUTO_RETRY] = 'true'
    if (isAttemptToFix) testSpanMetadata[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] = 'true'

    if (isDisabled) {
      testSpanMetadata[TEST_MANAGEMENT_IS_DISABLED] = 'true'
    }

    if (isQuarantined) {
      testSpanMetadata[TEST_MANAGEMENT_IS_QUARANTINED] = 'true'
    }

    this.ciVisEvent(TELEMETRY_EVENT_CREATED, 'test', { hasCodeOwners: !!codeOwners })

    return this.tracer.startSpan(`${TEST_FRAMEWORK_NAME}.test`, {
      childOf,
      startTime,
      tags: {
        [COMPONENT]: TEST_FRAMEWORK_NAME,
        [ORIGIN_KEY]: CI_APP_ORIGIN,
        ...testSpanMetadata,
        ...this.testEnvironmentMetadata,
        ...testSuiteTags,
      },
      integrationName: TEST_FRAMEWORK_NAME,
    })
  }

  /**
   * Returns request error tags from the test session span for propagation to test spans.
   * @returns {Record<string, string>}
   */
  getSessionRequestErrorTags () {
    return getSessionRequestErrorTags(this.testSessionSpan)
  }

  /**
   * Returns ITR skipping-enabled tags from the test session span for propagation to child events.
   *
   * @returns {Record<string, string>}
   */
  getSessionItrSkippingEnabledTags () {
    return getSessionItrSkippingEnabledTags(this.testSessionSpan)
  }

  ciVisEvent (name, testLevel, tags = {}) {
    incrementCountMetric(name, {
      testLevel,
      testFramework: 'cypress',
      isUnsupportedCIProvider: !this.ciProviderName,
      ...tags,
    })
  }

  async beforeRun (details) {
    this.retryConfigObserver?.stop()
    // Manual setup can change the developer budget after awaiting init. Capture it
    // before interactive reinitialization can restore the previous native value.
    const finalRetries = copyCypressRetries(details.config?.retries ?? this.cypressConfig?.retries)
    if (!this._isInit && !isDeepStrictEqual(finalRetries, this.configuredCypressRetries)) {
      this.originalCypressRetries = reconcileNativeRetries(
        this.originalCypressRetries, this.nativeCypressRetriesBaseline, this.configuredCypressRetries, finalRetries
      )
    }
    if (this._isInit) {
      // The user may not have returned the promise from the init function.
      await this.libraryConfigurationPromise
    } else {
      // Cypress open reuses the same plugin process for every interactive run.
      await this.init(this.tracer, this.cypressConfig)
    }
    this.retryConfigObserver?.stop()

    if (!isDeepStrictEqual(finalRetries, this.configuredCypressRetries)) {
      this.originalCypressRetries = reconcileNativeRetries(
        this.originalCypressRetries, this.nativeCypressRetriesBaseline, this.configuredCypressRetries, finalRetries
      )
    }

    this.resolvedCypressRetries = finalRetries
    this.command = getCypressCommand(details)
    this.frameworkVersion = getCypressVersion(details)
    this.rootDir = getRootDir(details)

    const getCypressModifiedFiles = () => getModifiedFilesForCheckout({
      testEnvironmentMetadata: this.testEnvironmentMetadata,
      gitRoot: this.repositoryRoot,
      testFramework: TEST_FRAMEWORK_NAME,
      waitForGitHistoryRecovery: this.tracer?._tracer?._exporter?.waitForGitHistoryRecovery
        ? () => this.tracer._tracer._exporter.waitForGitHistoryRecovery()
        : undefined,
      getUserProvidedGitMetadata: getUserProviderGitMetadata,
    }).then(
      modifiedFiles => ({ err: null, modifiedFiles }),
      err => ({ err })
    )

    const {
      knownTestsResponse,
      testManagementTestsResponse,
      skippableSuitesResponse: skippableTestsRequestResponse,
      modifiedFilesResponse,
    } = await getTestOptimizationRequestResults({
      isKnownTestsEnabled: this.isKnownTestsEnabled,
      isTestManagementTestsEnabled: this.isTestManagementTestsEnabled,
      isSuitesSkippingEnabled: this.isSuitesSkippingEnabled,
      isImpactedTestsEnabled: this.isImpactedTestsEnabled,
      getKnownTests: () => getKnownTests(this.tracer, this.testConfiguration),
      getTestManagementTests: () => getTestManagementTests(this.tracer, this.testConfiguration),
      getSkippableSuites: () => getSkippableTests(this.tracer, {
        ...this.testConfiguration,
        isCoverageReportUploadEnabled: this.isCoverageReportUploadEnabled,
      }),
      getModifiedFiles: getCypressModifiedFiles,
    })

    if (this.isKnownTestsEnabled) {
      const currentKnownTestsResponse = knownTestsResponse || await getKnownTests(this.tracer, this.testConfiguration)
      if (currentKnownTestsResponse.err) {
        log.error('Cypress known tests response error', currentKnownTestsResponse.err)
        this._pendingRequestErrorTags.push({ tag: DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS, value: 'true' })
        this.isEarlyFlakeDetectionEnabled = false
        this.isKnownTestsEnabled = false
      } else {
        if (currentKnownTestsResponse.knownTests?.[TEST_FRAMEWORK_NAME]) {
          this.knownTestsByTestSuite = currentKnownTestsResponse.knownTests[TEST_FRAMEWORK_NAME]
        } else {
          this.isEarlyFlakeDetectionEnabled = false
          this.isKnownTestsEnabled = false
        }
      }
    }

    if (this.isKnownTestsEnabled && details.specs) {
      const testSuites = details.specs.map(({ relative }) => relative)
      const isFaulty = getIsFaultyEarlyFlakeDetection(
        testSuites,
        this.knownTestsByTestSuite,
        this.earlyFlakeDetectionFaultyThreshold
      )
      if (isFaulty) {
        log.warn('New test detection is disabled because the number of new test files is too high.')
        this.isEarlyFlakeDetectionEnabled = false
        this.isEarlyFlakeDetectionFaulty = true
        this.isKnownTestsEnabled = false
      }
    }

    if (this.isSuitesSkippingEnabled) {
      const skippableTestsResponse =
        skippableTestsRequestResponse || await getSkippableTests(this.tracer, {
          ...this.testConfiguration,
          isCoverageReportUploadEnabled: this.isCoverageReportUploadEnabled,
        })
      if (skippableTestsResponse.err) {
        log.error('Cypress skippable tests response error', skippableTestsResponse.err)
        this._pendingRequestErrorTags.push({ tag: DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS, value: 'true' })
      } else {
        const { skippableTests, correlationId, skippableTestsCoverage } = skippableTestsResponse
        this.#skippableTestsBySuite = indexSkippableTests(skippableTests)
        this.skippableTestsCoverage = skippableTestsCoverage
        this.itrCorrelationId = correlationId
        incrementCountMetric(TELEMETRY_ITR_SKIPPED, { testLevel: 'test' }, skippableTests?.length ?? 0)
      }
    }

    if (this.isTestManagementTestsEnabled) {
      const currentTestManagementTestsResponse =
        testManagementTestsResponse || await getTestManagementTests(this.tracer, this.testConfiguration)
      if (currentTestManagementTestsResponse.err) {
        log.error('Cypress test management tests response error', currentTestManagementTestsResponse.err)
        this._pendingRequestErrorTags.push({
          tag: DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
          value: 'true',
        })
        this.isTestManagementTestsEnabled = false
      } else {
        this.testManagementTests = currentTestManagementTestsResponse.testManagementTests
      }
    }

    if (this.isImpactedTestsEnabled) {
      const currentModifiedFilesResponse = modifiedFilesResponse || await getCypressModifiedFiles()
      if (currentModifiedFilesResponse.err) {
        log.error(currentModifiedFilesResponse.err)
        this.isImpactedTestsEnabled = false
      } else {
        this.modifiedFiles = currentModifiedFilesResponse.modifiedFiles
      }
    }

    // `details.specs` are test files
    if (details.specs) {
      for (const { absolute, relative } of details.specs) {
        const isUnskippableSuite = isMarkedAsUnskippable({ path: absolute })
        if (isUnskippableSuite) {
          this.#unskippableSuites.add(relative)
        }
      }
    }

    const childOf = getTestParentSpan(this.tracer)

    const testSessionSpanMetadata =
      getTestSessionCommonTags(this.command, this.frameworkVersion, TEST_FRAMEWORK_NAME)
    const testModuleSpanMetadata =
      getTestModuleCommonTags(this.command, this.frameworkVersion, TEST_FRAMEWORK_NAME)

    if (this.isEarlyFlakeDetectionEnabled) {
      testSessionSpanMetadata[TEST_EARLY_FLAKE_ENABLED] = 'true'
    }
    if (this.isEarlyFlakeDetectionFaulty) {
      testSessionSpanMetadata[TEST_EARLY_FLAKE_ABORT_REASON] = 'faulty'
    }

    const trimmedCommand = DD_MAJOR < 6 ? this.command : 'cypress run'

    const testSessionName = getTestSessionName(
      this.tracer._tracer._config,
      trimmedCommand,
      this.testEnvironmentMetadata
    )

    if (this.tracer._tracer._exporter?.addMetadataTags) {
      const metadataTags = {
        [TEST_LEVELS_METADATA]: {
          [TEST_COMMAND]: this.command,
          [TEST_SESSION_NAME]: testSessionName,
          ...getTestLevelsMetadataTags(this.testEnvironmentMetadata),
        },
      }
      const libraryCapabilitiesTags = getLibraryCapabilitiesTags(this.constructor.id, this.frameworkVersion)
      metadataTags.test = {
        ...libraryCapabilitiesTags,
      }

      this.tracer._tracer._exporter.addMetadataTags(metadataTags)
    }

    // Capture time references that match what startSpan records internally
    // (trace.startTime = Date.now(), trace.ticks = performance.now()).
    // This lets _now() produce values in the same coordinate system as
    // span._startTime without accessing span internals.
    this._timeOrigin = dateNow()
    this._perfOrigin = performance.now()

    this.testSessionSpan = this.tracer.startSpan(`${TEST_FRAMEWORK_NAME}.test_session`, {
      childOf,
      tags: {
        [COMPONENT]: TEST_FRAMEWORK_NAME,
        ...this.testEnvironmentMetadata,
        ...testSessionSpanMetadata,
      },
      integrationName: TEST_FRAMEWORK_NAME,
    })
    for (const { tag, value } of this._pendingRequestErrorTags) {
      this.testSessionSpan.setTag(tag, value)
    }
    this._pendingRequestErrorTags = []
    this.ciVisEvent(TELEMETRY_EVENT_CREATED, 'session')

    const sessionRequestErrorTags = getSessionRequestErrorTags(this.testSessionSpan)
    this.testModuleSpan = this.tracer.startSpan(`${TEST_FRAMEWORK_NAME}.test_module`, {
      childOf: this.testSessionSpan,
      tags: {
        [COMPONENT]: TEST_FRAMEWORK_NAME,
        ...this.testEnvironmentMetadata,
        ...testModuleSpanMetadata,
        ...sessionRequestErrorTags,
      },
      integrationName: TEST_FRAMEWORK_NAME,
    })
    if (this.hasLibraryConfiguration) {
      const skippingEnabled = this.isSuitesSkippingEnabled ? 'true' : 'false'
      this.testSessionSpan.setTag(TEST_ITR_SKIPPING_ENABLED, skippingEnabled)
      this.testModuleSpan.setTag(TEST_ITR_SKIPPING_ENABLED, skippingEnabled)
    }
    this.ciVisEvent(TELEMETRY_EVENT_CREATED, 'module')

    return details
  }

  afterRun (suiteStats, error) {
    const pendingFinalizations = []
    // Late manual initialization cannot intercept a later replacement of after:spec.
    // Run results let us finalize the suites whose browser hooks already created spans.
    if (this._isInit && suiteStats?.runs) {
      for (const result of suiteStats.runs) {
        const testSuiteSpan = this.#pendingTestSuiteSpans.get(result.spec?.relative)
        if (!testSuiteSpan) continue
        this.testSuiteSpan = testSuiteSpan
        const endedAt = Date.parse(result.stats?.endedAt)
        const finalization = this.afterSpec(result.spec, result, undefined,
          Number.isFinite(endedAt) ? endedAt : undefined)
        if (finalization) pendingFinalizations.push(finalization)
      }
    }
    const hasPendingVideoSpans = this.pendingVideoUploads.length > 0
    const videoUploadsPromise = this.uploadPendingTestSuiteVideos()
    if (!this._isInit) {
      log.warn('Attemping to call afterRun without initializating the plugin first')
      if (videoUploadsPromise) {
        return Promise.all([videoUploadsPromise, this.#flushExporter(false)])
          .then(() => this.#flushExporter(false))
      }
      return
    }
    // Recovered screenshot-only tests must finish before the run closes any remaining trace spans.
    const finalizeRun = () => this.#finalizeRun(suiteStats, error, hasPendingVideoSpans, !videoUploadsPromise)
    const finalizationPromise = pendingFinalizations.length > 0
      ? Promise.all(pendingFinalizations).then(finalizeRun)
      : finalizeRun()
    if (videoUploadsPromise) {
      return Promise.all([videoUploadsPromise, finalizationPromise])
        .then(() => this.#flushExporter(true))
    }
    return finalizationPromise
  }

  /**
   * Finalizes Cypress run state without starting queued video uploads.
   *
   * @param {object|undefined} suiteStats - Cypress run statistics
   * @param {Error|undefined} error - Run finalization error
   * @param {boolean} [hasPendingVideoSpans] - Whether video-owned spans will finish during finalization
   * @param {boolean} [closeRun] - Whether to close the Cypress run and telemetry lifecycle on this flush
   * @returns {Promise<null>}
   */
  #finalizeRun (suiteStats, error, hasPendingVideoSpans = false, closeRun = true) {
    if (this.testSessionSpan && this.testModuleSpan) {
      const testStatus = error ? 'fail' : getSessionStatus(suiteStats, this.testSuiteStatuses)
      const hasNoTests = suiteStats?.totalTests === 0 ||
        (suiteStats?.totalTests === undefined && !this.hasTestsReported)
      const hasBackfilledCoverage = this.applySkippedCoverageToTestSessionCoverage()
      const testCodeCoverageLinesTotal = this.getTestCodeCoverageLinesTotal(hasBackfilledCoverage)

      this.testModuleSpan.setTag(TEST_STATUS, testStatus)
      this.testSessionSpan.setTag(TEST_STATUS, testStatus)
      if (testStatus !== 'fail' && (hasNoTests || testStatus === 'skip')) {
        setExpectedEmptyTestSessionTags(
          this.testSessionSpan,
          this.testModuleSpan,
          hasNoTests ? 'zero_tests' : 'all_tests_skipped'
        )
      }
      if (error) {
        this.testModuleSpan.setTag('error', error)
        this.testSessionSpan.setTag('error', error)
      }

      addIntelligentTestRunnerSpanTags(
        this.testSessionSpan,
        this.testModuleSpan,
        {
          isSuitesSkipped: this.isTestsSkipped,
          isSuitesSkippingEnabled: this.isSuitesSkippingEnabled,
          isCodeCoverageEnabled: this.isCodeCoverageEnabled,
          testCodeCoverageLinesTotal,
          skippingType: 'test',
          skippingCount: this.skippedTests.length,
          hasForcedToRunSuites: this.hasForcedToRunSuites,
          hasUnskippableSuites: this.hasUnskippableSuites,
        }
      )

      this.reportTestSessionCoverage()

      if (this.isTestManagementTestsEnabled) {
        this.testSessionSpan.setTag(TEST_MANAGEMENT_ENABLED, 'true')
      }

      logTestOptimizationSummary({
        attemptToFixExecutions: this.attemptToFixExecutions,
        newTestsWithDynamicNames: this.newTestsWithDynamicNames,
      })

      this.testModuleSpan.finish()
      this.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'module')
      this.testSessionSpan.finish()
      this.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'session')
      incrementCountMetric(TELEMETRY_TEST_SESSION, {
        provider: this.ciProviderName,
        autoInjected: !!getConfig().testOptimization.DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER,
      })

      // Cypress finishes suite videos in after:run, so their spans must remain open until the upload result is known.
      if (!hasPendingVideoSpans) {
        finishAllTraceSpans(this.testSessionSpan)
      }
    }

    return this.#flushExporter(closeRun)
  }

  /**
   * Flushes Test Optimization data after Cypress finalization work.
   *
   * @param {boolean} closeRun - Whether to close the Cypress run and telemetry lifecycle
   * @returns {Promise<null>}
   */
  #flushExporter (closeRun) {
    return new Promise(resolve => {
      const finishAfterRun = () => {
        if (closeRun) {
          this._isInit = false
          appClosingTelemetry()
        }
        resolve(null)
      }

      const exporter = this.tracer._tracer._exporter
      if (!exporter) {
        finishAfterRun()
        return
      }
      if (exporter.flush) {
        exporter.flush(() => {
          finishAfterRun()
        })
      } else if (exporter._writer) {
        exporter._writer.flush(() => {
          finishAfterRun()
        })
      } else {
        finishAfterRun()
      }
    })
  }

  /**
   * Uploads failure screenshots as soon as Cypress creates them.
   *
   * @param {object} details - Cypress screenshot details
   */
  afterScreenshot (details) {
    const lastFailedTestSpan = this.lastFinishedTest?.testStatus === 'fail'
      ? this.lastFinishedTest.testSpan
      : undefined
    const testSpan = this.activeTestSpan || lastFailedTestSpan

    if (!testSpan || !isFailureScreenshotForUpload(details)) {
      return
    }

    const screenshotUploadPromise = this.uploadTestScreenshots({
      screenshots: [details],
      traceId: testSpan.context().toTraceId(),
    })
    if (screenshotUploadPromise) {
      this.pendingScreenshotUploads.push(screenshotUploadPromise)
    }
  }

  afterSpec (spec, results, error, finishTime) {
    // Cypress passes the same results object to every chained handler for one spec execution,
    // while each execution, including an interactive rerun, receives a new one.
    if (results && this.#specFinalizations.has(results)) {
      return this.#specFinalizations.get(results)
    }
    const finalization = this.#afterSpec(spec, results, error, finishTime)
    if (results) this.#specFinalizations.set(results, finalization)
    return finalization
  }

  #afterSpec (spec, results, error, finishTime) {
    const { tests, stats, screenshots, video, error: resultError } = results || {}
    const cypressTests = tests || []
    if (cypressTests.length > 0 || stats?.tests > 0) this.hasTestsReported = true
    const specScreenshots = screenshots || []
    const finishedTests = this.finishedTestsByFile[spec.relative] || []
    const screenshotUploadPromises = []
    const testSpanFinishes = []

    if (!this.testSuiteSpan) {
      // dd:testSuiteStart hasn't been triggered for whatever reason
      // We will create the test suite span on the spot if that's the case
      log.warn('There was an error creating the test suite event.')
      this.testSuiteSpan = this.getTestSuiteSpan({
        testSuite: spec.relative,
        testSuiteAbsolutePath: spec.absolute,
      })
    }

    // Get tests that didn't go through `dd:afterEach`
    // and create a skipped test span for each of them
    const skippableNames = this.#skippableTestsBySuite?.get(spec.relative)
    const annotationOffsets = new Map()
    const matchedCypressTests = new Set()
    for (const cypressTest of cypressTests) {
      const cypressTestName = cypressTest.title.join(' ')
      const declarationIndex = annotationOffsets.get(cypressTestName) || 0
      const annotations = this.testAnnotationsBySuite.get(spec.relative)?.get(cypressTestName)?.[declarationIndex]
      annotationOffsets.set(cypressTestName, declarationIndex + 1)
      const isTestFinished = annotations?.testId
        ? finishedTests.some(({ testId }) => testId === annotations.testId)
        : finishedTests.some(({ testName }) => cypressTestName === testName)

      if (isTestFinished) {
        continue
      }
      matchedCypressTests.add(cypressTest)

      const testSourceFile = spec.absolute && this.repositoryRoot
        ? getTestSuitePath(spec.absolute, this.repositoryRoot)
        : spec.relative

      // Recovered tests that never ran have no execution time; keep them at the recorded suite end.
      const skippedTestSpan = this.getTestSpan({
        testName: cypressTestName, testSuite: spec.relative, testSourceFile, annotations, startTime: finishTime,
      })
      skippedTestSpan.setTag(TEST_FINAL_STATUS, 'skip')

      skippedTestSpan.setTag(TEST_STATUS, 'skip')
      if (skippableNames?.has(cypressTestName)) {
        skippedTestSpan.setTag(TEST_SKIPPED_BY_ITR, 'true')
      }
      if (this.itrCorrelationId) {
        skippedTestSpan.setTag(ITR_CORRELATION_ID, this.itrCorrelationId)
      }

      const { isAttemptToFix, isDisabled, isQuarantined } =
        this.getTestProperties(spec.relative, cypressTestName)

      if (isDisabled) {
        skippedTestSpan.setTag(TEST_MANAGEMENT_IS_DISABLED, 'true')
      }
      if (isQuarantined) {
        skippedTestSpan.setTag(TEST_MANAGEMENT_IS_QUARANTINED, 'true')
      }

      if (isAttemptToFix) skippedTestSpan.setTag(TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX, 'true')
      recordTestManagementExecution({
        testSuite: spec.relative,
        testName: cypressTestName,
        status: 'skip',
        isAttemptToFix: isAttemptToFix && !annotations?.noAutoRetry,
        isDisabled: isDisabled && !annotations?.mustFail,
        isQuarantined: isQuarantined && !annotations?.mustFail,
      })
      if (isAttemptToFix && !annotations?.noAutoRetry) {
        recordAttemptToFixExecution(this.attemptToFixExecutions, {
          testSuite: spec.relative,
          testName: cypressTestName,
          status: 'skip',
          isDisabled: isDisabled && !annotations?.mustFail,
          isQuarantined: isQuarantined && !annotations?.mustFail,
        })
      }

      testSpanFinishes.push({ testSpan: skippedTestSpan, finishTime: finishTime ?? this._now() })
    }

    // Make sure that reported test statuses are the same as Cypress reports.
    // This is not always the case, such as when an `after` hook fails:
    // Cypress will report the last run test as failed, but we don't know that yet at `dd:afterEach`
    let latestError

    // Cypress preserves IDs across retry clones, so duplicate titles remain independent.
    const finishedTestsByTest = new Map()
    for (const finishedTest of finishedTests) {
      const testIdentifier = finishedTest.testId ?? finishedTest.testName
      let finishedTestAttempts = finishedTestsByTest.get(testIdentifier)
      if (!finishedTestAttempts) {
        finishedTestAttempts = []
        finishedTestsByTest.set(testIdentifier, finishedTestAttempts)
      }
      finishedTestAttempts.push(finishedTest)
    }

    for (const finishedTestAttempts of finishedTestsByTest.values()) {
      const { testName } = finishedTestAttempts[0]
      // Cypress reports one result per original runnable, including Datadog-managed clones.
      // Public results omit runnable IDs but retain declaration order.
      const cypressTest = cypressTests.find(test =>
        test.title.join(' ') === testName && !matchedCypressTests.has(test)
      )
      matchedCypressTests.add(cypressTest)
      for (const [attemptIndex, finishedTest] of finishedTestAttempts.entries()) {
        // We can check if this is the last attempt regardless of the retry mechanism
        const isLastAttempt = attemptIndex === finishedTestAttempts.length - 1
        const isDatadogManagedAttempt = finishedTest.isEfdManagedTest || finishedTest.isAttemptToFix
        if (!cypressTest) {
          continue
        }
        // finishedTests can include multiple tests with the same name if they have been retried
        // by early flake detection. Cypress is unaware of this so .attempts does not necessarily have
        // the same length as `finishedTestAttempts`
        let cypressTestStatus = CYPRESS_STATUS_TO_TEST_STATUS[cypressTest.state]
        if (isDatadogManagedAttempt) {
          cypressTestStatus = isLastAttempt && isCypressHookFailure(cypressTest) ? 'fail' : finishedTest.testStatus
        }
        if (!finishedTest.isEfdManagedTest && !finishedTest.isAttemptToFix &&
          cypressTest.attempts && cypressTest.attempts[attemptIndex]) {
          cypressTestStatus = CYPRESS_STATUS_TO_TEST_STATUS[cypressTest.attempts[attemptIndex].state]
          const isAtrRetry = attemptIndex > 0 &&
            this.isFlakyTestRetriesEnabled &&
            (this.isDynamicAtrEnabled || this.flakyTestRetriesCount > 0) &&
            (!finishedTest.hasNativeRetries || this.isDynamicAtrEnabled) &&
            !finishedTest.noAutoRetry &&
            !finishedTest.isAttemptToFix &&
            !finishedTest.isEfdRetry
          if (attemptIndex > 0) {
            finishedTest.testSpan.setTag(TEST_IS_RETRY, 'true')
            if (finishedTest.isEfdRetry) {
              finishedTest.testSpan.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.efd)
            } else if (isAtrRetry) {
              finishedTest.testSpan.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.atr)
            } else {
              finishedTest.testSpan.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.ext)
            }
          }
        }
        if (finishedTest.isEfdManagedTest && finishedTest.testStatus !== 'skip' && cypressTestStatus === 'skip') {
          cypressTestStatus = finishedTest.testStatus
        }
        if (cypressTest.displayError) {
          latestError = new Error(cypressTest.displayError)
        }

        let failedTestTraceId
        if (cypressTestStatus === 'fail' || finishedTest.testStatus === 'fail' || cypressTest.displayError) {
          failedTestTraceId = finishedTest.testSpan.context().toTraceId()
          const testScreenshots = getTestScreenshots(cypressTest, attemptIndex, specScreenshots)
          const screenshotUploadPromise = this.uploadTestScreenshots({
            screenshots: testScreenshots,
            traceId: failedTestTraceId,
          })
          if (screenshotUploadPromise) {
            screenshotUploadPromises.push(screenshotUploadPromise)
          }
        }

        // Update test status - but NOT for non-ATF quarantined tests where we intentionally
        // report 'fail' to Datadog even though Cypress sees it as 'pass'
        const isQuarantinedTest = !finishedTest.mustFail &&
          finishedTest.testSpan?.context()?.getTag(TEST_MANAGEMENT_IS_QUARANTINED) === 'true'
        if (cypressTestStatus !== finishedTest.testStatus && (!isQuarantinedTest || finishedTest.isAttemptToFix)) {
          finishedTest.testSpan.setTag(TEST_STATUS, cypressTestStatus)
          finishedTest.testSpan.setTag('error', latestError)
          if (finishedTest.isAttemptToFix && cypressTestStatus === 'fail') {
            finishedTest.testSpan.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'false')
          }
        }
        const testManagementTags = finishedTest.testSpan.context().getTags()
        recordTestManagementExecution({
          testSuite: spec.relative,
          testName,
          status: testManagementTags[TEST_STATUS] || cypressTestStatus,
          isAttemptToFix: finishedTest.isAttemptToFix,
          isDisabled: !finishedTest.mustFail && testManagementTags[TEST_MANAGEMENT_IS_DISABLED] === 'true',
          isQuarantined: !finishedTest.mustFail && testManagementTags[TEST_MANAGEMENT_IS_QUARANTINED] === 'true',
        })
        if (this.itrCorrelationId) {
          finishedTest.testSpan.setTag(ITR_CORRELATION_ID, this.itrCorrelationId)
        }
        const resolvedSpecAbsolutePath = spec.absolute
          ? resolveOriginalSourceFile(spec.absolute) || spec.absolute
          : spec.absolute
        const testSourceFile = resolvedSpecAbsolutePath && this.repositoryRoot
          ? getTestSuitePath(resolvedSpecAbsolutePath, this.repositoryRoot)
          : spec.relative
        if (testSourceFile) {
          finishedTest.testSpan.setTag(TEST_SOURCE_FILE, testSourceFile)
        }
        const codeOwners = this.getTestCodeOwners({ testSuite: spec.relative, testSourceFile })

        if (codeOwners) {
          finishedTest.testSpan.setTag(TEST_CODE_OWNERS, codeOwners)
        }

        if (isLastAttempt) {
          const testSpanTags = finishedTest.testSpan.context().getTags()
          const retryKind = getFinalStatusRetryKind({
            finishedTest,
            finishedTestAttempts,
            flakyTestRetriesCount: this.flakyTestRetriesCount,
            isDynamicAtrEnabled: this.isDynamicAtrEnabled,
          })

          let hasFailedAllAttempts = testSpanTags[TEST_HAS_FAILED_ALL_RETRIES] === 'true'
          if (retryKind === FINAL_STATUS_RETRY_KIND.atr) {
            // Late hooks can change every attempt after dd:afterEach has captured its status.
            hasFailedAllAttempts = finishedTestAttempts.every(attempt =>
              attempt.testSpan.context().getTag(TEST_STATUS) === 'fail'
            )
            const atrRetryCount = this.isDynamicAtrEnabled
              ? this.getDynamicAtrRetryCountForTest(spec.relative, finishedTest.testId)
              : this.flakyTestRetriesCount
            // An aborted run can fail without using the entire selected retry budget.
            const hasFailedAllRetries = hasFailedAllAttempts && finishedTestAttempts.length > atrRetryCount
            finishedTest.testSpan.setTag(TEST_HAS_FAILED_ALL_RETRIES, hasFailedAllRetries ? 'true' : undefined)
          }
          const hasPassedAllAtfRetries =
            testSpanTags[TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED] === 'true'
          const isQuarantined = testSpanTags[TEST_MANAGEMENT_IS_QUARANTINED] === 'true'
          const isDisabled = testSpanTags[TEST_MANAGEMENT_IS_DISABLED] === 'true'

          // Explicit experimental strategies can fail after a passing attempt. Their native
          // aggregate outcome remains authoritative when ATR supplies the retry budget.
          const hasNativeExperimentalRetries = typeof finishedTest.hasNativeExperimentalRetries === 'boolean'
            ? finishedTest.hasNativeExperimentalRetries
            : Boolean(this.resolvedCypressRetries?.experimentalStrategy)
          const finalRetryKind = hasNativeExperimentalRetries && !isDatadogManagedAttempt
            ? FINAL_STATUS_RETRY_KIND.none
            : retryKind
          const finalStatus = getFinalStatus({
            // Native retries use Cypress's aggregate outcome; managed attempts retain their own policy.
            status: finalRetryKind === FINAL_STATUS_RETRY_KIND.none && !isDatadogManagedAttempt
              ? CYPRESS_STATUS_TO_TEST_STATUS[isCypressHookFailure(cypressTest) ? 'failed' : cypressTest.state]
              : cypressTestStatus,
            retryKind: finalRetryKind,
            hasFailedAllAttempts,
            hasPassedAllAtfRetries,
            isQuarantined: isQuarantined && !finishedTest.mustFail,
            isDisabled: isDisabled && !finishedTest.mustFail,
          })

          if (finalStatus) {
            finishedTest.testSpan.setTag(TEST_FINAL_STATUS, finalStatus)
          }
        }

        const screenshotUploadResultPromise = failedTestTraceId
          ? this.getScreenshotUploadResultPromise(failedTestTraceId)
          : undefined
        testSpanFinishes.push({
          testSpan: finishedTest.testSpan,
          finishTime: finishedTest.finishTime,
          screenshotUploadResultPromise: error ? undefined : screenshotUploadResultPromise,
          failedTestTraceId,
        })
      }
    }

    const testSuiteFinishTime = finishTime ?? this._now()
    const suiteError = error || resultError || latestError
    const suiteStatus = suiteError ||
      cypressTests.some(test => CYPRESS_STATUS_TO_TEST_STATUS[test.state] === 'fail')
      ? 'fail'
      : getSuiteStatus(stats)
    this.testSuiteStatuses.add(suiteStatus)
    const testSuiteSpan = this.testSuiteSpan
    const uploadOptions = {
      filePath: video,
      testSessionId: typeof this.testSessionSpan?.context === 'function'
        ? this.testSessionSpan.context().toTraceId()
        : undefined,
      testSuiteId: typeof testSuiteSpan?.context === 'function'
        ? testSuiteSpan.context().toSpanId()
        : undefined,
    }
    const shouldUploadVideo = suiteStatus === 'fail' && this.#canUploadTestSuiteVideo(uploadOptions)
    if (testSuiteSpan) {
      testSuiteSpan.setTag(TEST_STATUS, suiteStatus)
      if (suiteError) testSuiteSpan.setTag('error', suiteError)
      this.testSuiteSpan = null
      this.#pendingTestSuiteSpans.delete(spec.relative)
    }

    let testSpansPromise
    if (shouldUploadVideo) {
      this.pendingVideoUploads.push({
        ...uploadOptions,
        testSpanFinishes,
        testSuiteSpan,
        testSuiteFinishTime,
      })
    } else {
      testSpansPromise = this.finishTestSpans(testSpanFinishes)
      if (testSuiteSpan) {
        testSuiteSpan.finish(testSuiteFinishTime)
        this.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'suite')
      }
    }

    const waitForScreenshotUploads = () => {
      if (screenshotUploadPromises.length > 0 || this.pendingScreenshotUploads.length > 0) {
        const pendingScreenshotUploads = this.pendingScreenshotUploads
        this.pendingScreenshotUploads = []
        return Promise.all([...pendingScreenshotUploads, ...screenshotUploadPromises]).then(() => null)
      }
    }

    if (error) {
      this.abortPendingScreenshotUploads(error)
      const videoSpansPromise = this.#finishPendingTestSuiteVideos(VIDEO_UPLOAD_RESULT_ERROR)
      const finalizationPromise = this.#finalizeRun(undefined, error)
      if (videoSpansPromise) {
        return Promise.all([videoSpansPromise, finalizationPromise]).then(() => null)
      }
      return finalizationPromise
    }

    const screenshotUploadsPromise = waitForScreenshotUploads()
    let afterSpecPromise = screenshotUploadsPromise
    if (testSpansPromise) {
      if (screenshotUploadsPromise) {
        afterSpecPromise = Promise.all([testSpansPromise, screenshotUploadsPromise]).then(() => null)
      } else {
        afterSpecPromise = testSpansPromise
      }
    }

    return afterSpecPromise
  }

  /**
   * Applies media outcome tags and finishes test spans from one Cypress suite.
   *
   * @param {Array<object>} testSpanFinishes - Test spans and deferred screenshot outcomes
   * @param {string|undefined} videoUploadResult - Test suite video upload outcome
   * @returns {Promise<null>|undefined}
   */
  finishTestSpans (testSpanFinishes, videoUploadResult) {
    const finishPromises = []
    for (const {
      testSpan,
      finishTime,
      screenshotUploadResultPromise,
      failedTestTraceId,
    } of testSpanFinishes) {
      const finishTestSpan = (screenshotUploadResult) => {
        setScreenshotUploadTags(testSpan, screenshotUploadResult)
        setVideoUploadTags(testSpan, videoUploadResult, VIDEO_UPLOAD_SCOPE_TEST_SUITE)
        if (failedTestTraceId) this.screenshotUploadPromisesByTraceId.delete(failedTestTraceId)
        testSpan.finish(finishTime)
      }
      if (screenshotUploadResultPromise) {
        finishPromises.push(screenshotUploadResultPromise.then(finishTestSpan))
      } else {
        finishTestSpan()
      }
    }
    if (finishPromises.length > 0) return Promise.all(finishPromises).then(() => null)
  }

  /**
   * Uploads failure screenshots for a Cypress test attempt.
   *
   * @param {object} options - Upload options
   * @param {Array<object|string>} options.screenshots - Cypress screenshot objects or screenshot paths
   * @param {string} options.traceId - Test trace id used as the screenshot key
   * @returns {Promise<string|undefined>|undefined}
   */
  uploadTestScreenshots ({ screenshots, traceId }) {
    const exporter = this.tracer?._tracer?._exporter
    if (!screenshots.length ||
      !exporter?.canUploadTestScreenshots?.() ||
      !exporter.uploadTestScreenshot) {
      return
    }

    const uploadPromises = []
    const abortController = new AbortController()

    for (const screenshot of screenshots) {
      const filePath = getScreenshotFilePath(screenshot)
      const takenAt = screenshot !== null && typeof screenshot === 'object' ? screenshot.takenAt : undefined
      const captureKey = takenAt ? `${traceId}:${takenAt}` : undefined
      if (!filePath || this.uploadedScreenshotPaths.has(filePath) || this.#uploadedScreenshotCaptures.has(captureKey)) {
        continue
      }
      this.uploadedScreenshotPaths.add(filePath)
      if (captureKey) this.#uploadedScreenshotCaptures.add(captureKey)
      // Stable per-artifact key (trace + filename) so an upload retry overwrites the
      // same stored object instead of duplicating; the Cypress filename encodes the
      // test name and attempt, so it is unique within the trace.
      const idempotencyKey = `${traceId}:${basename(filePath)}`
      const capturedAtMs = getScreenshotCapturedAtMs(screenshot, filePath)
      uploadPromises.push(new Promise(resolve => {
        exporter.uploadTestScreenshot({
          filePath,
          traceId,
          idempotencyKey,
          capturedAtMs,
          signal: abortController.signal,
        }, (err) => {
          resolve(err ? SCREENSHOT_UPLOAD_RESULT_ERROR : SCREENSHOT_UPLOAD_RESULT_UPLOADED)
        })
      }))
    }

    if (uploadPromises.length > 0) {
      this.screenshotUploadAbortControllers.add(abortController)
      const uploadPromise = Promise.all(uploadPromises).then(getScreenshotUploadResult).finally(() => {
        this.screenshotUploadAbortControllers.delete(abortController)
      })
      this.addScreenshotUploadPromise(traceId, uploadPromise)
      return uploadPromise
    }
  }

  /**
   * Returns whether a Cypress test suite video can be uploaded.
   *
   * @param {object} options - Upload options
   * @param {string|undefined} options.filePath - Cypress video path
   * @param {string|undefined} options.testSessionId - Test session id
   * @param {string|undefined} options.testSuiteId - Test suite id
   */
  #canUploadTestSuiteVideo ({ filePath, testSessionId, testSuiteId }) {
    const exporter = this.tracer?._tracer?._exporter
    return Boolean(filePath && testSessionId && testSuiteId && !this.uploadedVideoPaths.has(filePath) &&
      exporter?.canUploadTestVideos?.() && exporter.uploadTestSuiteVideo)
  }

  /**
   * Uploads the Cypress spec video for a failed test suite.
   *
   * @param {object} options - Upload options
   * @param {string|undefined} options.filePath - Cypress video path
   * @param {string|undefined} options.testSessionId - Test session id
   * @param {string|undefined} options.testSuiteId - Test suite id
   * @returns {Promise<string>|undefined} Promise resolving to the upload outcome
   */
  uploadTestSuiteVideo ({ filePath, testSessionId, testSuiteId }) {
    const exporter = this.tracer?._tracer?._exporter
    if (!this.#canUploadTestSuiteVideo({ filePath, testSessionId, testSuiteId })) return

    this.uploadedVideoPaths.add(filePath)

    return new Promise(resolve => {
      exporter.uploadTestSuiteVideo({
        filePath,
        testSessionId,
        testSuiteId,
        idempotencyKey: `${testSessionId}:${testSuiteId}:${basename(filePath)}`,
        capturedAtMs: Date.now(),
      }, (error) => {
        resolve(error ? VIDEO_UPLOAD_RESULT_ERROR : VIDEO_UPLOAD_RESULT_UPLOADED)
      })
    })
  }

  /**
   * Tags and finishes every event that references one Cypress test suite video.
   *
   * @param {object} pendingVideoUpload - Pending video upload and owning spans
   * @param {Array<object>} pendingVideoUpload.testSpanFinishes - Deferred test span finishes
   * @param {object|undefined} pendingVideoUpload.testSuiteSpan - Owning test suite span
   * @param {number} pendingVideoUpload.testSuiteFinishTime - Suite completion time captured by after:spec
   * @param {string|undefined} uploadResult - Video upload outcome
   * @returns {Promise<null>|undefined}
   */
  #finishPendingTestSuiteVideo ({ testSpanFinishes, testSuiteSpan, testSuiteFinishTime }, uploadResult) {
    const testSpansPromise = this.finishTestSpans(testSpanFinishes, uploadResult)
    if (testSuiteSpan) {
      setVideoUploadTags(testSuiteSpan, uploadResult, VIDEO_UPLOAD_SCOPE_TEST_SUITE)
      testSuiteSpan.finish(testSuiteFinishTime)
      this.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'suite')
    }
    return testSpansPromise
  }

  /**
   * Finishes queued video-owned spans when Cypress will not reach after:run.
   *
   * @param {string} uploadResult - Video upload outcome applied to every queued span
   * @returns {Promise<null>|undefined}
   */
  #finishPendingTestSuiteVideos (uploadResult) {
    const pendingVideoUploads = this.pendingVideoUploads
    this.pendingVideoUploads = []
    const finishPromises = []
    for (const pendingVideoUpload of pendingVideoUploads) {
      const finishPromise = this.#finishPendingTestSuiteVideo(pendingVideoUpload, uploadResult)
      if (finishPromise) finishPromises.push(finishPromise)
    }
    if (finishPromises.length > 0) return Promise.all(finishPromises).then(() => null)
  }

  /**
   * Starts queued Cypress video uploads after Cypress has compressed the source files.
   *
   * @returns {Promise<null>|undefined}
   */
  uploadPendingTestSuiteVideos () {
    const pendingVideoUploads = this.pendingVideoUploads
    this.pendingVideoUploads = []
    const finishPromises = []
    for (const pendingVideoUpload of pendingVideoUploads) {
      const { filePath, testSessionId, testSuiteId } = pendingVideoUpload
      const uploadPromise = this.uploadTestSuiteVideo({ filePath, testSessionId, testSuiteId })
      if (uploadPromise) {
        finishPromises.push(uploadPromise.then(uploadResult =>
          this.#finishPendingTestSuiteVideo(pendingVideoUpload, uploadResult)))
      } else {
        const finishPromise = this.#finishPendingTestSuiteVideo(pendingVideoUpload)
        if (finishPromise) finishPromises.push(finishPromise)
      }
    }
    if (finishPromises.length > 0) return Promise.all(finishPromises).then(() => null)
  }

  /**
   * @param {string} testSuite Suite path shared with Cypress results.
   * @param {object[]} testAnnotations Declaration metadata from the browser.
   */
  recordTestDeclarations (testSuite, testAnnotations) {
    const declarationsByName = new Map()
    for (const annotation of testAnnotations) {
      if (!declarationsByName.has(annotation.testName)) declarationsByName.set(annotation.testName, [])
      declarationsByName.get(annotation.testName).push(annotation)
    }
    this.testAnnotationsBySuite.set(testSuite, declarationsByName)
  }

  getTasks () {
    return {
      'dd:testDeclarations': ({ testSuite, testAnnotations }) => {
        this.recordTestDeclarations(testSuite, testAnnotations)
        return null
      },
      'dd:testSuiteStart': ({
        testSuite, testSuiteAbsolutePath, isTextTerminal: browserIsTextTerminal, testAnnotations = [],
      }) => {
        this.recordTestDeclarations(testSuite, testAnnotations)
        // Cypress 6 omits the execution mode from the Node plugin configuration.
        const isTextTerminal = this.cypressConfig.isTextTerminal ?? browserIsTextTerminal
        if (!isTextTerminal) {
          this.isFlakyTestRetriesEnabled = false
          this.isDynamicAtrEnabled = false
          this.flakyTestRetriesCount = 0
        }
        let frameworkRetries = this.originalCypressRetries
        if (typeof frameworkRetries !== 'number') {
          const configured = this.originalCypressRetries?.[isTextTerminal ? 'runMode' : 'openMode']
          frameworkRetries = configured === true
            ? this.originalCypressRetries.experimentalOptions?.maxRetries ?? 0
            : configured || 0
        }
        const suitePayload = {
          isEarlyFlakeDetectionEnabled:
            this.isEarlyFlakeDetectionEnabled && hasEfdRetries(this.earlyFlakeDetectionRetryPolicy),
          frameworkRetries,
          configuredRetries: this.configuredCypressRetries,
          originalRetries: this.originalCypressRetries,
          knownTestsForSuite: this.knownTestsByTestSuite?.[testSuite] || [],
          earlyFlakeDetectionSchedulingRetryCount: this.earlyFlakeDetectionRetryPolicy.schedulingRetryCount,
          isKnownTestsEnabled: this.isKnownTestsEnabled,
          isTestManagementEnabled: this.isTestManagementTestsEnabled,
          testManagementAttemptToFixRetries: this.testManagementAttemptToFixRetries,
          testManagementTests: this.getTestSuiteProperties(testSuite),
          isImpactedTestsEnabled: this.isImpactedTestsEnabled,
          isModifiedTest: this.getIsTestModified(testSuiteAbsolutePath),
          repositoryRoot: this.repositoryRoot,
          isTestIsolationEnabled: this.isTestIsolationEnabled,
          isDynamicAtrEnabled: this.isDynamicAtrEnabled,
          shouldCollectCoverage: this.isCodeCoverageEnabled || this.isCoverageReportUploadEnabled,
          isTextTerminal,
          rumFlushWaitMillis: this.rumFlushWaitMillis,
          rumTestExecutionIdCookieName: RUM_TEST_EXECUTION_ID_COOKIE_NAME,
        }

        this.testSuiteSpan = this.#pendingTestSuiteSpans.get(testSuite) ||
          this.getTestSuiteSpan({ testSuite, testSuiteAbsolutePath })
        return suitePayload
      },
      'dd:beforeEach': (test) => {
        this.hasTestsReported = true
        const { testId, testName, testSuite, isEfdRetry, efdRetryIndex, annotations } = test
        if (isEfdRetry && this.shouldSkipEfdRetry(testSuite, testName, efdRetryIndex)) {
          return { shouldSkip: true, shouldDiscard: true }
        }
        const shouldSkip = this.#skippableTestsBySuite?.get(testSuite)?.has(testName) ?? false
        const isUnskippable = this.#unskippableSuites.has(testSuite)
        const isForcedToRun = shouldSkip && isUnskippable
        const { isAttemptToFix, isDisabled, isQuarantined } = this.getTestProperties(testSuite, testName)
        // skip test
        if (shouldSkip && !isUnskippable) {
          const skippedTestId = `${testSuite}:${testId || testName}`
          if (!this.skippedTestIds.has(skippedTestId)) {
            this.skippedTestIds.add(skippedTestId)
            this.skippedTests.push(test)
            const testSuiteSpan = this.#pendingTestSuiteSpans.get(testSuite)
            if (this.isItrEnabled && testSuiteSpan) {
              try {
                const count = testSuiteSpan.context().getTag(TEST_ITR_SKIPPING_COUNT) || 0
                testSuiteSpan.setTag(TEST_ITR_SKIPPING_COUNT, count + 1)
                testSuiteSpan.setTag(TEST_ITR_TESTS_SKIPPED, 'true')
              } catch (error) {
                log.error('Could not report Test Impact Analysis skips for suite %s: %s', testSuite, error)
              }
            }
          }
          this.isTestsSkipped = true
          return { shouldSkip: true }
        }

        if (isAttemptToFix && !annotations?.noAutoRetry) {
          logAttemptToFixTestExecution(testSuite, testName, this.loggedAttemptToFixTests)
        }

        // For disabled tests (not attemptToFix), skip them
        if ((!isAttemptToFix || annotations?.noAutoRetry) && isDisabled && !annotations?.mustFail) {
          return { shouldSkip: true }
        }
        // Quarantined tests (not attemptToFix) run normally but their failures are caught
        // by Cypress.on('fail') in support.js and suppressed, so Cypress sees them as passed

        if (!this.activeTestSpan) {
          this.activeTestSpan = this.getTestSpan({
            testName,
            testSuite,
            isUnskippable,
            isForcedToRun,
            isDisabled,
            isQuarantined,
            isAttemptToFix,
            annotations,
          })
        }

        return this.activeTestSpan ? { traceId: this.activeTestSpan.context().toTraceId() } : {}
      },
      'dd:afterEach': ({ test, coverage, commands }) => {
        if (!this.activeTestSpan) {
          log.warn('There is no active test span in dd:afterEach handler')
          return null
        }
        const {
          state,
          error,
          isRUMActive,
          testSourceLine,
          testSourceStack,
          testSuite,
          testSuiteAbsolutePath,
          testId,
          testName,
          testItTitle,
          isNew,
          isEfdRetry,
          isAttemptToFix,
          annotations,
          isModified,
          hasNativeRetries,
          hasNativeExperimentalRetries,
          nativeRetryFloor,
          duration,
          isQuarantined: isQuarantinedFromSupport,
          isDisabled: isDisabledFromSupport,
        } = test
        if (coverage && (this.isCodeCoverageEnabled || this.isCoverageReportUploadEnabled)) {
          this.addTestSessionCoverage(coverage)
        }

        if (coverage && this.isCodeCoverageEnabled && this.tracer._tracer._exporter?.exportCoverage) {
          const coverageFiles = getCoveredFilesFromCoverage(coverage)
          const relativeCoverageFiles = getRelativeCoverageFiles(coverageFiles, this.getCoverageRootDir())
          if (testSuiteAbsolutePath) {
            relativeCoverageFiles.push({
              filename: getTestSuitePath(testSuiteAbsolutePath, this.getCoverageRootDir()),
            })
          }
          if (!relativeCoverageFiles.length) {
            incrementCountMetric(TELEMETRY_CODE_COVERAGE_EMPTY)
          }
          distributionMetric(TELEMETRY_CODE_COVERAGE_NUM_FILES, {}, relativeCoverageFiles.length)
          const { _traceId, _spanId } = this.testSuiteSpan.context()
          const formattedCoverage = {
            sessionId: _traceId,
            suiteId: _spanId,
            testId: this.activeTestSpan.context()._spanId,
            files: relativeCoverageFiles,
          }
          this.tracer._tracer._exporter.exportCoverage(formattedCoverage)
        }
        const isEfdManagedTest = !annotations?.noAutoRetry && (isNew || isModified) &&
          this.isEarlyFlakeDetectionEnabled &&
          hasEfdRetries(this.earlyFlakeDetectionRetryPolicy) &&
          !isAttemptToFix
        let testStatus = CYPRESS_STATUS_TO_TEST_STATUS[state]
        let didAbortSlowEfdRetries = false
        if (isEfdManagedTest && !isEfdRetry && this.efdRetryCountByTest[testSuite]?.[testName] === undefined) {
          const retryCount = this.setEfdRetryCountForTest(testSuite, testName, duration)
          if (retryCount === 0) {
            didAbortSlowEfdRetries = true
            this.activeTestSpan.setTag(TEST_EARLY_FLAKE_ABORT_REASON, 'slow')
          }
        }
        // Dynamic ATR: after the first attempt, compute the duration-based retry budget.
        if (
          !annotations?.noAutoRetry &&
          this.isDynamicAtrEnabled &&
          this.isFlakyTestRetriesEnabled &&
          !isAttemptToFix &&
          !isEfdRetry &&
          !isEfdManagedTest &&
          this.getDynamicAtrRetryCountForTest(testSuite, testId) === undefined
        ) {
          this.setDynamicAtrRetryCountForTest(testSuite, testId, duration, nativeRetryFloor)
        }
        if (didAbortSlowEfdRetries && testStatus === 'skip' && !error && duration > 0) {
          testStatus = 'pass'
        }
        this.activeTestSpan.setTag(TEST_STATUS, testStatus)

        const testIdentifier = `${testSuite}\0${testId ?? testName}`
        let testStatuses = this.testStatuses[testIdentifier]
        if (testStatuses) {
          testStatuses.push(testStatus)
        } else {
          testStatuses = this.testStatuses[testIdentifier] = [testStatus]
        }
        const activeSpanTags = this.activeTestSpan.context().getTags()

        if (error) {
          this.activeTestSpan.setTag('error', error)
        }
        setRumTestTags(this.activeTestSpan, isRUMActive)
        // Source-line resolution strategy:
        // 1. If plain JS and no source map, trust invocationDetails.line directly.
        // 2. Otherwise, try invocationDetails.stack line mapped through source map.
        // 3. If that fails, scan generated file for it/test/specify declaration by test name.
        // 4. If declaration found:
        //    - .ts file: use declaration line directly.
        //    - .js file: map declaration line through source map.
        // 5. If all fail, keep original invocationDetails.line.
        if (testSourceLine) {
          let resolvedLine = testSourceLine
          if (testSuiteAbsolutePath && testItTitle) {
            // Use invocationDetails directly only for plain JS specs without source maps.
            // Otherwise, resolve from the test declaration in the spec and map via source map.
            const shouldTrustInvocationDetails = shouldTrustInvocationDetailsLine(testSuiteAbsolutePath, testSourceLine)
            if (!shouldTrustInvocationDetails) {
              resolvedLine = resolveSourceLineForTest(
                testSuiteAbsolutePath,
                testItTitle,
                testSourceStack
              ) ?? testSourceLine
            }
          }
          this.activeTestSpan.setTag(TEST_SOURCE_START, resolvedLine)
        }
        if (isNew) {
          this.activeTestSpan.setTag(TEST_IS_NEW, 'true')
          if (isEfdRetry) {
            this.activeTestSpan.setTag(TEST_IS_RETRY, 'true')
            this.activeTestSpan.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.efd)
          }
          if (DYNAMIC_NAME_RE.test(testName)) {
            this.activeTestSpan.setTag(TEST_HAS_DYNAMIC_NAME, 'true')
            if (testStatuses.length === 1) {
              this.newTestsWithDynamicNames.add(`${testSuite} › ${testName}`)
            }
          }
        }
        if (isModified) {
          this.activeTestSpan.setTag(TEST_IS_MODIFIED, 'true')
          if (isEfdRetry) {
            this.activeTestSpan.setTag(TEST_IS_RETRY, 'true')
            this.activeTestSpan.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.efd)
          }
        }
        // Check if all EFD retries failed
        if (isEfdManagedTest) {
          const efdRetryCount = this.efdRetryCountByTest[testSuite]?.[testName]
          const isLastEfdAttempt = testStatuses.length === efdRetryCount + 1
          if (efdRetryCount > 0 && isLastEfdAttempt && testStatuses.every(status => status === 'fail')) {
            this.activeTestSpan.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
          }
        }
        if (isAttemptToFix) {
          this.activeTestSpan.setTag(TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX, 'true')
          if (testStatuses.length > 1) {
            this.activeTestSpan.setTag(TEST_IS_RETRY, 'true')
            this.activeTestSpan.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.atf)
          }
          const isLastAttempt = testStatuses.length === this.testManagementAttemptToFixRetries + 1
          if (isLastAttempt) {
            if (testStatuses.includes('fail')) {
              this.activeTestSpan.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'false')
            }
            if (testStatuses.every(status => status === 'fail')) {
              this.activeTestSpan.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
            } else if (testStatuses.every(status => status === 'pass')) {
              this.activeTestSpan.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'true')
            }
          }
          recordAttemptToFixExecution(this.attemptToFixExecutions, {
            testSuite,
            testName,
            status: testStatus,
            isDisabled: !annotations?.mustFail && activeSpanTags[TEST_MANAGEMENT_IS_DISABLED] === 'true',
            isQuarantined: !annotations?.mustFail && activeSpanTags[TEST_MANAGEMENT_IS_QUARANTINED] === 'true',
          })
        }
        // ATR: set TEST_HAS_FAILED_ALL_RETRIES when all auto test retries were exhausted and every attempt failed
        const dynamicAtrRetryCount = this.getDynamicAtrRetryCountForTest(testSuite, testId)
        const atrRetryCount = this.isDynamicAtrEnabled ? dynamicAtrRetryCount : this.flakyTestRetriesCount
        if (!annotations?.noAutoRetry && this.isFlakyTestRetriesEnabled && !isAttemptToFix && !isEfdRetry &&
          atrRetryCount > 0 && testStatuses.length === atrRetryCount + 1 &&
          testStatuses.every(status => status === 'fail')) {
          this.activeTestSpan.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
        }

        // Ensure quarantined tests reported from support.js are tagged
        // (This catches cases where the test ran but failed, but Cypress saw it as passed)
        if (isQuarantinedFromSupport) {
          this.activeTestSpan.setTag(TEST_MANAGEMENT_IS_QUARANTINED, 'true')
        }
        if (isDisabledFromSupport) {
          this.activeTestSpan.setTag(TEST_MANAGEMENT_IS_DISABLED, 'true')
        }

        if (Array.isArray(commands) && commands.length > 0) {
          for (const command of commands) {
            const { startTime, endTime } = command
            if (typeof startTime !== 'number' || typeof endTime !== 'number' || endTime < startTime) {
              continue
            }
            const stepSpan = this.tracer.startSpan('cypress.step', {
              childOf: this.activeTestSpan,
              startTime,
              tags: {
                [COMPONENT]: 'cypress',
                'cypress.command': command.name,
                [RESOURCE_NAME]: command.name,
              },
            })
            if (command.error) {
              const errorObj = new Error(command.error.message || String(command.error))
              if (command.error.name) errorObj.name = command.error.name
              if (command.error.stack) errorObj.stack = command.error.stack
              stepSpan.setTag('error', errorObj)
            }
            stepSpan.finish(endTime)
          }
        }

        const finishedTest = {
          testId,
          testName,
          testStatus,
          finishTime: this._now(),
          testSpan: this.activeTestSpan,
          isEfdRetry,
          isEfdManagedTest,
          isAttemptToFix,
          hasNativeRetries,
          hasNativeExperimentalRetries,
          mustFail: annotations?.mustFail,
          noAutoRetry: annotations?.noAutoRetry,
        }
        if (this.finishedTestsByFile[testSuite]) {
          this.finishedTestsByFile[testSuite].push(finishedTest)
        } else {
          this.finishedTestsByFile[testSuite] = [finishedTest]
        }
        this.lastFinishedTest = finishedTest
        // test spans are finished at after:spec
        this.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'test', {
          hasCodeOwners: !!activeSpanTags[TEST_CODE_OWNERS],
          isNew,
          isRum: isRUMActive,
          browserDriver: 'cypress',
          isQuarantined: activeSpanTags[TEST_MANAGEMENT_IS_QUARANTINED] === 'true',
          isModified,
          isDisabled: activeSpanTags[TEST_MANAGEMENT_IS_DISABLED] === 'true',
        })
        this.activeTestSpan = null

        return dynamicAtrRetryCount === undefined ? null : { dynamicAtrRetryCount }
      },
      'dd:addTags': (tags) => {
        if (this.activeTestSpan) {
          this.activeTestSpan.addTags(tags)
        }
        return null
      },
      'dd:log': (message) => {
        // eslint-disable-next-line no-console
        console.log(`[datadog] ${message}`)
        return null
      },
    }
  }

  getTestCodeOwners ({ testSuite, testSourceFile }) {
    if (testSourceFile) {
      return getCodeOwnersForFilename(testSourceFile, this.codeOwnersEntries)
    }
    return getCodeOwnersForFilename(testSuite, this.codeOwnersEntries)
  }
}

module.exports = new CypressPlugin()
