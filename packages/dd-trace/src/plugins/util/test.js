'use strict'

const path = require('path')
const fs = require('fs')
const { URL } = require('url')
const { stripVTControlCharacters } = require('node:util')
const { getLageTestSessionName } = require('../../ci-visibility/lage')
const resolveRunfilePath = require('../../ci-visibility/resolve-runfile-path')
const { getSurvivingTestChanges, getTestSourceEnd } = require('../../ci-visibility/test-source')
const log = require('../../log')
const { getEnvironmentVariable, getValueFromEnvSources } = require('../../config/helper')
const { decodeFileUrl, getSegment } = require('../../util')
const { parse } = require('../../../../../vendor/dist/jest-docblock')
const satisfies = require('../../../../../vendor/dist/semifies')

const istanbul = require('../../../../../vendor/dist/istanbul-lib-coverage')

const { writeDatadogParentId, writeDatadogTraceId } = require('../../carrier')
const id = require('../../id')
const {
  incrementCountMetric,
  TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY,
  TELEMETRY_GIT_SHA_MATCH,
} = require('../../ci-visibility/telemetry')
const {
  buildCacheKey,
  isCacheEnabled,
  withCache,
  writeToCache,
} = require('../../ci-visibility/requests/fs-cache')
const { SPAN_TYPE, RESOURCE_NAME, SAMPLING_PRIORITY } = require('../../../../../ext/tags')
const { SAMPLING_RULE_DECISION } = require('../../constants')
const { AUTO_KEEP } = require('../../../../../ext/priority')
const { version: ddTraceVersion } = require('../../../../../package.json')
const {
  CI_JOB_ID,
  GIT_BRANCH,
  GIT_COMMIT_SHA,
  GIT_REPOSITORY_URL,
  GIT_CHECKOUT_ROOT,
  GIT_CHECKOUT_IS_CUSTOM,
  GIT_TAG,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_AUTHOR_NAME,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_MESSAGE,
  GIT_COMMIT_HEAD_AUTHOR_DATE,
  GIT_COMMIT_HEAD_AUTHOR_EMAIL,
  GIT_COMMIT_HEAD_AUTHOR_NAME,
  GIT_COMMIT_HEAD_COMMITTER_DATE,
  GIT_COMMIT_HEAD_COMMITTER_EMAIL,
  GIT_COMMIT_HEAD_COMMITTER_NAME,
  GIT_COMMIT_HEAD_MESSAGE,
  CI_WORKSPACE_PATH,
  CI_GIT_MERGE_COMMIT_SHA,
  CI_PIPELINE_ID,
  CI_PIPELINE_NAME,
  CI_PIPELINE_DISPLAY_NAME,
  CI_PIPELINE_NUMBER,
  CI_PIPELINE_URL,
  CI_JOB_NAME,
  CI_JOB_URL,
  CI_NODE_LABELS,
  CI_NODE_NAME,
  CI_PROVIDER_NAME,
  CI_STAGE_NAME,
  GIT_COMMIT_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
} = require('./tags')
const { getRuntimeAndOSMetadata } = require('./env')
const { getCIMetadata } = require('./ci')
const { getUserProviderGitMetadata, validateGitRepositoryUrl, validateGitCommitSha } = require('./user-provided-git')
const {
  getGitMetadata,
  getGitInformationDiscrepancy,
  getGitDiff,
  getGitDiffAsync,
  getGitBlobsAsync,
  getGitRemoteName,
  getGitRemoteNameAsync,
  getDefaultRemoteBranchAsync,
  getCommitParentsAsync,
  getRevParse,
  getRevParseAsync,
  hasWorkingTreeChangesAsync,
  hasShallowBoundaryInRangeAsync,
  isShallowRepositoryAsync,
  getSourceBranch,
  getSourceBranchAsync,
  checkAndFetchBranch,
  checkAndFetchBranches,
  checkAndFetchBranchesAsync,
  getLocalBranches,
  getLocalBranchesAsync,
  getMergeBase,
  getMergeBaseAsync,
  getCounts,
  getCountsAsync,
  hasLocalGitObject,
  hasLocalGitObjectAsync,
} = require('./git')

/**
 * JSDoc types for test environment metadata helpers.
 *
 * @typedef {{ service?: string, isServiceUserProvided?: boolean }} TestEnvironmentConfig
 * @typedef {Record<string, string|number|undefined>} TestEnvironmentMetadata
 * @typedef {{
 *   isRumActive?: boolean,
 *   browserVersion?: string,
 *   testExecutionId?: string
 * }} RumTestCorrelationContext
 */

// session tags
const TEST_SESSION_NAME = 'test_session.name'

const TEST_FRAMEWORK = 'test.framework'
const TEST_FRAMEWORK_ADAPTER = 'test.framework_adapter'
const TEST_FRAMEWORK_VERSION = 'test.framework_version'
const TEST_TYPE = 'test.type'
const TEST_NAME = 'test.name'
const TEST_SUITE = 'test.suite'
const TEST_SUITE_EXECUTION_ID = '_dd.test_suite_execution_id'
const TEST_STATUS = 'test.status'
const TEST_FINAL_STATUS = 'test.final_status'
const TEST_PARAMETERS = 'test.parameters'
const TEST_SKIP_REASON = 'test.skip_reason'
const TEST_SESSION_EMPTY_REASON = 'test.session.empty_reason'
const TEST_IS_RUM_ACTIVE = 'test.is_rum_active'
const TEST_CODE_OWNERS = 'test.codeowners'
const TEST_SOURCE_FILE = 'test.source.file'
const TEST_SOURCE_START = 'test.source.start'
const TEST_SOURCE_END = 'test.source.end'
const TEST_FAILURE_SCREENSHOT_UPLOADED = 'test.failure_screenshot.uploaded'
const TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR = 'test.failure_screenshot.upload_error'
const TEST_FAILURE_VIDEO_UPLOADED = 'test.failure_video.uploaded'
const TEST_FAILURE_VIDEO_UPLOAD_ERROR = 'test.failure_video.upload_error'
const TEST_FAILURE_VIDEO_SCOPE = 'test.failure_video.scope'
const LIBRARY_VERSION = 'library_version'
const TEST_COMMAND = 'test.command'
const TEST_MODULE = 'test.module'
const TEST_SESSION_ID = 'test_session_id'
const TEST_MODULE_ID = 'test_module_id'
const TEST_SUITE_ID = 'test_suite_id'
const TEST_TOOLCHAIN = 'test.toolchain'
const TEST_SKIPPED_BY_ITR = 'test.skipped_by_itr'
// Early flake detection
const TEST_IS_NEW = 'test.is_new'
const TEST_IS_RETRY = 'test.is_retry'
const TEST_EARLY_FLAKE_ENABLED = 'test.early_flake.enabled'
const TEST_EARLY_FLAKE_ABORT_REASON = 'test.early_flake.abort_reason'
const TEST_RETRY_REASON = 'test.retry_reason'
const TEST_HAS_FAILED_ALL_RETRIES = 'test.has_failed_all_retries'
const TEST_IS_MODIFIED = 'test.is_modified'
const TEST_HAS_DYNAMIC_NAME = '_dd.has_dynamic_name'
const CI_APP_ORIGIN = 'ciapp-test'
// eslint-disable-next-line no-control-regex
const TEST_OPTIMIZATION_NAME_CONTROL_RE = /[\u0000-\u0008\v\f\u000E-\u001F\u007F-\u009F]/g
const TEST_OPTIMIZATION_NAME_WHITESPACE_RE = /\s+/g

// Matches patterns that are almost certainly runtime-generated values in test names:
// - Unix timestamps in ms (13 digits, years ~2020-2090) or s (10 digits)
// - UUIDs (8-4-4-4-12 hex)
// - ISO 8601 dates (2024-03-23) or date-times (2024-03-23T14:30)
// - Random ports on localhost, 127.0.0.1, or 0.0.0.0
// - Math.random() float values (10+ decimal digits after 0.)
const DYNAMIC_NAME_RE = new RegExp(
  String.raw`\b1[6-9]\d{8,11}\b|` +
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|' +
  String.raw`\b\d{4}-\d{2}-\d{2}|` +
  String.raw`(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{4,5}\b|` +
  String.raw`\b0\.\d{10,}`,
  'i'
)

const JEST_TEST_RUNNER = 'test.jest.test_runner'
const JEST_DISPLAY_NAME = 'test.jest.display_name'

const VITEST_POOL = 'test.vitest.pool'

const CUCUMBER_IS_PARALLEL = 'test.cucumber.is_parallel'
const MOCHA_IS_PARALLEL = 'test.mocha.is_parallel'

const TEST_ITR_TESTS_SKIPPED = '_dd.ci.itr.tests_skipped'
const TEST_ITR_SKIPPING_ENABLED = 'test.itr.tests_skipping.enabled'
const TEST_ITR_SKIPPING_TYPE = 'test.itr.tests_skipping.type'
const TEST_ITR_SKIPPING_COUNT = 'test.itr.tests_skipping.count'
const TEST_CODE_COVERAGE_ENABLED = 'test.code_coverage.enabled'
const TEST_ITR_UNSKIPPABLE = 'test.itr.unskippable'
const TEST_ITR_FORCED_RUN = 'test.itr.forced_run'
const ITR_CORRELATION_ID = 'itr_correlation_id'
const TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE = 'Test Impact Analysis skipped all tests.'

const TEST_CODE_COVERAGE_LINES_PCT = 'test.code_coverage.lines_pct'

// selenium tags
const TEST_BROWSER_DRIVER = 'test.browser.driver'
const TEST_BROWSER_DRIVER_VERSION = 'test.browser.driver_version'
const TEST_BROWSER_NAME = 'test.browser.name'
const TEST_BROWSER_VERSION = 'test.browser.version'

// jest worker variables
const JEST_WORKER_TRACE_PAYLOAD_CODE = 60
const JEST_WORKER_COVERAGE_PAYLOAD_CODE = 61
const JEST_WORKER_LOGS_PAYLOAD_CODE = 62
const JEST_WORKER_TELEMETRY_PAYLOAD_CODE = 63
const JEST_WORKER_QUARANTINE_PAYLOAD_CODE = 64

// cucumber worker variables
const CUCUMBER_WORKER_TRACE_PAYLOAD_CODE = 70
const CUCUMBER_WORKER_TELEMETRY_PAYLOAD_CODE = 71

// mocha worker variables
const MOCHA_WORKER_TRACE_PAYLOAD_CODE = 80
const MOCHA_WORKER_LOGS_PAYLOAD_CODE = 81
const MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE = 82

// playwright worker variables
const PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE = 90
const PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE = 91

// vitest worker variables
const VITEST_WORKER_TRACE_PAYLOAD_CODE = 100
const VITEST_WORKER_COVERAGE_PAYLOAD_CODE = 101
const VITEST_WORKER_LOGS_PAYLOAD_CODE = 102
const VITEST_WORKER_TELEMETRY_PAYLOAD_CODE = 103
const VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE = 104
const VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE = 105

const TEST_IS_TEST_FRAMEWORK_WORKER = 'test.is_test_framework_worker'

// Library Capabilities Tagging
const DD_CAPABILITIES_TEST_IMPACT_ANALYSIS = '_dd.library_capabilities.test_impact_analysis'
const DD_CAPABILITIES_EARLY_FLAKE_DETECTION = '_dd.library_capabilities.early_flake_detection'
const DD_CAPABILITIES_AUTO_TEST_RETRIES = '_dd.library_capabilities.auto_test_retries'
const DD_CAPABILITIES_IMPACTED_TESTS = '_dd.library_capabilities.impacted_tests'
const DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE = '_dd.library_capabilities.test_management.quarantine'
const DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE = '_dd.library_capabilities.test_management.disable'
const DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX = '_dd.library_capabilities.test_management.attempt_to_fix'
const DD_CAPABILITIES_FAILED_TEST_REPLAY = '_dd.library_capabilities.failed_test_replay'

// Library configuration request error tags
const DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS = '_dd.ci.library_configuration_error.settings'
const DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS = '_dd.ci.library_configuration_error.skippable_tests'
const DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS = '_dd.ci.library_configuration_error.known_tests'
const DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS =
  '_dd.ci.library_configuration_error.test_management_tests'

const UNSUPPORTED_TIA_FRAMEWORKS = new Set(['playwright', 'webdriverio'])
const MINIMUM_FRAMEWORK_VERSION_FOR_EFD = {
  playwright: '>=1.38.0',
}
const MINIMUM_FRAMEWORK_VERSION_FOR_IMPACTED_TESTS = {
  playwright: '>=1.38.0',
}
const MINIMUM_FRAMEWORK_VERSION_FOR_QUARANTINE = {
  playwright: '>=1.38.0',
}
const MINIMUM_FRAMEWORK_VERSION_FOR_DISABLE = {
  playwright: '>=1.38.0',
}
const MINIMUM_FRAMEWORK_VERSION_FOR_ATTEMPT_TO_FIX = {
  playwright: '>=1.38.0',
}
const MINIMUM_FRAMEWORK_VERSION_FOR_FAILED_TEST_REPLAY = {
  playwright: '>=1.38.0',
}

const LINE_LEVEL_IMPACTED_TESTS_FRAMEWORKS = new Set([
  'jest',
  'cucumber',
  'mocha',
  'playwright',
  'vitest',
  'cypress',
  'webdriverio',
])
const POSSIBLE_DEFAULT_BRANCHES = new Set(['main', 'master'])
const MAX_RELEASE_CANDIDATE_BRANCHES = 10
const GIT_DIFF_PATHS_CHUNK_SIZE = 100

const TEST_LEVEL_EVENT_TYPES = [
  'test',
  'test_suite_end',
  'test_module_end',
  'test_session_end',
]
const TEST_PARALLELIZATION_ENABLED = 'test.parallelization.enabled'
const TEST_PARALLELIZATION_PLAN_TAG_PREFIX = 'test.parallelization.plan.'
const TEST_LEVELS_METADATA = 'test_levels'
const TEST_LEVELS_METADATA_TAGS = [
  TEST_PARALLELIZATION_ENABLED,
  CI_JOB_ID,
  CI_JOB_NAME,
  CI_JOB_URL,
  CI_NODE_LABELS,
  CI_NODE_NAME,
  CI_PIPELINE_ID,
  CI_PIPELINE_NAME,
  CI_PIPELINE_DISPLAY_NAME,
  CI_PIPELINE_NUMBER,
  CI_PIPELINE_URL,
  CI_PROVIDER_NAME,
  CI_STAGE_NAME,
  CI_WORKSPACE_PATH,
  CI_GIT_MERGE_COMMIT_SHA,
  GIT_CHECKOUT_ROOT,
  GIT_CHECKOUT_IS_CUSTOM,
  GIT_BRANCH,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_AUTHOR_NAME,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_HEAD_AUTHOR_DATE,
  GIT_COMMIT_HEAD_AUTHOR_EMAIL,
  GIT_COMMIT_HEAD_AUTHOR_NAME,
  GIT_COMMIT_HEAD_COMMITTER_DATE,
  GIT_COMMIT_HEAD_COMMITTER_EMAIL,
  GIT_COMMIT_HEAD_COMMITTER_NAME,
  GIT_COMMIT_HEAD_MESSAGE,
  GIT_COMMIT_HEAD_SHA,
  GIT_COMMIT_MESSAGE,
  GIT_COMMIT_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_REPOSITORY_URL,
  GIT_TAG,
]
const TEST_RETRY_REASON_TYPES = {
  efd: 'early_flake_detection',
  atr: 'auto_test_retry',
  atf: 'attempt_to_fix',
  ext: 'external',
}

const DD_TEST_IS_USER_PROVIDED_SERVICE = '_dd.test.is_user_provided_service'

// Dynamic instrumentation - Test optimization integration tags
const DI_ERROR_DEBUG_INFO_CAPTURED = 'error.debug_info_captured'
const DI_DEBUG_ERROR_PREFIX = '_dd.debug.error'
const DI_DEBUG_ERROR_SNAPSHOT_ID_SUFFIX = 'snapshot_id'
const DI_DEBUG_ERROR_FILE_SUFFIX = 'file'
const DI_DEBUG_ERROR_LINE_SUFFIX = 'line'

// Test Management tags
const TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX = 'test.test_management.is_attempt_to_fix'
const TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION = 'test.test_management.prevent_failure_suppression'
const TEST_MANAGEMENT_NO_AUTO_RETRY = 'test.test_management.no_auto_retry'
const TEST_MANAGEMENT_IS_DISABLED = 'test.test_management.is_test_disabled'
const TEST_MANAGEMENT_IS_QUARANTINED = 'test.test_management.is_quarantined'
const TEST_MANAGEMENT_ENABLED = 'test.test_management.enabled'
const TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED = 'test.test_management.attempt_to_fix_passed'

const MAX_TEST_MANAGEMENT_REPORT_ITEMS = 5
const MAX_TEST_OPTIMIZATION_NAME_LENGTH = 160
const MAX_TEST_OPTIMIZATION_SUMMARY_ITEMS = 10
const testManagementExecutions = new Map()

// Impacted tests
const POSSIBLE_BASE_BRANCHES = ['main', 'master', 'preprod', 'prod', 'dev', 'development', 'trunk']
const BASE_LIKE_BRANCH_FILTER = /^(main|master|preprod|prod|dev|development|trunk|release\/.*|hotfix\/.*)$/

/**
 * Copies request error tags from a test session's tag map directly onto a target object.
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown> | undefined} sessionTags
 */
function assignSessionRequestErrorTags (target, sessionTags) {
  if (!sessionTags || typeof sessionTags !== 'object') return
  if (sessionTags[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS] === 'true') {
    target[DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS] = 'true'
  }
  if (sessionTags[DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS] === 'true') {
    target[DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS] = 'true'
  }
  if (sessionTags[DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS] === 'true') {
    target[DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS] = 'true'
  }
  if (sessionTags[DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS] === 'true') {
    target[DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS] = 'true'
  }
}

/**
 * Returns request error tags from a test session span for propagation to child events.
 * @param {{ context: () => { getTags?: () => Record<string, string> } } | undefined} sessionSpan
 * @returns {Record<string, string>}
 */
function getSessionRequestErrorTags (sessionSpan) {
  const sessionRequestErrorTags = {}
  assignSessionRequestErrorTags(sessionRequestErrorTags, sessionSpan?.context()?.getTags?.())
  return sessionRequestErrorTags
}

/**
 * Returns ITR skipping-enabled tags from a test session span for propagation to child events.
 * @param {{ context: () => { getTags?: () => Record<string, string> } } | undefined} sessionSpan
 * @returns {Record<string, string>}
 */
function getSessionItrSkippingEnabledTags (sessionSpan) {
  const tags = sessionSpan?.context()?.getTags?.()
  if (!tags || typeof tags !== 'object') return {}
  if (tags[TEST_ITR_SKIPPING_ENABLED] !== undefined) {
    return {
      [TEST_ITR_SKIPPING_ENABLED]: tags[TEST_ITR_SKIPPING_ENABLED],
    }
  }
  return {}
}

/**
 * Starts supported test optimization requests together when each feature is enabled.
 *
 * @param {{
 *   isKnownTestsEnabled: boolean,
 *   isTestManagementTestsEnabled: boolean,
 *   isSuitesSkippingEnabled?: boolean,
 *   isImpactedTestsEnabled?: boolean,
 *   getKnownTests: () => Promise<object>,
 *   getTestManagementTests: () => Promise<object>,
 *   getSkippableSuites?: () => Promise<object>,
 *   getModifiedFiles?: () => Promise<object>
 * }} options - Test optimization request factories.
 * @returns {Promise<{
 *   knownTestsResponse?: object,
 *   testManagementTestsResponse?: object,
 *   skippableSuitesResponse?: object,
 *   modifiedFilesResponse?: object
 * }>}
 */
function getTestOptimizationRequestResults ({
  isKnownTestsEnabled,
  isTestManagementTestsEnabled,
  isSuitesSkippingEnabled,
  isImpactedTestsEnabled,
  getKnownTests,
  getTestManagementTests,
  getSkippableSuites,
  getModifiedFiles,
}) {
  const requestPromises = []
  const responseNames = []

  if (isKnownTestsEnabled) {
    addTestOptimizationRequest(requestPromises, responseNames, 'knownTestsResponse', getKnownTests)
  }

  if (isTestManagementTestsEnabled) {
    addTestOptimizationRequest(
      requestPromises,
      responseNames,
      'testManagementTestsResponse',
      getTestManagementTests
    )
  }

  if (isSuitesSkippingEnabled && getSkippableSuites) {
    addTestOptimizationRequest(requestPromises, responseNames, 'skippableSuitesResponse', getSkippableSuites)
  }

  if (isImpactedTestsEnabled && getModifiedFiles) {
    addTestOptimizationRequest(requestPromises, responseNames, 'modifiedFilesResponse', getModifiedFiles)
  }

  if (!requestPromises.length) {
    return Promise.resolve({})
  }

  return Promise.allSettled(requestPromises).then(requestResults => {
    const responses = {}

    for (let index = 0; index < requestResults.length; index++) {
      const requestResult = requestResults[index]
      responses[responseNames[index]] = requestResult.status === 'fulfilled'
        ? requestResult.value
        : { err: requestResult.reason }
    }

    return responses
  })
}

/**
 * Starts a test optimization request.
 *
 * @param {Promise<object>[]} requestPromises - Test optimization request promises.
 * @param {string[]} responseNames - Response keys matching request promises.
 * @param {string} responseName - Response key for this request.
 * @param {() => Promise<object>} getRequest - Test optimization request factory.
 */
function addTestOptimizationRequest (requestPromises, responseNames, responseName, getRequest) {
  responseNames.push(responseName)

  try {
    requestPromises.push(Promise.resolve(getRequest()))
  } catch (err) {
    requestPromises.push(Promise.reject(err))
  }
}

/**
 * Builds the internal key used to correlate a worker test with one suite execution.
 *
 * @param {string} testSuite
 * @param {string|undefined} testSuiteExecutionId
 */
function getTestSuiteExecutionKey (testSuite, testSuiteExecutionId) {
  return testSuiteExecutionId ? `${testSuite}\0${testSuiteExecutionId}` : testSuite
}

module.exports = {
  TEST_CODE_OWNERS,
  TEST_SESSION_NAME,
  TEST_FRAMEWORK,
  TEST_FRAMEWORK_ADAPTER,
  TEST_FRAMEWORK_VERSION,
  JEST_TEST_RUNNER,
  JEST_DISPLAY_NAME,
  VITEST_POOL,
  CUCUMBER_IS_PARALLEL,
  MOCHA_IS_PARALLEL,
  TEST_TYPE,
  TEST_NAME,
  TEST_SUITE,
  TEST_SUITE_EXECUTION_ID,
  getTestSuiteExecutionKey,
  TEST_STATUS,
  TEST_FINAL_STATUS,
  TEST_PARAMETERS,
  TEST_SKIP_REASON,
  TEST_SESSION_EMPTY_REASON,
  TEST_IS_RUM_ACTIVE,
  setRumTestCorrelation,
  setRumTestTags,
  setExpectedEmptyTestSessionTags,
  TEST_SOURCE_FILE,
  TEST_FAILURE_SCREENSHOT_UPLOADED,
  TEST_FAILURE_SCREENSHOT_UPLOAD_ERROR,
  TEST_FAILURE_VIDEO_UPLOADED,
  TEST_FAILURE_VIDEO_UPLOAD_ERROR,
  TEST_FAILURE_VIDEO_SCOPE,
  CI_APP_ORIGIN,
  LIBRARY_VERSION,
  JEST_WORKER_TRACE_PAYLOAD_CODE,
  JEST_WORKER_COVERAGE_PAYLOAD_CODE,
  JEST_WORKER_LOGS_PAYLOAD_CODE,
  JEST_WORKER_TELEMETRY_PAYLOAD_CODE,
  JEST_WORKER_QUARANTINE_PAYLOAD_CODE,
  CUCUMBER_WORKER_TRACE_PAYLOAD_CODE,
  CUCUMBER_WORKER_TELEMETRY_PAYLOAD_CODE,
  MOCHA_WORKER_TRACE_PAYLOAD_CODE,
  MOCHA_WORKER_LOGS_PAYLOAD_CODE,
  MOCHA_WORKER_TELEMETRY_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TRACE_PAYLOAD_CODE,
  PLAYWRIGHT_WORKER_TELEMETRY_PAYLOAD_CODE,
  VITEST_WORKER_TRACE_PAYLOAD_CODE,
  VITEST_WORKER_COVERAGE_PAYLOAD_CODE,
  VITEST_WORKER_LOGS_PAYLOAD_CODE,
  VITEST_WORKER_TELEMETRY_PAYLOAD_CODE,
  VITEST_WORKER_EFD_SUITE_ADMISSION_REQUEST_CODE,
  VITEST_WORKER_EFD_SUITE_ADMISSION_RESPONSE_CODE,
  TEST_IS_TEST_FRAMEWORK_WORKER,
  TEST_SOURCE_START,
  TEST_SOURCE_END,
  TEST_SKIPPED_BY_ITR,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_RETRY_REASON,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_IS_MODIFIED,
  TEST_HAS_DYNAMIC_NAME,
  getTestEnvironmentMetadata,
  getTestParametersString,
  finishAllTraceSpans,
  getTestParentSpan,
  isMarkedAsUnskippable,
  getTestSuitePath,
  getCodeOwnersFileEntries,
  getCodeOwnersForFilename,
  assignTestCommonTags,
  getTestCommonTags,
  getTestLevelsMetadataTags,
  getTestSessionCommonTags,
  getTestModuleCommonTags,
  getTestSuiteCommonTags,
  TEST_COMMAND,
  TEST_TOOLCHAIN,
  TEST_SESSION_ID,
  TEST_MODULE_ID,
  TEST_SUITE_ID,
  TEST_ITR_TESTS_SKIPPED,
  TEST_MODULE,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_ITR_SKIPPING_TYPE,
  TEST_ITR_SKIPPING_COUNT,
  TEST_CODE_COVERAGE_ENABLED,
  TEST_CODE_COVERAGE_LINES_PCT,
  TEST_ITR_UNSKIPPABLE,
  TEST_ITR_FORCED_RUN,
  ITR_CORRELATION_ID,
  TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE,
  addIntelligentTestRunnerSpanTags,
  getCoveredFilenamesFromCoverage,
  getCoveredFilesFromCoverage,
  getExecutableFilesFromCoverage,
  getRelativeCoverageFiles,
  getLineCoverageBitmap,
  applySkippedCoverageToCoverage,
  getTestCoverageLinesData,
  getTestCoverageLinesPercentage,
  resetCoverage,
  mergeCoverage,
  fromCoverageMapToCoverage,
  restoreCoverage,
  detachPriorSessionCoverage,
  finalizeSessionGlobalCoverage,
  getTestLocation,
  getTestSourceEnd,
  getTestEndLine,
  removeInvalidMetadata,
  parseAnnotations,
  getIsFaultyEarlyFlakeDetection,
  getFailedTestReplayPromise,
  TEST_BROWSER_DRIVER,
  TEST_BROWSER_DRIVER_VERSION,
  TEST_BROWSER_NAME,
  TEST_BROWSER_VERSION,
  getTestSessionName,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_IMPACTED_TESTS,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_FAILED_TEST_REPLAY,
  TEST_LEVEL_EVENT_TYPES,
  TEST_LEVELS_METADATA,
  TEST_RETRY_REASON_TYPES,
  getNumFromKnownTests,
  getFileAndLineNumberFromError,
  getNonDependencyStackFramesFromError,
  DI_ERROR_DEBUG_INFO_CAPTURED,
  DI_DEBUG_ERROR_PREFIX,
  DI_DEBUG_ERROR_SNAPSHOT_ID_SUFFIX,
  DI_DEBUG_ERROR_FILE_SUFFIX,
  DI_DEBUG_ERROR_LINE_SUFFIX,
  getFormattedError,
  DD_TEST_IS_USER_PROVIDED_SERVICE,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  getLibraryCapabilitiesTags,
  assignSessionRequestErrorTags,
  getSessionRequestErrorTags,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
  getSessionItrSkippingEnabledTags,
  getTestOptimizationRequestResults,
  checkShaDiscrepancies,
  getPullRequestDiff,
  getPullRequestBaseBranch,
  getPullRequestBaseBranchAsync,
  getModifiedFilesFromDiff,
  getModifiedFilesForCheckout,
  isLineLevelImpactedTestsFramework,
  isModifiedTest,
  POSSIBLE_BASE_BRANCHES,
  GIT_COMMIT_SHA,
  GIT_REPOSITORY_URL,
  DYNAMIC_NAME_RE,
  collectDynamicNamesFromTraces,
  collectTestOptimizationSummariesFromTraces,
  logDynamicNamesWarning,
  recordTestManagementExecution,
  recordAttemptToFixExecution,
  collectAttemptToFixExecutionsFromTraces,
  formatTestManagementSummary,
  formatAttemptToFixSummary,
  logAttemptToFixTestExecution,
  formatDynamicNamesSummary,
  logTestOptimizationSummary,
}

// Returns pkg manager and its version, separated by '-', e.g. npm-8.15.0 or yarn-1.22.19
function getPkgManager () {
  try {
    return getSegment(getEnvironmentVariable('npm_config_user_agent'), ' ', 0).replace('/', '-')
  } catch {
    return ''
  }
}

function validateUrl (url) {
  try {
    const urlObject = new URL(url)
    return (urlObject.protocol === 'https:' || urlObject.protocol === 'http:')
  } catch {
    return false
  }
}

/**
 * @param {TestEnvironmentMetadata} metadata
 * @returns {TestEnvironmentMetadata}
 */
function removeInvalidMetadata (metadata) {
  return Object.keys(metadata).reduce((filteredTags, tag) => {
    if (tag === GIT_REPOSITORY_URL && !validateGitRepositoryUrl(metadata[GIT_REPOSITORY_URL])) {
      log.error('Repository URL is not a valid repository URL: %s.', metadata[GIT_REPOSITORY_URL])
      return filteredTags
    }
    if ((tag === GIT_COMMIT_SHA || tag === CI_GIT_MERGE_COMMIT_SHA) && !validateGitCommitSha(metadata[tag])) {
      log.error('Git commit SHA must be a full-length git SHA: %s.', metadata[tag])
      // A malformed commit SHA is reported as provided; consumers validate it before using it for Git or requests.
      if (tag === CI_GIT_MERGE_COMMIT_SHA || !metadata[tag]) {
        return filteredTags
      }
    }
    if (tag === CI_PIPELINE_URL && !validateUrl(metadata[CI_PIPELINE_URL])) {
      return filteredTags
    }
    filteredTags[tag] = metadata[tag]
    return filteredTags
  }, {})
}

/**
 * @param {Record<string, string | undefined>} ciMetadata
 * @param {Record<string, string | undefined>} userProvidedGitMetadata
 * @param {{ gitRepositoryUrl?: string, gitCommitSHA?: string }} [gitInfo]
 */
function checkShaDiscrepancies (
  ciMetadata,
  userProvidedGitMetadata,
  gitInfo = getGitInformationDiscrepancy()
) {
  const {
    [GIT_COMMIT_SHA]: ciCommitSHA,
    [GIT_REPOSITORY_URL]: ciRepositoryUrl,
  } = ciMetadata
  const {
    [GIT_COMMIT_SHA]: userProvidedCommitSHA,
    [GIT_REPOSITORY_URL]: userProvidedRepositoryUrl,
  } = userProvidedGitMetadata
  const { gitRepositoryUrl, gitCommitSHA } = gitInfo

  const checkDiscrepancyAndSendMetrics = (
    valueExpected,
    valueDiscrepant,
    discrepancyType,
    expectedProvider,
    discrepantProvider
  ) => {
    if (valueExpected && valueDiscrepant && valueExpected !== valueDiscrepant) {
      incrementCountMetric(
        TELEMETRY_GIT_COMMIT_SHA_DISCREPANCY,
        {
          type: discrepancyType,
          expected_provider: expectedProvider,
          discrepant_provider: discrepantProvider,
        }
      )
      return true
    }
    return false
  }

  const checkConfigs = [
    // User provided vs Git metadata
    {
      v1: userProvidedRepositoryUrl,
      v2: gitRepositoryUrl,
      type: 'repository_discrepancy',
      expected: 'user_supplied',
      discrepant: 'git_client',
    },
    {
      v1: userProvidedCommitSHA,
      v2: gitCommitSHA,
      type: 'commit_discrepancy',
      expected: 'user_supplied',
      discrepant: 'git_client',
    },
    // User provided vs CI metadata
    {
      v1: userProvidedRepositoryUrl,
      v2: ciRepositoryUrl,
      type: 'repository_discrepancy',
      expected: 'user_supplied',
      discrepant: 'ci_provider',
    },
    {
      v1: userProvidedCommitSHA,
      v2: ciCommitSHA,
      type: 'commit_discrepancy',
      expected: 'user_supplied',
      discrepant: 'ci_provider',
    },
    // CI metadata vs Git metadata
    {
      v1: ciRepositoryUrl,
      v2: gitRepositoryUrl,
      type: 'repository_discrepancy',
      expected: 'git_client',
      discrepant: 'ci_provider',
    },
    {
      v1: ciCommitSHA,
      v2: gitCommitSHA,
      type: 'commit_discrepancy',
      expected: 'git_client',
      discrepant: 'ci_provider',
    },
  ]

  let gitCommitShaMatch = true
  for (const checkConfig of checkConfigs) {
    const { v1, v2, type, expected, discrepant } = checkConfig
    const discrepancy = checkDiscrepancyAndSendMetrics(v1, v2, type, expected, discrepant)
    if (discrepancy) {
      gitCommitShaMatch = false
    }
  }

  incrementCountMetric(
    TELEMETRY_GIT_SHA_MATCH,
    { matched: gitCommitShaMatch }
  )
}

/**
 * Build environment metadata for tests by merging CI, Git, runtime/OS and user-provided metadata.
 *
 * @param {string=} testFramework
 * @param {TestEnvironmentConfig=} config
 * @param {boolean=} shouldSkipGitMetadataExtraction
 * @returns {TestEnvironmentMetadata}
 */
function getTestEnvironmentMetadata (testFramework, config, shouldSkipGitMetadataExtraction = false) {
  const ciMetadata = getCIMetadata({ skipFilesystemReads: shouldSkipGitMetadataExtraction })
  const userProvidedGitMetadata = getUserProviderGitMetadata()

  let gitMetadata = {}

  // We don't execute git in test framework workers since the information is in the parent process
  // and git metadata does not affect the execution of the tests
  if (!shouldSkipGitMetadataExtraction) {
    gitMetadata = getGitMetadata({
      ciWorkspacePath: ciMetadata[CI_WORKSPACE_PATH],
      headCommitSha: ciMetadata[GIT_COMMIT_HEAD_SHA],
      pullRequestBaseBranchSha: userProvidedGitMetadata[GIT_PULL_REQUEST_BASE_BRANCH_SHA] ||
        ciMetadata[GIT_PULL_REQUEST_BASE_BRANCH_SHA],
    })

    checkShaDiscrepancies(ciMetadata, userProvidedGitMetadata, {
      gitRepositoryUrl: gitMetadata[GIT_REPOSITORY_URL],
      gitCommitSHA: gitMetadata[GIT_COMMIT_SHA],
    })
  }

  let providerMetadata = ciMetadata
  if (gitMetadata[GIT_COMMIT_SHA]) {
    providerMetadata = {}
    // Preserve workflow and PR relationships separately from the selected checkout metadata.
    for (const key of Object.keys(ciMetadata)) {
      const isPullRequestMetadata = key.startsWith('git.commit.head.') || key.startsWith('git.pull_request.')
      if (!key.startsWith('git.') || isPullRequestMetadata) {
        providerMetadata[key] = ciMetadata[key]
      }
    }
    const isMatchingDetachedCheckout = ciMetadata[CI_WORKSPACE_PATH] && gitMetadata[GIT_CHECKOUT_ROOT] &&
      gitMetadata[GIT_CHECKOUT_IS_CUSTOM] !== 'true' && !gitMetadata[GIT_BRANCH] &&
      (gitMetadata[GIT_COMMIT_SHA] === ciMetadata[GIT_COMMIT_SHA] ||
        gitMetadata[GIT_COMMIT_SHA] === ciMetadata[CI_GIT_MERGE_COMMIT_SHA])
    if (isMatchingDetachedCheckout) {
      // A detached CI checkout can use a mirror remote; CI supplies its branch, tag and canonical repository identity.
      for (const key of [GIT_BRANCH, GIT_TAG, GIT_REPOSITORY_URL]) {
        if (ciMetadata[key]) providerMetadata[key] = ciMetadata[key]
      }
    }
  }

  /** @type {TestEnvironmentMetadata} */
  const runtimeAndOSMetadata = getRuntimeAndOSMetadata()

  const metadata = {
    [TEST_FRAMEWORK]: testFramework,
    [DD_TEST_IS_USER_PROVIDED_SERVICE]: (config && config.isServiceUserProvided) ? 'true' : 'false',
    ...gitMetadata,
    ...providerMetadata,
    ...userProvidedGitMetadata,
    ...runtimeAndOSMetadata,
  }
  const explicitSha = userProvidedGitMetadata[GIT_COMMIT_SHA]
  if (explicitSha && explicitSha !== (gitMetadata[GIT_COMMIT_SHA] || ciMetadata[GIT_COMMIT_SHA])) {
    // The checkout's author, message and tag must not describe a different user-selected commit.
    for (const key of Object.keys(metadata)) {
      if ((key === GIT_TAG || (key.startsWith('git.commit.') && key !== GIT_COMMIT_SHA &&
          !key.startsWith('git.commit.head.'))) &&
          // eslint-disable-next-line prefer-object-has-own -- Cypress 6's plugin process runs on Node 12.
          !Object.prototype.hasOwnProperty.call(userProvidedGitMetadata, key)) {
        delete metadata[key]
      }
    }
  }
  if (/^(true|1)$/i.test(getEnvironmentVariable('_DD_TEST_PARALLELIZATION_ENABLED'))) {
    metadata[TEST_PARALLELIZATION_ENABLED] = 'true'
    Object.assign(metadata, getTestParallelizationPlanMetadata())
  }
  if (config && config.service) {
    metadata['service.name'] = config.service
  }
  return removeInvalidMetadata(metadata)
}

/** @returns {Record<string, string>} */
function getTestParallelizationPlanMetadata () {
  try {
    let metadataFile = getEnvironmentVariable('_DD_TEST_PARALLELIZATION_METADATA_FILE')
    if (!metadataFile) {
      // The manifest locator belongs to DDTest's artifact protocol, rather than tracer configuration.
      // eslint-disable-next-line eslint-rules/eslint-process-env
      const env = process.env
      const manifestFile = env.TEST_OPTIMIZATION_MANIFEST_FILE || env.DD_TEST_OPTIMIZATION_MANIFEST_FILE
      const planDirectory = manifestFile
        ? path.dirname(resolveRunfilePath(manifestFile, env))
        : path.join(process.cwd(), '.testoptimization')
      metadataFile = path.join(planDirectory, 'plan-metadata.json')
    }
    const { tags } = JSON.parse(fs.readFileSync(metadataFile, 'utf8'))
    if (!tags || typeof tags !== 'object' || Array.isArray(tags) ||
        Object.values(tags).some(value => typeof value !== 'string')) {
      return {}
    }
    const metadata = {}
    for (const [tag, value] of Object.entries(tags)) {
      if (tag.startsWith(TEST_PARALLELIZATION_PLAN_TAG_PREFIX) &&
          tag.length > TEST_PARALLELIZATION_PLAN_TAG_PREFIX.length && value) {
        metadata[tag] = value
      }
    }
    return metadata
  } catch (err) {
    log.debug('Failed to read DDTest plan metadata: %s', err.message)
    return {}
  }
}

function getTestParametersString (parametersByTestName, testName) {
  if (!parametersByTestName[testName]) {
    return ''
  }
  try {
    // test is invoked with each parameter set sequencially
    const testParameters = parametersByTestName[testName].shift()
    return JSON.stringify({ arguments: testParameters, metadata: {} })
  } catch {
    // We can't afford to interrupt the test if `testParameters` is not serializable to JSON,
    // so we ignore the test parameters and move on
    return ''
  }
}

/**
 * Extracts CI and Git tags that apply to every test level.
 *
 * @param {TestEnvironmentMetadata} testEnvironmentMetadata
 * @returns {Record<string, string|number>}
 */
function getTestLevelsMetadataTags (testEnvironmentMetadata) {
  const testLevelsMetadataTags = {}
  for (let i = 0; i < TEST_LEVELS_METADATA_TAGS.length; i++) {
    const key = TEST_LEVELS_METADATA_TAGS[i]
    const value = testEnvironmentMetadata[key]
    if (value !== undefined) {
      testLevelsMetadataTags[key] = value
    }
  }
  for (const [key, value] of Object.entries(testEnvironmentMetadata)) {
    if (key.startsWith(TEST_PARALLELIZATION_PLAN_TAG_PREFIX) && value !== undefined) {
      testLevelsMetadataTags[key] = value
    }
  }
  return testLevelsMetadataTags
}

function getTestTypeFromFramework (testFramework) {
  if (testFramework === 'playwright' || testFramework === 'cypress' || testFramework === 'webdriverio') {
    return 'browser'
  }
  return 'test'
}

/**
 * @param {import('../../opentracing/span')} span
 */
function finishAllTraceSpans (span) {
  for (const traceSpan of span.context()._trace.started) {
    if (traceSpan !== span && traceSpan._duration === undefined) {
      traceSpan.finish()
    }
  }
}

/**
 * @param {import('../../opentracing/span')} testSpan
 * @param {boolean|undefined} isRumActive
 * @param {string} [browserVersion]
 */
function setRumTestTags (testSpan, isRumActive, browserVersion) {
  if (isRumActive) {
    testSpan.setTag(TEST_IS_RUM_ACTIVE, 'true')
  }
  if (browserVersion) {
    testSpan.setTag(TEST_BROWSER_VERSION, browserVersion)
  }
}

/**
 * Marks a successful test session that did not execute any tests.
 *
 * @param {import('../../opentracing/span')} testSessionSpan
 * @param {import('../../opentracing/span')|undefined} testModuleSpan
 * @param {'zero_tests'|'all_tests_skipped'|'zero_test_shard'|'test_discovery'} emptyReason
 */
function setExpectedEmptyTestSessionTags (testSessionSpan, testModuleSpan, emptyReason) {
  const skipReason = emptyReason === 'test_discovery'
    ? 'Test discovery only (--list)'
    : emptyReason === 'zero_test_shard'
      ? 'No tests were assigned to this shard'
      : emptyReason === 'all_tests_skipped' ? 'All tests were skipped' : 'No tests were detected'

  for (const span of [testSessionSpan, testModuleSpan]) {
    if (!span) continue

    span.setTag(TEST_STATUS, 'skip')
    span.setTag(TEST_SKIP_REASON, skipReason)
    span.setTag(TEST_SESSION_EMPTY_REASON, emptyReason)
  }
}

/**
 * @param {RumTestCorrelationContext} context
 * @param {import('../../opentracing/span')|undefined} activeSpan
 * @returns {import('../../opentracing/span')|undefined}
 */
function setRumTestCorrelation (context, activeSpan) {
  if (!activeSpan) return

  const activeContext = activeSpan.context()
  let testSpan
  if (activeContext.getTag(SPAN_TYPE) === 'test') {
    testSpan = activeSpan
  } else {
    for (const traceSpan of activeContext._trace.started) {
      if (traceSpan.context().getTag(SPAN_TYPE) === 'test') {
        testSpan = traceSpan
        break
      }
    }
  }

  if (!testSpan) return

  context.testExecutionId = testSpan.context().toTraceId()
  setRumTestTags(testSpan, context.isRumActive, context.browserVersion)
  return testSpan
}

/**
 * Returns the synthetic parent that makes a test event the root of its trace.
 *
 * @param {import('../../tracer')} tracer
 * @param {string} [testExecutionId]
 * @returns {import('../../opentracing/span_context')}
 */
function getTestParentSpan (tracer, testExecutionId) {
  const carrier = /** @type {Record<string, unknown>} */ ({})
  writeDatadogTraceId(carrier, testExecutionId || id().toString(10))
  writeDatadogParentId(carrier, '0000000000000000')
  return tracer.extract('text_map', carrier)
}

/**
 * Assigns common test-level tags directly onto an existing span tags object.
 *
 * @param {Record<string, unknown>} target
 * @param {string} name
 * @param {string} suite
 * @param {string | undefined} version
 * @param {string} testFramework
 */
function assignTestCommonTags (target, name, suite, version, testFramework) {
  target[SPAN_TYPE] = 'test'
  target[TEST_TYPE] = getTestTypeFromFramework(testFramework)
  target[TEST_FRAMEWORK] = testFramework
  target[SAMPLING_RULE_DECISION] = 1
  target[SAMPLING_PRIORITY] = AUTO_KEEP
  target[TEST_NAME] = name
  target[TEST_SUITE] = suite
  target[RESOURCE_NAME] = `${suite}.${name}`
  target[TEST_FRAMEWORK_VERSION] = version
  target[LIBRARY_VERSION] = ddTraceVersion
}

function getTestCommonTags (name, suite, version, testFramework) {
  const tags = {}
  assignTestCommonTags(tags, name, suite, version, testFramework)
  return tags
}

/**
 * We want to make sure that test suites are reported the same way for
 * every OS, so we replace `path.sep` by `/`
 *
 * @param {string | undefined} testSuiteAbsolutePath
 * @param {string} sourceRoot
 */
function getTestSuitePath (testSuiteAbsolutePath, sourceRoot) {
  if (!testSuiteAbsolutePath) {
    return sourceRoot
  }
  const testSuitePath = testSuiteAbsolutePath === sourceRoot
    ? testSuiteAbsolutePath
    : path.relative(sourceRoot, testSuiteAbsolutePath)

  return testSuitePath.replaceAll(path.sep, '/')
}

const globalDocblockRegExp = /^\s*(\/\*\*?(.|\r?\n)*?\*\/)/
const MAX_COMMENTS_CHECKED = 10

function isMarkedAsUnskippable (test) {
  let testSource

  try {
    testSource = fs.readFileSync(test.path, 'utf8')
  } catch {
    return false
  }

  const re = globalDocblockRegExp
  re.lastIndex = 0
  let commentsChecked = 0

  while (testSource.length) {
    const match = re.exec(testSource)
    if (!match) break
    const comment = match[1]

    let docblocks
    try {
      docblocks = parse(comment)
    } catch {
      // Skip unparsable comment and continue scanning
      if (commentsChecked++ >= MAX_COMMENTS_CHECKED) {
        return false
      }
      continue
    }

    if (docblocks?.datadog) {
      try {
        // @ts-expect-error The datadog type is defined by us and may only be a string.
        return JSON.parse(docblocks.datadog).unskippable
      } catch {
        // If the @datadog block comment is present but malformed, we'll run the suite
        log.warn('@datadog block comment is malformed.')
        return true
      }
    }

    if (commentsChecked++ >= MAX_COMMENTS_CHECKED) {
      return false
    }

    // To stop as soon as no doc blocks are found, slice the source. That way the
    // regexp works by using the `^` anchor. Without it, it would continue
    // scanning the rest of the file.
    testSource = testSource.slice(match[0].length)
  }

  return false
}

const POSSIBLE_CODEOWNERS_LOCATIONS = [
  'CODEOWNERS',
  '.github/CODEOWNERS',
  'docs/CODEOWNERS',
  '.gitlab/CODEOWNERS',
]

function readCodeOwners (rootDir) {
  for (const location of POSSIBLE_CODEOWNERS_LOCATIONS) {
    try {
      return fs.readFileSync(path.join(rootDir, location)).toString()
    } catch {
      // retry with next path
    }
  }
  return ''
}

const kCodeOwnersMatcher = Symbol('codeOwnersMatcher')
const CODEOWNERS_TRIE_THRESHOLD = 8

const MATCHER_NONE = 0
const MATCHER_ANCHORED_LITERAL = 1
const MATCHER_UNANCHORED_LITERAL = 2
const MATCHER_SUFFIX = 3
const MATCHER_ROOT_WILDCARD = 4
const MATCHER_REGEX = 5

const WILDCARD_OR_ESCAPE_REGEX = /[*?\\]/

function getCodeOwnersFileEntries (rootDir) {
  let codeOwnersContent
  let usedRootDir = rootDir
  let isTriedCwd = false

  const processCwd = process.cwd()

  if (!usedRootDir || usedRootDir === processCwd) {
    usedRootDir = processCwd
    isTriedCwd = true
  }

  codeOwnersContent = readCodeOwners(usedRootDir)

  // If we haven't found CODEOWNERS in the provided root dir, we try with process.cwd()
  if (!codeOwnersContent && !isTriedCwd) {
    codeOwnersContent = readCodeOwners(processCwd)
  }

  if (!codeOwnersContent) {
    return null
  }

  const entries = []
  const lines = codeOwnersContent.split('\n')

  for (const line of lines) {
    const trimmed = getSegment(line, '#', 0).trim()
    if (trimmed === '') continue
    const [pattern, ...owners] = trimmed.split(/\s+/)
    const entry = { pattern, owners }
    setCodeOwnersMatcher(entry)
    entries.push(entry)
  }
  // Reverse because rules defined last take precedence
  return entries.reverse()
}

const codeOwnersPerEntries = new WeakMap()

/**
 * @param {string} character
 */
function escapeRegexCharacter (character) {
  return character.replaceAll(/[|\\{}()[\]^$+*?.]/g, String.raw`\$&`)
}

/**
 * @param {string} pattern
 */
function hasUnescapedWildcard (pattern) {
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]
    if (character === '\\') {
      i++
    } else if (character === '*' || character === '?') {
      return true
    }
  }
  return false
}

/**
 * @param {string} pattern
 */
function codeOwnersPatternToRegexSource (pattern) {
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]

    if (character === '\\') {
      const escapedCharacter = pattern[i + 1]
      source += escapeRegexCharacter(escapedCharacter ?? character)
      i++
    } else if (character === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i++
        }
      } else {
        source += '[^/]*'
      }
    } else if (character === '?') {
      source += '[^/]'
    } else {
      source += escapeRegexCharacter(character)
    }
  }
  return source
}

/**
 * @typedef {{
 *   kind: number,
 *   literal: string,
 *   prefix: string,
 *   segments: string[] | undefined,
 *   regex: RegExp | null,
 *   serializedOwners: string | undefined,
 *   hasSerializedOwners: boolean,
 * }} CodeOwnersMatcher
 */

/**
 * @typedef {{
 *   pattern: string,
 *   owners: string[],
 *   regex?: RegExp | null,
 * }} CodeOwnersEntry
 */

/**
 * @typedef {{
 *   index: number,
 *   matcher: CodeOwnersMatcher,
 * }} CodeOwnersWildcard
 */

/**
 * @typedef {{
 *   literalIndex: number,
 *   children: Map<string, CodeOwnersTrieNode> | undefined,
 *   wildcards: CodeOwnersWildcard[] | undefined,
 * }} CodeOwnersTrieNode
 */

/**
 * Compile a CODEOWNERS pattern into a matcher descriptor.
 * See GitHub's CODEOWNERS pattern rules:
 * https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners
 *
 * @param {string} pattern
 * @returns {CodeOwnersMatcher}
 */
function compileCodeOwnersPattern (pattern) {
  /** @type {CodeOwnersMatcher} */
  const matcher = {
    kind: MATCHER_NONE,
    literal: '',
    prefix: '',
    segments: undefined,
    regex: null,
    serializedOwners: undefined,
    hasSerializedOwners: false,
  }

  if (!pattern || pattern[0] === '!') {
    return matcher
  }

  const directoryOnly = pattern.endsWith('/')
  let normalizedPattern = pattern.replace(/^\/+/, '')
  let normalizedPatternEnd = normalizedPattern.length
  while (normalizedPatternEnd > 0 && normalizedPattern[normalizedPatternEnd - 1] === '/') normalizedPatternEnd--
  normalizedPattern = normalizedPattern.slice(0, normalizedPatternEnd)
  const anchored = pattern.startsWith('/') || normalizedPattern.includes('/')

  if (!normalizedPattern) {
    return matcher
  }

  const wildcardMatch = WILDCARD_OR_ESCAPE_REGEX.exec(normalizedPattern)

  if (wildcardMatch === null) {
    if (anchored) {
      matcher.kind = MATCHER_ANCHORED_LITERAL
      matcher.literal = normalizedPattern
      matcher.segments = normalizedPattern.split('/')
    } else {
      matcher.kind = MATCHER_UNANCHORED_LITERAL
      matcher.literal = normalizedPattern
    }
    return matcher
  }

  if (!directoryOnly) {
    if (anchored && normalizedPattern === '*') {
      matcher.kind = MATCHER_ROOT_WILDCARD
      return matcher
    }

    if (!anchored && normalizedPattern[0] === '*') {
      const suffix = normalizedPattern.slice(1)
      if (!WILDCARD_OR_ESCAPE_REGEX.test(suffix)) {
        matcher.kind = MATCHER_SUFFIX
        matcher.literal = suffix
        return matcher
      }
    }
  }

  const lastSlashIndex = normalizedPattern.lastIndexOf('/')
  const lastSegment = lastSlashIndex === -1 ? normalizedPattern : normalizedPattern.slice(lastSlashIndex + 1)
  const descendantSuffix = directoryOnly || !hasUnescapedWildcard(lastSegment) ? '(?:/.*)?' : ''
  const patternSource = codeOwnersPatternToRegexSource(normalizedPattern)
  const regexSource = anchored
    ? `^${patternSource}${descendantSuffix}$`
    : `(?:^|/)${patternSource}${descendantSuffix}$`

  matcher.kind = MATCHER_REGEX
  matcher.regex = new RegExp(regexSource)

  if (anchored && wildcardMatch.index > 0) {
    const literalPrefix = normalizedPattern.slice(0, wildcardMatch.index)
    matcher.prefix = literalPrefix
    const prefixSlashIndex = literalPrefix.lastIndexOf('/')
    if (prefixSlashIndex > 0) {
      matcher.segments = literalPrefix.slice(0, prefixSlashIndex).split('/')
    }
  }

  return matcher
}

/**
 * @param {CodeOwnersEntry} entry
 * @returns {CodeOwnersMatcher}
 */
function setCodeOwnersMatcher (entry) {
  let matcher
  if (entry.regex === undefined) {
    matcher = compileCodeOwnersPattern(entry.pattern)
  } else {
    matcher = {
      kind: entry.regex ? MATCHER_REGEX : MATCHER_NONE,
      literal: '',
      prefix: '',
      segments: undefined,
      regex: entry.regex || null,
      serializedOwners: undefined,
      hasSerializedOwners: false,
    }
  }

  Object.defineProperty(entry, kCodeOwnersMatcher, {
    configurable: true,
    value: matcher,
    writable: true,
  })
  return matcher
}

/**
 * @param {string} filename
 */
function normalizeCodeOwnersFilename (filename) {
  let normalized = filename.includes('\\') ? filename.replaceAll('\\', '/') : filename
  if (normalized.charCodeAt(0) === 47) {
    let start = 1
    while (start < normalized.length && normalized.charCodeAt(start) === 47) {
      start++
    }
    normalized = normalized.slice(start)
  }
  return normalized
}

/**
 * @param {CodeOwnersMatcher} matcher
 * @param {string} normalizedFilename
 */
function isCodeOwnersMatcherMatch (matcher, normalizedFilename) {
  switch (matcher.kind) {
    case MATCHER_NONE:
      return false
    case MATCHER_ANCHORED_LITERAL: {
      const { literal } = matcher
      return normalizedFilename === literal ||
        (normalizedFilename.startsWith(literal) && normalizedFilename.charCodeAt(literal.length) === 47)
    }
    case MATCHER_UNANCHORED_LITERAL: {
      const { literal } = matcher
      const literalLength = literal.length
      const filenameLength = normalizedFilename.length
      let index = normalizedFilename.indexOf(literal)
      while (index !== -1) {
        const validStart = index === 0 || normalizedFilename.charCodeAt(index - 1) === 47
        const end = index + literalLength
        const validEnd = end === filenameLength || normalizedFilename.charCodeAt(end) === 47
        if (validStart && validEnd) {
          return true
        }
        index = normalizedFilename.indexOf(literal, index + 1)
      }
      return false
    }
    case MATCHER_SUFFIX:
      return normalizedFilename.endsWith(matcher.literal)
    case MATCHER_ROOT_WILDCARD:
      return !normalizedFilename.includes('/')
    case MATCHER_REGEX: {
      const { prefix, regex } = matcher
      if (prefix.length > 0 && !normalizedFilename.startsWith(prefix)) {
        return false
      }
      return regex.test(normalizedFilename)
    }
    default:
      return false
  }
}

/**
 * @param {CodeOwnersEntry} entry
 * @param {CodeOwnersMatcher} matcher
 */
function getSerializedOwners (entry, matcher) {
  if (!matcher.hasSerializedOwners) {
    matcher.serializedOwners = JSON.stringify(entry.owners)
    matcher.hasSerializedOwners = true
  }
  return matcher.serializedOwners
}

/**
 * @returns {CodeOwnersTrieNode}
 */
function createCodeOwnersTrieNode () {
  return {
    literalIndex: Infinity,
    children: undefined,
    wildcards: undefined,
  }
}

/**
 * Build a path-segment trie over reversed CODEOWNERS entries so anchored rules
 * resolve in O(path depth) while preserving exact first-match precedence.
 *
 * @param {CodeOwnersEntry[]} entries
 * @returns {CodeOwnersTrieNode}
 */
function buildCodeOwnersIndex (entries) {
  const root = createCodeOwnersTrieNode()

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    let matcher
    try {
      matcher = entry[kCodeOwnersMatcher]
      if (matcher === undefined) {
        matcher = setCodeOwnersMatcher(entry)
      }
    } catch {
      // Match original loop semantics: an invalid entry terminates the scan with null.
      break
    }

    if (matcher.kind === MATCHER_NONE) {
      continue
    }

    let node = root
    const { segments } = matcher
    if (segments !== undefined) {
      for (let s = 0; s < segments.length; s++) {
        const segment = segments[s]
        if (node.children === undefined) {
          node.children = new Map()
        }
        let child = node.children.get(segment)
        if (child === undefined) {
          child = createCodeOwnersTrieNode()
          node.children.set(segment, child)
        }
        node = child
      }
    }

    if (matcher.kind === MATCHER_ANCHORED_LITERAL) {
      if (i < node.literalIndex) {
        node.literalIndex = i
      }
    } else {
      if (node.wildcards === undefined) {
        node.wildcards = []
      }
      node.wildcards.push({ index: i, matcher })
    }
  }

  return root
}

/**
 * @param {CodeOwnersWildcard[]} wildcards
 * @param {string} normalizedFilename
 * @param {number} bestIndex
 */
function matchNodeWildcards (wildcards, normalizedFilename, bestIndex) {
  for (let i = 0; i < wildcards.length; i++) {
    const wildcard = wildcards[i]
    if (wildcard.index >= bestIndex) {
      break
    }
    if (isCodeOwnersMatcherMatch(wildcard.matcher, normalizedFilename)) {
      return wildcard.index
    }
  }
  return bestIndex
}

/**
 * @param {CodeOwnersTrieNode} root
 * @param {string} normalizedFilename
 * @param {number} entriesLength
 */
function findMatchingCodeOwnersIndex (root, normalizedFilename, entriesLength) {
  let node = root
  let bestIndex = entriesLength

  if (node.wildcards !== undefined) {
    bestIndex = matchNodeWildcards(node.wildcards, normalizedFilename, bestIndex)
    if (bestIndex === 0) {
      return 0
    }
  }

  if (node.children !== undefined && normalizedFilename.length > 0) {
    let start = 0
    const len = normalizedFilename.length
    while (start <= len) {
      const slashIndex = normalizedFilename.indexOf('/', start)
      const segment = slashIndex === -1
        ? (start === 0 ? normalizedFilename : normalizedFilename.slice(start))
        : normalizedFilename.slice(start, slashIndex)

      node = node.children.get(segment)
      if (node === undefined) {
        break
      }

      if (node.literalIndex < bestIndex) {
        bestIndex = node.literalIndex
      }

      if (node.wildcards !== undefined) {
        bestIndex = matchNodeWildcards(node.wildcards, normalizedFilename, bestIndex)
      }

      if (bestIndex === 0 || node.children === undefined || slashIndex === -1) {
        break
      }

      start = slashIndex + 1
    }
  }

  return bestIndex < entriesLength ? bestIndex : -1
}

function getCodeOwnersForFilename (filename, entries) {
  if (!entries) {
    return null
  }
  let state = codeOwnersPerEntries.get(entries)

  if (!state) {
    state = { cache: new Map(), trieRoot: undefined }
    codeOwnersPerEntries.set(entries, state)
  } else if (state.cache.has(filename)) {
    return state.cache.get(filename)
  }

  if (!filename || typeof filename !== 'string') {
    state.cache.set(filename, null)
    return null
  }

  const normalizedFilename = normalizeCodeOwnersFilename(filename)

  if (entries.length >= CODEOWNERS_TRIE_THRESHOLD) {
    if (state.trieRoot === undefined) {
      state.trieRoot = buildCodeOwnersIndex(entries)
    }

    try {
      const matchIndex = findMatchingCodeOwnersIndex(state.trieRoot, normalizedFilename, entries.length)
      if (matchIndex !== -1) {
        const entry = entries[matchIndex]
        const codeOwners = getSerializedOwners(entry, entry[kCodeOwnersMatcher])
        state.cache.set(filename, codeOwners)
        return codeOwners
      }
    } catch {
      state.cache.set(filename, null)
      return null
    }

    state.cache.set(filename, null)
    return null
  }

  for (let i = 0; i < entries.length; i++) {
    try {
      const entry = entries[i]
      const matcher = entry[kCodeOwnersMatcher] ?? setCodeOwnersMatcher(entry)
      if (isCodeOwnersMatcherMatch(matcher, normalizedFilename)) {
        const codeOwners = getSerializedOwners(entry, matcher)
        state.cache.set(filename, codeOwners)
        return codeOwners
      }
    } catch {
      state.cache.set(filename, null)
      return null
    }
  }
  state.cache.set(filename, null)
  return null
}

function getTestLevelCommonTags (command, testFrameworkVersion, testFramework) {
  return {
    [TEST_FRAMEWORK]: testFramework,
    [TEST_FRAMEWORK_VERSION]: testFrameworkVersion,
    [LIBRARY_VERSION]: ddTraceVersion,
    [TEST_TYPE]: getTestTypeFromFramework(testFramework),
  }
}

function getTestSessionCommonTags (command, testFrameworkVersion, testFramework) {
  return {
    [SPAN_TYPE]: 'test_session_end',
    [RESOURCE_NAME]: `test_session.${command}`,
    [TEST_MODULE]: testFramework,
    [TEST_TOOLCHAIN]: getPkgManager(),
    ...getTestLevelCommonTags(command, testFrameworkVersion, testFramework),
  }
}

function getTestModuleCommonTags (command, testFrameworkVersion, testFramework) {
  return {
    [SPAN_TYPE]: 'test_module_end',
    [RESOURCE_NAME]: `test_module.${command}`,
    [TEST_MODULE]: testFramework,
    ...getTestLevelCommonTags(command, testFrameworkVersion, testFramework),
  }
}

function getTestSuiteCommonTags (command, testFrameworkVersion, testSuite, testFramework) {
  return {
    [SPAN_TYPE]: 'test_suite_end',
    [RESOURCE_NAME]: `test_suite.${testSuite}`,
    [TEST_MODULE]: testFramework,
    [TEST_SUITE]: testSuite,
    ...getTestLevelCommonTags(command, testFrameworkVersion, testFramework),
  }
}

function addIntelligentTestRunnerSpanTags (
  testSessionSpan,
  testModuleSpan,
  {
    isSuitesSkipped,
    isSuitesSkippingEnabled,
    isCodeCoverageEnabled,
    testCodeCoverageLinesTotal,
    skippingCount,
    skippingType = 'suite',
    hasUnskippableSuites,
    hasForcedToRunSuites,
  }
) {
  testSessionSpan.setTag(TEST_ITR_TESTS_SKIPPED, isSuitesSkipped ? 'true' : 'false')
  testSessionSpan.setTag(TEST_ITR_SKIPPING_ENABLED, isSuitesSkippingEnabled ? 'true' : 'false')
  testSessionSpan.setTag(TEST_ITR_SKIPPING_TYPE, skippingType)
  testSessionSpan.setTag(TEST_ITR_SKIPPING_COUNT, skippingCount)
  testSessionSpan.setTag(TEST_CODE_COVERAGE_ENABLED, isCodeCoverageEnabled ? 'true' : 'false')

  testModuleSpan.setTag(TEST_ITR_TESTS_SKIPPED, isSuitesSkipped ? 'true' : 'false')
  testModuleSpan.setTag(TEST_ITR_SKIPPING_ENABLED, isSuitesSkippingEnabled ? 'true' : 'false')
  testModuleSpan.setTag(TEST_ITR_SKIPPING_TYPE, skippingType)
  testModuleSpan.setTag(TEST_ITR_SKIPPING_COUNT, skippingCount)
  testModuleSpan.setTag(TEST_CODE_COVERAGE_ENABLED, isCodeCoverageEnabled ? 'true' : 'false')

  if (hasUnskippableSuites) {
    testSessionSpan.setTag(TEST_ITR_UNSKIPPABLE, 'true')
    testModuleSpan.setTag(TEST_ITR_UNSKIPPABLE, 'true')
  }
  if (hasForcedToRunSuites) {
    testSessionSpan.setTag(TEST_ITR_FORCED_RUN, 'true')
    testModuleSpan.setTag(TEST_ITR_FORCED_RUN, 'true')
  }

  // This will not be reported unless the user has manually added code coverage.
  // This is always the case for Mocha and Cucumber, but not for Jest.
  if (testCodeCoverageLinesTotal !== undefined) {
    testSessionSpan.setTag(TEST_CODE_COVERAGE_LINES_PCT, testCodeCoverageLinesTotal)
    testModuleSpan.setTag(TEST_CODE_COVERAGE_LINES_PCT, testCodeCoverageLinesTotal)
  }
}

function getCoveredFilenamesFromCoverage (coverage) {
  return getCoveredFilesFromCoverage(coverage).map(({ filename }) => filename)
}

function getCoverageMap (coverage) {
  if (coverage?.files && coverage.fileCoverageFor) {
    return coverage
  }
  return istanbul.createCoverageMap(coverage)
}

function getCoveredFilesFromCoverage (coverage) {
  return getCoverageFiles(coverage, true)
}

function getExecutableFilesFromCoverage (coverage) {
  return getCoverageFiles(coverage, false)
}

/**
 * For Istanbul's nonnegative counters, any hit on a line is equivalent to taking
 * the maximum per line. Other providers may define line coverage differently.
 * @param {import('istanbul-lib-coverage').FileCoverage} file
 */
function getIstanbulStatementData (file) {
  if (file.getLineCoverage === istanbul.classes.FileCoverage.prototype.getLineCoverage) return file.data
}

/**
 * @param {object} coverage
 * @param {boolean} onlyCoveredLines
 */
function getCoverageFiles (coverage, onlyCoveredLines) {
  const coverageMap = getCoverageMap(coverage)
  const coverageFiles = []

  for (const filename of coverageMap.files()) {
    const fileCoverage = coverageMap.fileCoverageFor(filename)
    const data = getIstanbulStatementData(fileCoverage)
    const hits = data?.s ?? fileCoverage.getLineCoverage()
    const bitmap = getLineCoverageBitmap(hits, onlyCoveredLines, data?.statementMap)
    if (bitmap) {
      coverageFiles.push({ filename, bitmap })
    }
  }

  return coverageFiles
}

function getRelativeCoverageFiles (coverageFiles, rootDir) {
  return coverageFiles.map(({ filename, bitmap }) => ({
    filename: getTestSuitePath(filename, rootDir),
    bitmap,
  }))
}

/**
 * @param {string} id
 * @param {FileCoverageData['statementMap']} [statementMap]
 */
function getCoverageLine (id, statementMap) {
  const line = Number(statementMap ? statementMap[id]?.start?.line : id)
  return Number.isSafeInteger(line) && line > 0 ? line : 0
}

/**
 * @param {Record<string, number>} hits
 * @param {boolean} [onlyCoveredLines]
 * @param {FileCoverageData['statementMap']} [statementMap] When hits are keyed by statement ID instead of line.
 */
function getLineCoverageBitmap (hits, onlyCoveredLines = false, statementMap) {
  let maxLine = 0
  const lines = []

  for (const id of Object.keys(hits)) {
    if (onlyCoveredLines && !hits[id]) continue

    const lineNumber = getCoverageLine(id, statementMap)
    if (!lineNumber) continue

    lines.push(lineNumber)
    if (lineNumber > maxLine) {
      maxLine = lineNumber
    }
  }

  if (maxLine === 0) return

  const bitmap = Buffer.alloc(Math.ceil((maxLine + 1) / 8))
  for (const lineNumber of lines) {
    bitmap[lineNumber >> 3] |= 1 << (lineNumber % 8)
  }

  return bitmap
}

/** @param {import('istanbul-lib-coverage').FileCoverage} fileCoverage */
function getLineCoverageBitmaps (fileCoverage) {
  const data = getIstanbulStatementData(fileCoverage)
  const hits = data?.s ?? fileCoverage.getLineCoverage()
  const statementMap = data?.statementMap
  const ids = Object.keys(hits)
  let maxLine = 0

  for (const id of ids) {
    const line = getCoverageLine(id, statementMap)
    if (line > maxLine) maxLine = line
  }
  if (maxLine === 0) return {}

  const length = Math.ceil((maxLine + 1) / 8)
  const coveredBitmap = Buffer.alloc(length)
  const executableBitmap = Buffer.alloc(length)
  for (const id of ids) {
    const lineNumber = getCoverageLine(id, statementMap)
    if (!lineNumber) continue

    const byteIndex = lineNumber >> 3
    const bit = 1 << (lineNumber % 8)
    executableBitmap[byteIndex] |= bit
    if (hits[id]) coveredBitmap[byteIndex] |= bit
  }

  return { coveredBitmap, executableBitmap }
}

function mergeCoverageBitmaps (targetBitmap, bitmap) {
  if (!targetBitmap) {
    return Buffer.from(bitmap)
  }

  if (targetBitmap.length < bitmap.length) {
    const biggerBitmap = Buffer.alloc(bitmap.length)
    targetBitmap.copy(biggerBitmap)
    targetBitmap = biggerBitmap
  }

  for (let i = 0; i < bitmap.length; i++) {
    targetBitmap[i] |= bitmap[i]
  }

  return targetBitmap
}

function countBitmapBits (bitmap) {
  let count = 0

  for (const byte of bitmap) {
    let value = byte
    while (value) {
      value &= value - 1
      count++
    }
  }

  return count
}

function countCoveredExecutableBits (coveredBitmap, executableBitmap) {
  if (!coveredBitmap) return 0

  let count = 0
  const length = Math.min(coveredBitmap.length, executableBitmap.length)

  for (let i = 0; i < length; i++) {
    let value = coveredBitmap[i] & executableBitmap[i]
    while (value) {
      value &= value - 1
      count++
    }
  }

  return count
}

function getCoverageFileBitmap (bitmap) {
  if (!bitmap) return
  if (Buffer.isBuffer(bitmap)) return bitmap
  if (ArrayBuffer.isView(bitmap)) {
    return Buffer.from(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength)
  }
  if (typeof bitmap === 'string') {
    return Buffer.from(bitmap, 'base64')
  }
}

function addSkippedCoverageToMap (skippedCoverage, targetMap) {
  if (!skippedCoverage) return

  for (const [filename, bitmap] of Object.entries(skippedCoverage)) {
    const coverageBitmap = getCoverageFileBitmap(bitmap)
    if (!coverageBitmap) continue
    targetMap.set(filename, mergeCoverageBitmaps(targetMap.get(filename), coverageBitmap))
  }
}

/**
 * Calculates line coverage and optionally returns executable-line coverage files in the same traversal.
 * @param {object} coverage
 * @param {object} [skippedCoverage]
 * @param {string} [rootDir]
 * @param {boolean} [includeExecutableFiles]
 * @returns {{ percentage: number, executableFiles?: Array<{ filename: string, bitmap: Buffer }> }}
 */
function getTestCoverageLinesData (coverage, skippedCoverage, rootDir, includeExecutableFiles = false) {
  const coverageMap = getCoverageMap(coverage)
  const skippedCoverageByFilename = getSkippedCoverageByFilename(skippedCoverage)
  const coverageByFilename = new Map()
  const executableFiles = includeExecutableFiles ? [] : undefined

  for (const filename of coverageMap.files()) {
    const fileCoverage = coverageMap.fileCoverageFor(filename)
    const { coveredBitmap, executableBitmap } = getLineCoverageBitmaps(fileCoverage)
    if (!executableBitmap) continue

    const relativeFilename = rootDir ? getTestSuitePath(filename, rootDir) : filename
    const existingCoverage = coverageByFilename.get(relativeFilename)
    if (existingCoverage) {
      existingCoverage.coveredBitmap = mergeCoverageBitmaps(existingCoverage.coveredBitmap, coveredBitmap)
      existingCoverage.executableBitmap = mergeCoverageBitmaps(existingCoverage.executableBitmap, executableBitmap)
    } else {
      coverageByFilename.set(relativeFilename, { coveredBitmap, executableBitmap })
    }
  }

  let totalExecutableLines = 0
  let totalCoveredLines = 0
  for (const [filename, { coveredBitmap, executableBitmap }] of coverageByFilename) {
    const skippedBitmap = skippedCoverageByFilename.get(filename)
    const combinedCoveredBitmap = skippedBitmap
      ? mergeCoverageBitmaps(coveredBitmap, skippedBitmap)
      : coveredBitmap
    totalExecutableLines += countBitmapBits(executableBitmap)
    totalCoveredLines += countCoveredExecutableBits(combinedCoveredBitmap, executableBitmap)
    if (executableFiles) {
      executableFiles.push({ filename, bitmap: executableBitmap })
    }
  }

  const percentage = totalExecutableLines === 0
    ? 0
    : Math.floor((totalCoveredLines / totalExecutableLines) * 10_000) / 100
  return { percentage, executableFiles }
}

function getTestCoverageLinesPercentage (coverage, skippedCoverage, rootDir) {
  return getTestCoverageLinesData(coverage, skippedCoverage, rootDir).percentage
}

function isLineCoveredByBitmap (bitmap, line) {
  if (!Number.isSafeInteger(line) || line <= 0) return false

  const byteIndex = line >> 3
  return byteIndex < bitmap.length && !!(bitmap[byteIndex] & (1 << (line % 8)))
}

function getSkippedCoverageByFilename (skippedCoverage) {
  const skippedCoverageByFilename = new Map()
  addSkippedCoverageToMap(skippedCoverage, skippedCoverageByFilename)
  return skippedCoverageByFilename
}

function applySkippedCoverageToFileCoverage (fileCoverage, skippedBitmap) {
  let updated = false
  for (const [statementId, statementLocation] of Object.entries(fileCoverage.data.statementMap)) {
    const startLine = statementLocation?.start?.line
    if (!isLineCoveredByBitmap(skippedBitmap, startLine) || fileCoverage.data.s[statementId] > 0) continue

    fileCoverage.data.s[statementId] = 1
    updated = true
  }
  return updated
}

/**
 * Applies backend skipped-suite coverage to an Istanbul coverage map.
 * @param {object} coverage
 * @param {object} skippedCoverage
 * @param {string} [rootDir]
 */
function applySkippedCoverageToCoverage (coverage, skippedCoverage, rootDir) {
  const skippedCoverageByFilename = getSkippedCoverageByFilename(skippedCoverage)
  if (skippedCoverageByFilename.size === 0) return false

  const coverageMap = getCoverageMap(coverage)
  let matched = false

  for (const filename of coverageMap.files()) {
    const relativeFilename = rootDir ? getTestSuitePath(filename, rootDir) : filename
    const skippedBitmap = skippedCoverageByFilename.get(relativeFilename)
    if (!skippedBitmap) continue

    const fileCoverage = coverageMap.fileCoverageFor(filename)
    applySkippedCoverageToFileCoverage(fileCoverage, skippedBitmap)
    matched = true
  }

  return matched
}

function resetCoverage (coverage) {
  const coverageMap = istanbul.createCoverageMap(coverage)

  return coverageMap
    .files()
    .forEach(filename => {
      const fileCoverage = coverageMap.fileCoverageFor(filename)
      fileCoverage.resetHits()
    })
}

/**
 * Istanbul keeps the original location objects when merging but can renumber or
 * coalesce their IDs. Only reuse IDs when every counter still maps to the same item.
 * @param {Record<string, number | number[]>} sourceHits
 * @param {Record<string, number | number[]>} targetHits
 * @param {Record<string, object>} sourceMap
 * @param {Record<string, object>} targetMap
 */
function getMatchingCounterIds (sourceHits, targetHits, sourceMap, targetMap) {
  const ids = Object.keys(sourceHits)
  if (ids.length !== Object.keys(targetHits).length) return
  for (const id of ids) {
    if (!Object.hasOwn(targetHits, id) || !sourceMap[id] || sourceMap[id] !== targetMap[id]) return
  }
  return ids
}

/**
 * @param {FileCoverageData} source
 * @param {FileCoverageData} target
 */
function tryMergeCoverageById (source, target) {
  if (source.path !== target.path || source.all || target.all || source.bT || target.bT) return false

  const statements = getMatchingCounterIds(source.s, target.s, source.statementMap, target.statementMap)
  if (!statements) return false
  const functions = getMatchingCounterIds(source.f, target.f, source.fnMap, target.fnMap)
  if (!functions) return false
  const branches = getMatchingCounterIds(source.b, target.b, source.branchMap, target.branchMap)
  if (!branches) return false

  for (const id of statements) target.s[id] += source.s[id]
  for (const id of functions) target.f[id] += source.f[id]
  for (const id of branches) {
    const counts = target.b[id]
    const hits = source.b[id]
    for (let i = 0; i < counts.length; i++) counts[i] += hits[i] || 0
  }
  return true
}

function mergeCoverage (coverage, targetCoverage) {
  const coverageMap = istanbul.createCoverageMap(coverage)
  return coverageMap
    .files()
    .forEach(filename => {
      const fileCoverage = coverageMap.fileCoverageFor(filename)

      // If the fileCoverage is not there for this filename,
      // we create it to force a merge between the fileCoverages
      // instead of a reference assignment (which would not work if the coverage is reset later on)
      const existing = targetCoverage.data[filename]
      if (!existing) {
        targetCoverage.addFileCoverage(istanbul.createFileCoverage(filename))
      } else if (tryMergeCoverageById(fileCoverage.data, existing.data)) {
        return
      }
      targetCoverage.addFileCoverage(fileCoverage)
      const targetFileCoverage = targetCoverage.fileCoverageFor(filename)

      // branches (.b) are copied by reference, so `resetHits` affects the copy, so we need to copy it manually
      for (const [key, value] of Object.entries(targetFileCoverage.data.b)) {
        targetFileCoverage.data.b[key] = [...value]
      }
    })
}

function fromCoverageMapToCoverage (coverageMap) {
  return Object.entries(coverageMap.data).reduce((acc, [filename, fileCoverage]) => {
    acc[filename] = fileCoverage.data
    return acc
  }, {})
}

/**
 * @typedef {{ line: number, column: number }} CoveragePosition
 * @typedef {{ start: CoveragePosition, end: CoveragePosition }} CoverageLocation
 * @typedef {{
 *   path: string,
 *   statementMap: Record<string, CoverageLocation>,
 *   fnMap: Record<string, { loc?: CoverageLocation }>,
 *   branchMap: Record<string, { locations?: CoverageLocation[] }>,
 *   s: Record<string, number>,
 *   f: Record<string, number>,
 *   b: Record<string, number[]>,
 *   bT?: Record<string, number[]>,
 *   all?: boolean,
 * }} FileCoverageData
 * @typedef {{ priorCoverageMap: object, appliedToGlobal: boolean }} PriorSessionCoverageEntry
 */

// Tracks cumulative totals from completed in-process sessions per live global coverage object
// so reruns can start from clean per-suite counters without detaching live Istanbul objects.
const priorSessionCoverageByGlobal = new WeakMap()

/**
 * @param {FileCoverageData} data
 * @returns {FileCoverageData}
 */
function cloneFileCoverageData (data) {
  const cloned = {
    ...data,
    s: data.s ? { ...data.s } : {},
    f: data.f ? { ...data.f } : {},
    b: {},
  }
  if (data.b) {
    for (const [key, branches] of Object.entries(data.b)) {
      cloned.b[key] = Array.isArray(branches) ? [...branches] : branches
    }
  }
  if (data.bT) {
    cloned.bT = {}
    for (const [key, branches] of Object.entries(data.bT)) {
      cloned.bT[key] = Array.isArray(branches) ? [...branches] : branches
    }
  }
  return cloned
}

/**
 * @param {object} sourceCoverageMap
 * @param {object} targetCoverageMap
 */
function mergeCoverageMaps (sourceCoverageMap, targetCoverageMap) {
  for (const filename of sourceCoverageMap.files()) {
    const sourceData = sourceCoverageMap.fileCoverageFor(filename).data
    const existing = targetCoverageMap.data[filename]
    if (!existing) {
      targetCoverageMap.addFileCoverage(cloneFileCoverageData(sourceData))
    } else if (existing.data.all === true && sourceData.all !== true) {
      targetCoverageMap.data[filename] = istanbul.createFileCoverage(cloneFileCoverageData(sourceData))
    } else {
      targetCoverageMap.addFileCoverage(cloneFileCoverageData(sourceData))
    }
  }
}

/**
 * @param {CoverageLocation | undefined} aLoc
 * @param {CoverageLocation | undefined} bLoc
 */
function hasSameCoverageLoc (aLoc, bLoc) {
  if (!aLoc?.start || !aLoc?.end || !bLoc?.start || !bLoc?.end) return false
  return aLoc.start.line === bLoc.start.line &&
    aLoc.start.column === bLoc.start.column &&
    aLoc.end.line === bLoc.end.line &&
    aLoc.end.column === bLoc.end.column
}

/**
 * @param {CoverageLocation | undefined} loc
 */
function getCoverageLocKey (loc) {
  if (!loc?.start || !loc?.end) return
  return `${loc.start.line}|${loc.start.column}|${loc.end.line}|${loc.end.column}`
}

/**
 * @param {CoverageLocation | undefined} statementMeta
 * @returns {CoverageLocation | undefined}
 */
function getStatementMetaLoc (statementMeta) {
  return statementMeta
}

/**
 * @param {{ loc?: CoverageLocation } | undefined} fnMeta
 * @returns {CoverageLocation | undefined}
 */
function getFnMetaLoc (fnMeta) {
  return fnMeta?.loc
}

/**
 * @param {{ locations?: CoverageLocation[] } | undefined} branchMeta
 * @returns {CoverageLocation | undefined}
 */
function getBranchMetaLoc (branchMeta) {
  return branchMeta?.locations?.[0]
}

/**
 * @param {Record<string, number> | undefined} targetHits
 * @param {Record<string, unknown> | undefined} targetMap
 * @param {Record<string, number> | undefined} sourceHits
 * @param {Record<string, unknown> | undefined} sourceMap
 * @param {(meta: unknown) => CoverageLocation | undefined} getMetaLoc
 * @param {'set' | 'add' | 'subtract'} mode
 */
function applyScalarCountersInPlace (targetHits, targetMap, sourceHits, sourceMap, getMetaLoc, mode) {
  if (!targetHits || !sourceHits) return

  let sourceByLoc
  for (const key of Object.keys(targetHits)) {
    let sourceValue
    const targetLoc = getMetaLoc(targetMap?.[key])
    const directSourceLoc = getMetaLoc(sourceMap?.[key])
    if (Object.hasOwn(sourceHits, key) && (!targetLoc || hasSameCoverageLoc(targetLoc, directSourceLoc))) {
      sourceValue = sourceHits[key]
    } else if (targetLoc) {
      if (!sourceByLoc) {
        sourceByLoc = new Map()
        for (const [sourceKey, value] of Object.entries(sourceHits)) {
          const locKey = getCoverageLocKey(getMetaLoc(sourceMap?.[sourceKey]))
          if (locKey !== undefined) sourceByLoc.set(locKey, value)
        }
      }
      sourceValue = sourceByLoc.get(getCoverageLocKey(targetLoc))
    }

    if (typeof sourceValue !== 'number') continue
    if (mode === 'subtract') {
      targetHits[key] = Math.max(0, targetHits[key] - sourceValue)
    } else if (mode === 'add') {
      targetHits[key] += sourceValue
    } else {
      targetHits[key] = sourceValue
    }
  }
}

/**
 * @param {Record<string, number[]> | undefined} targetBranches
 * @param {Record<string, { locations?: CoverageLocation[] }> | undefined} targetMap
 * @param {Record<string, number[]> | undefined} sourceBranches
 * @param {Record<string, { locations?: CoverageLocation[] }> | undefined} sourceMap
 * @param {'set' | 'add' | 'subtract'} mode
 */
function applyBranchCountersInPlace (targetBranches, targetMap, sourceBranches, sourceMap, mode) {
  if (!targetBranches || !sourceBranches) return

  let sourceByLoc
  for (const key of Object.keys(targetBranches)) {
    const targetCounts = targetBranches[key]
    if (!Array.isArray(targetCounts)) continue

    let sourceCounts
    const targetLoc = getBranchMetaLoc(targetMap?.[key])
    const directSourceLoc = getBranchMetaLoc(sourceMap?.[key])
    if (Object.hasOwn(sourceBranches, key) && (!targetLoc || hasSameCoverageLoc(targetLoc, directSourceLoc))) {
      sourceCounts = sourceBranches[key]
    } else if (targetLoc) {
      if (!sourceByLoc) {
        sourceByLoc = new Map()
        for (const [sourceKey, value] of Object.entries(sourceBranches)) {
          const locKey = getCoverageLocKey(getBranchMetaLoc(sourceMap?.[sourceKey]))
          if (locKey !== undefined) sourceByLoc.set(locKey, value)
        }
      }
      sourceCounts = sourceByLoc.get(getCoverageLocKey(targetLoc))
    }

    if (!Array.isArray(sourceCounts)) continue
    for (let i = 0; i < targetCounts.length; i++) {
      const sourceValue = sourceCounts[i]
      if (typeof sourceValue !== 'number') continue
      if (mode === 'subtract') {
        targetCounts[i] = Math.max(0, targetCounts[i] - sourceValue)
      } else if (mode === 'add') {
        targetCounts[i] += sourceValue
      } else {
        targetCounts[i] = sourceValue
      }
    }
  }
}

/**
 * @param {Record<string, FileCoverageData> | undefined} targetCoverage
 * @param {object} sourceCoverageMap
 * @param {'set' | 'add' | 'subtract'} mode
 * @returns {Record<string, FileCoverageData> | undefined}
 */
function applyCoverageMapToTargetInPlace (targetCoverage, sourceCoverageMap, mode) {
  if (!targetCoverage || typeof targetCoverage !== 'object') {
    if (mode !== 'set') return targetCoverage
    const restored = {}
    for (const filename of sourceCoverageMap.files()) {
      restored[filename] = cloneFileCoverageData(sourceCoverageMap.fileCoverageFor(filename).data)
    }
    return restored
  }

  for (const filename of sourceCoverageMap.files()) {
    const sourceData = sourceCoverageMap.fileCoverageFor(filename).data
    const liveData = targetCoverage[filename]
    if (!liveData) {
      if (mode === 'set' || mode === 'add') {
        targetCoverage[filename] = cloneFileCoverageData(sourceData)
      }
      continue
    }
    if (liveData.all === true && sourceData.all !== true) {
      if (mode === 'set' || mode === 'add') {
        targetCoverage[filename] = cloneFileCoverageData(sourceData)
      }
      continue
    }
    if (mode === 'set' && sourceData.all === true && liveData.all !== true) continue

    applyScalarCountersInPlace(
      liveData.s,
      liveData.statementMap,
      sourceData.s,
      sourceData.statementMap,
      getStatementMetaLoc,
      mode
    )
    applyScalarCountersInPlace(
      liveData.f,
      liveData.fnMap,
      sourceData.f,
      sourceData.fnMap,
      getFnMetaLoc,
      mode
    )
    applyBranchCountersInPlace(liveData.b, liveData.branchMap, sourceData.b, sourceData.branchMap, mode)
    if (liveData.bT && sourceData.bT) {
      applyBranchCountersInPlace(liveData.bT, liveData.branchMap, sourceData.bT, sourceData.branchMap, mode)
    }
  }

  return targetCoverage
}

/**
 * Restores hit counts from a CoverageMap into the live global coverage object in place,
 * preserving existing file coverage and counter references used by Istanbul-instrumented modules.
 *
 * @param {Record<string, FileCoverageData> | undefined} targetCoverage
 * @param {object} sourceCoverageMap
 * @returns {Record<string, FileCoverageData>}
 */
function restoreCoverage (targetCoverage, sourceCoverageMap) {
  return applyCoverageMapToTargetInPlace(targetCoverage, sourceCoverageMap, 'set')
}

/**
 * Separates previously finalized session totals from live global coverage counters
 * before a new in-process test run starts.
 *
 * @param {Record<string, FileCoverageData> | undefined} globalCoverage
 * @returns {PriorSessionCoverageEntry | undefined}
 */
function detachPriorSessionCoverage (globalCoverage) {
  if (!globalCoverage || typeof globalCoverage !== 'object') return

  const entry = priorSessionCoverageByGlobal.get(globalCoverage)
  if (!entry || !entry.appliedToGlobal) return

  applyCoverageMapToTargetInPlace(globalCoverage, entry.priorCoverageMap, 'subtract')
  entry.appliedToGlobal = false
  return entry
}

/**
 * Updates cumulative in-process coverage totals and restores live global coverage counters in place.
 *
 * @param {Record<string, FileCoverageData> | undefined} globalCoverage
 * @param {object | undefined} sessionCoverageMap
 * @param {{
 *   hasSessionCoverage?: boolean,
 *   shouldRestoreCoverage?: boolean,
 *   detachedPriorEntry?: PriorSessionCoverageEntry,
 * }} [options]
 * @returns {Record<string, FileCoverageData> | undefined}
 */
function finalizeSessionGlobalCoverage (globalCoverage, sessionCoverageMap, {
  hasSessionCoverage = false,
  shouldRestoreCoverage = false,
  detachedPriorEntry,
} = {}) {
  const existingEntry = globalCoverage && typeof globalCoverage === 'object'
    ? priorSessionCoverageByGlobal.get(globalCoverage)
    : undefined
  const entry = detachedPriorEntry || existingEntry || {
    priorCoverageMap: istanbul.createCoverageMap(),
    appliedToGlobal: false,
  }

  let updatedCoverage = globalCoverage
  if (hasSessionCoverage && sessionCoverageMap) {
    mergeCoverageMaps(sessionCoverageMap, entry.priorCoverageMap)
    if (shouldRestoreCoverage || detachedPriorEntry || existingEntry) {
      updatedCoverage = restoreCoverage(globalCoverage, entry.priorCoverageMap)
    }
    entry.appliedToGlobal = true
  } else if (detachedPriorEntry) {
    if (globalCoverage && typeof globalCoverage === 'object') {
      try {
        mergeCoverage(globalCoverage, entry.priorCoverageMap)
        updatedCoverage = restoreCoverage(globalCoverage, entry.priorCoverageMap)
      } catch {
        // If merging current coverage fails, still add back detached prior totals in place.
        updatedCoverage = applyCoverageMapToTargetInPlace(globalCoverage, entry.priorCoverageMap, 'add')
      }
    } else {
      updatedCoverage = restoreCoverage(globalCoverage, entry.priorCoverageMap)
    }
    entry.appliedToGlobal = true
  }

  if (updatedCoverage && typeof updatedCoverage === 'object') {
    priorSessionCoverageByGlobal.set(updatedCoverage, entry)
  }

  return updatedCoverage
}

/**
 * @param {number} code
 */
function isAsciiDigit (code) {
  return code >= 0x30 && code <= 0x39
}

/**
 * Parse a V8 stack frame into its file path and 1-based line number.
 *
 * Stack text includes caller-controlled function names and can be overwritten. Scan numeric suffixes
 * right-to-left and discard V8's trailing anonymous location for eval frames.
 * @param {string} frame
 * @param {string} expectedPath A known path contained in the frame.
 * @returns {{ file: string, line: number, column?: number } | null}
 */
function parseStackFrameLocation (frame, expectedPath) {
  let pathStart = frame.lastIndexOf(expectedPath)
  while (frame.charCodeAt(pathStart - 1) !== 0x28 /* ( */ &&
        !frame.startsWith('at ', pathStart - 3) &&
        !frame.startsWith('file://', pathStart - 7)) {
    const previousPathStart = frame.lastIndexOf(expectedPath, pathStart - 1)
    if (previousPathStart === -1) break
    pathStart = previousPathStart
  }
  // ESM frames show percent-encoded file URLs, but CommonJS frames and debugger snapshots show literal file paths. A
  // Windows repository root, such as `C:/repo`, follows the third slash of `file:///`.
  const isFileUrl = frame.endsWith('file://', pathStart) || frame.endsWith('file:///', pathStart)
  const scope = frame.slice(pathStart)
  let end = scope.length
  if (scope.charCodeAt(end - 1) === 0x29 /* ) */) end--

  while (true) {
    let lastNumberStart = end
    while (lastNumberStart > 0 && isAsciiDigit(scope.charCodeAt(lastNumberStart - 1))) {
      lastNumberStart--
    }
    if (lastNumberStart === end || scope.charCodeAt(lastNumberStart - 1) !== 0x3A /* : */) {
      return null
    }
    const colonBeforeLast = lastNumberStart - 1
    let lineStart = colonBeforeLast
    while (lineStart > 0 && isAsciiDigit(scope.charCodeAt(lineStart - 1))) {
      lineStart--
    }
    if (lineStart < colonBeforeLast && scope.charCodeAt(lineStart - 1) === 0x3A /* : */) {
      const fileEnd = lineStart - 1
      const anonymousStart = fileEnd - 11
      if (scope.charCodeAt(fileEnd - 1) === 0x3E /* > */ && anonymousStart >= 3 &&
          scope.startsWith('<anonymous>', anonymousStart) &&
          scope.charCodeAt(anonymousStart - 1) === 0x20 /* space */ &&
          scope.charCodeAt(anonymousStart - 2) === 0x2C /* , */ &&
          scope.charCodeAt(anonymousStart - 3) === 0x29 /* ) */) {
        end = anonymousStart - 3
        while (scope.charCodeAt(end - 1) === 0x29 /* ) */) end--
        continue
      }
      const file = scope.slice(0, fileEnd)
      return {
        file: isFileUrl ? decodeFileUrl(file) : file,
        line: Number(scope.slice(lineStart, colonBeforeLast)),
        column: Number(scope.slice(lastNumberStart, end)),
      }
    }
    const file = scope.slice(0, colonBeforeLast)
    return { file: isFileUrl ? decodeFileUrl(file) : file, line: Number(scope.slice(lastNumberStart, end)) }
  }
}

/**
 * @param {{ stack?: string } | undefined} err
 * @param {string} testSuitePath
 */
function getTestLocation (err, testSuitePath) {
  const stack = err?.stack
  if (typeof stack !== 'string' || !testSuitePath) return
  const testFileLine = stack.split('\n').find(line => line.includes(testSuitePath))
  if (testFileLine) return parseStackFrameLocation(testFileLine, testSuitePath) ?? undefined
}

// Cucumber step definitions are callbacks in a different file from the Gherkin scenario.
function getTestEndLine (testFn, startLine = 0) {
  const source = testFn.toString()
  const lineCount = source.split('\n').length
  return startLine + lineCount - 1
}

/**
 * Gets an object of test tags from an Playwright annotations array.
 * @param {object[]} annotations - Annotations from a Playwright test.
 * @param {string} annotations[].type - Type of annotation. A string of the shape DD_TAGS[$tag_name].
 * @param {string} annotations[].description - Value of the tag.
 */
function parseAnnotations (annotations) {
  return annotations.reduce((tags, annotation) => {
    if (!annotation?.type) {
      return tags
    }
    const { type, description } = annotation
    if (type.startsWith('DD_TAGS')) {
      const regex = /^DD_TAGS\[([^\]]*)\]/
      const match = regex.exec(type)
      let tagValue = ''
      if (match) {
        tagValue = match[1]
      }
      if (tagValue) {
        tags[tagValue] = description
      }
    }
    return tags
  }, {})
}

/**
 * Combines the optional Failed Test Replay operations that must settle before a retry.
 *
 * @param {{setProbePromise?: Promise<void>, finishTestPromise?: Promise<void>}} promises
 * @returns {Promise<void>|undefined}
 */
function getFailedTestReplayPromise (promises) {
  if (promises.setProbePromise && promises.finishTestPromise) {
    return Promise.all([
      promises.setProbePromise,
      promises.finishTestPromise,
    ]).then(() => {})
  }
  return promises.setProbePromise || promises.finishTestPromise
}

function getIsFaultyEarlyFlakeDetection (projectSuites, testsBySuiteName, faultyThresholdPercentage) {
  let newSuites = 0
  for (const suite of projectSuites) {
    if (!testsBySuiteName[suite]) {
      newSuites++
    }
  }
  const newSuitesPercentage = (newSuites / projectSuites.length) * 100

  // The faulty threshold represents a percentage, but we also want to consider
  // smaller projects, where big variations in the % are more likely.
  // This is why we also check the absolute number of new suites.
  return (
    newSuites > faultyThresholdPercentage &&
    newSuitesPercentage > faultyThresholdPercentage
  )
}

function getTestSessionName (config, trimmedCommand, envTags) {
  if (config.DD_TEST_SESSION_NAME) {
    return config.DD_TEST_SESSION_NAME
  }
  const lageTestSessionName = getLageTestSessionName()
  if (lageTestSessionName) {
    return lageTestSessionName
  }
  if (envTags[CI_JOB_NAME]) {
    return `${envTags[CI_JOB_NAME]}-${trimmedCommand}`
  }
  return trimmedCommand
}

// Calculate the number of a tests from the known tests response, which has a shape like:
// { testModule1: { testSuite1: [test1, test2, test3] }, testModule2: { testSuite2: [test4, test5] } }
function getNumFromKnownTests (knownTests) {
  if (!knownTests) {
    return 0
  }

  let totalNumTests = 0

  for (const testModule of Object.values(knownTests)) {
    for (const testSuite of Object.values(testModule)) {
      totalNumTests += testSuite.length
    }
  }

  return totalNumTests
}

const DEPENDENCY_FOLDERS = [
  'node_modules',
  'node:',
  '.pnpm',
  '.yarn',
  '.pnp',
]

function getFileAndLineNumberFromError (error, repositoryRoot) {
  // Split the stack trace into individual lines
  const stackLines = error.stack.split('\n')

  // Remove potential messages on top of the stack that are not frames
  const frames = stackLines.filter(line => line.includes('at ') && line.includes(repositoryRoot))

  const topRelevantFrameIndex = frames.findIndex(line =>
    line.includes(repositoryRoot) && !DEPENDENCY_FOLDERS.some(pattern => line.includes(pattern))
  )

  if (topRelevantFrameIndex === -1) {
    return []
  }

  const topFrame = frames[topRelevantFrameIndex]
  const location = parseStackFrameLocation(topFrame, repositoryRoot)
  if (location) {
    return [location.file, location.line, topRelevantFrameIndex]
  }
  return []
}

function getNonDependencyStackFramesFromError (error, repositoryRoot) {
  if (!error?.stack) {
    return []
  }

  const stackLines = error.stack.split('\n')
  const frames = stackLines.filter(line => line.includes('at ') && line.includes(repositoryRoot))
  const locations = []

  for (const frame of frames) {
    if (DEPENDENCY_FOLDERS.some(pattern => frame.includes(pattern))) {
      continue
    }

    const location = parseStackFrameLocation(frame, repositoryRoot)
    if (location) {
      locations.push({ file: location.file, line: location.line })
    }
  }

  return locations
}

function getFormattedError (error, repositoryRoot) {
  const newError = new Error(error.message)
  if (error.stack) {
    newError.stack = error.stack.split('\n').filter(line => line.includes(repositoryRoot)).join('\n')
  }
  newError.name = error.name

  return newError
}

function isTiaSupported (testFramework) {
  return !UNSUPPORTED_TIA_FRAMEWORKS.has(testFramework)
}

function isEarlyFlakeDetectionSupported (testFramework, frameworkVersion) {
  return testFramework === 'playwright'
    ? satisfies(frameworkVersion, MINIMUM_FRAMEWORK_VERSION_FOR_EFD[testFramework])
    : true
}

function isImpactedTestsSupported (testFramework, frameworkVersion) {
  return testFramework === 'playwright'
    ? satisfies(frameworkVersion, MINIMUM_FRAMEWORK_VERSION_FOR_IMPACTED_TESTS[testFramework])
    : true
}

function isQuarantineSupported (testFramework, frameworkVersion) {
  return testFramework === 'playwright'
    ? satisfies(frameworkVersion, MINIMUM_FRAMEWORK_VERSION_FOR_QUARANTINE[testFramework])
    : true
}

function isDisableSupported (testFramework, frameworkVersion) {
  return testFramework === 'playwright'
    ? satisfies(frameworkVersion, MINIMUM_FRAMEWORK_VERSION_FOR_DISABLE[testFramework])
    : true
}

function isAttemptToFixSupported (testFramework, frameworkVersion) {
  if (testFramework === 'playwright') {
    return satisfies(frameworkVersion, MINIMUM_FRAMEWORK_VERSION_FOR_ATTEMPT_TO_FIX[testFramework])
  }

  return true
}

function isFailedTestReplaySupported (testFramework, frameworkVersion) {
  return testFramework === 'playwright'
    ? satisfies(frameworkVersion, MINIMUM_FRAMEWORK_VERSION_FOR_FAILED_TEST_REPLAY[testFramework])
    : true
}

function getLibraryCapabilitiesTags (testFramework, frameworkVersion, options = {}) {
  return {
    [DD_CAPABILITIES_TEST_IMPACT_ANALYSIS]: !options.omitTestImpactAnalysis &&
      isTiaSupported(testFramework)
      ? '1'
      : undefined,
    [DD_CAPABILITIES_EARLY_FLAKE_DETECTION]: isEarlyFlakeDetectionSupported(testFramework, frameworkVersion)
      ? '1'
      : undefined,
    [DD_CAPABILITIES_AUTO_TEST_RETRIES]: '1',
    [DD_CAPABILITIES_IMPACTED_TESTS]: isImpactedTestsSupported(testFramework, frameworkVersion)
      ? '1'
      : undefined,
    [DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE]: isQuarantineSupported(testFramework, frameworkVersion)
      ? '1'
      : undefined,
    [DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE]: isDisableSupported(testFramework, frameworkVersion)
      ? '1'
      : undefined,
    [DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX]:
      isAttemptToFixSupported(testFramework, frameworkVersion)
        ? '5'
        : undefined,
    [DD_CAPABILITIES_FAILED_TEST_REPLAY]: !options.omitFailedTestReplay &&
      isFailedTestReplaySupported(testFramework, frameworkVersion)
      ? '1'
      : undefined,
  }
}

/**
 * @param {string | undefined} testFramework
 */
function isLineLevelImpactedTestsFramework (testFramework) {
  return LINE_LEVEL_IMPACTED_TESTS_FRAMEWORKS.has(testFramework)
}

/**
 * @param {string} branch
 * @param {string} remoteName
 */
function stripRemotePrefix (branch, remoteName) {
  const prefix = `${remoteName}/`
  return branch.startsWith(prefix) ? branch.slice(prefix.length) : branch
}

/**
 * @param {string | undefined} branch
 * @param {string} remoteName
 */
function normalizeShortBranchName (branch, remoteName) {
  if (!branch) return ''
  let normalized = branch.trim()
  if (normalized.startsWith('refs/heads/')) {
    normalized = normalized.slice('refs/heads/'.length)
  } else if (normalized.startsWith(`refs/remotes/${remoteName}/`)) {
    normalized = normalized.slice(`refs/remotes/${remoteName}/`.length)
  } else if (normalized.startsWith(`${remoteName}/`)) {
    normalized = normalized.slice(remoteName.length + 1)
  }
  return normalized === 'HEAD' ? '' : normalized
}

/**
 * @param {string} branch
 * @param {string} remoteName
 * @param {string | undefined} defaultRemoteBranch
 */
function isDefaultCandidateBranch (branch, remoteName, defaultRemoteBranch) {
  const shortName = stripRemotePrefix(branch, remoteName)
  if (defaultRemoteBranch && shortName === defaultRemoteBranch) {
    return true
  }
  return POSSIBLE_DEFAULT_BRANCHES.has(shortName)
}

/**
 * @param {string[]} localBranches
 * @param {string} remoteName
 * @param {string | undefined} defaultRemoteBranch
 * @param {Set<string> | string | undefined} excludedShortBranches
 * @returns {string[]}
 */
function selectCandidateBranches (localBranches, remoteName, defaultRemoteBranch, excludedShortBranches) {
  const defaultCandidates = []
  const mainlineCandidates = []
  const releaseCandidates = []
  const seen = new Set()

  for (const branch of localBranches) {
    if (seen.has(branch)) continue
    seen.add(branch)
    const shortBranchName = stripRemotePrefix(branch, remoteName)
    const isExcluded = excludedShortBranches instanceof Set
      ? excludedShortBranches.has(shortBranchName)
      : Boolean(excludedShortBranches && shortBranchName === excludedShortBranches)
    if (isExcluded) {
      continue
    }
    const isDefault = isDefaultCandidateBranch(branch, remoteName, defaultRemoteBranch)
    if (!isDefault && !BASE_LIKE_BRANCH_FILTER.test(shortBranchName)) {
      continue
    }
    if (isDefault) {
      defaultCandidates.push(branch)
    } else if (POSSIBLE_BASE_BRANCHES.includes(shortBranchName)) {
      mainlineCandidates.push(branch)
    } else if (releaseCandidates.length < MAX_RELEASE_CANDIDATE_BRANCHES) {
      releaseCandidates.push(branch)
    }
  }

  return [...defaultCandidates, ...mainlineCandidates, ...releaseCandidates]
}

function selectBestBaseSha (evaluations, remoteName, defaultRemoteBranch) {
  let bestBranch = null
  let bestScore = Infinity
  let bestBaseSha = null
  for (const { branch, baseSha, ahead } of evaluations) {
    if (!baseSha || ahead === null || Number.isNaN(ahead)) continue
    if (
      ahead < bestScore ||
      (ahead === bestScore && isDefaultCandidateBranch(branch, remoteName, defaultRemoteBranch) &&
        (!bestBranch || !isDefaultCandidateBranch(bestBranch, remoteName, defaultRemoteBranch)))
    ) {
      bestScore = ahead
      bestBranch = branch
      bestBaseSha = baseSha
    }
  }
  return bestBaseSha
}

function getPullRequestBaseBranch (pullRequestBaseBranch, gitRoot, options) {
  const remoteName = getGitRemoteName(gitRoot)
  const sourceBranch = getSourceBranch(gitRoot)

  const candidateBranches = []
  if (pullRequestBaseBranch) {
    if (hasLocalGitObject(pullRequestBaseBranch, gitRoot)) {
      candidateBranches.push(pullRequestBaseBranch)
    } else {
      checkAndFetchBranch(pullRequestBaseBranch, remoteName, gitRoot)
      candidateBranches.push(hasLocalGitObject(pullRequestBaseBranch, gitRoot)
        ? pullRequestBaseBranch
        : `${remoteName}/${pullRequestBaseBranch}`)
    }
  } else {
    let localBranches = getLocalBranches(remoteName, gitRoot)
    const existingRemoteBranches = new Set(localBranches.map(branch => stripRemotePrefix(branch, remoteName)))
    const hasMissingBaseBranch = POSSIBLE_BASE_BRANCHES.some(branch => !existingRemoteBranches.has(branch))
    if (hasMissingBaseBranch) {
      if (checkAndFetchBranches) {
        checkAndFetchBranches(POSSIBLE_BASE_BRANCHES, remoteName, gitRoot, { existingRemoteBranches })
      } else {
        for (const branch of POSSIBLE_BASE_BRANCHES) {
          if (!existingRemoteBranches.has(branch)) {
            checkAndFetchBranch(branch, remoteName, gitRoot)
          }
        }
      }
      localBranches = getLocalBranches(remoteName, gitRoot)
    }

    const effectiveSourceBranch = normalizeShortBranchName(sourceBranch, remoteName) ||
      normalizeShortBranchName(options?.currentBranch, remoteName)
    const allCandidates = selectCandidateBranches(localBranches, remoteName)
    const excludedShortBranches = new Set()
    if (effectiveSourceBranch) {
      const matchingRemoteRef = allCandidates.find(
        branch => stripRemotePrefix(branch, remoteName) === effectiveSourceBranch &&
          !isDefaultCandidateBranch(branch, remoteName)
      )
      if (matchingRemoteRef) {
        if (typeof getRevParse === 'function') {
          const headSha = getRevParse('HEAD', gitRoot)
          const remoteSha = getRevParse(matchingRemoteRef, gitRoot)
          if (headSha && remoteSha && headSha === remoteSha) {
            excludedShortBranches.add(effectiveSourceBranch)
          }
        } else {
          excludedShortBranches.add(effectiveSourceBranch)
        }
      }
    } else if (typeof getRevParse === 'function') {
      const nonDefaultCandidates = allCandidates.filter(branch => !isDefaultCandidateBranch(branch, remoteName))
      const headSha = nonDefaultCandidates.length ? getRevParse('HEAD', gitRoot) : ''
      if (headSha) {
        for (const candidate of nonDefaultCandidates) {
          const candidateSha = getRevParse(candidate, gitRoot)
          if (candidateSha && candidateSha === headSha) {
            excludedShortBranches.add(stripRemotePrefix(candidate, remoteName))
          }
        }
      }
    }

    const filteredCandidates = excludedShortBranches.size
      ? selectCandidateBranches(localBranches, remoteName, undefined, excludedShortBranches)
      : allCandidates
    candidateBranches.push(...(filteredCandidates.length ? filteredCandidates : allCandidates))
  }

  if (candidateBranches.length === 1) {
    return getMergeBase(candidateBranches[0], sourceBranch, gitRoot) || null
  }

  const evaluations = []
  for (const candidate of candidateBranches) {
    const baseSha = getMergeBase(candidate, sourceBranch, gitRoot)
    if (!baseSha) {
      continue
    }
    const counts = getCounts(sourceBranch, candidate, gitRoot)
    if (!counts) {
      continue
    }
    if (counts.ahead === 0 && isDefaultCandidateBranch(candidate, remoteName)) {
      return baseSha
    }
    evaluations.push({ branch: candidate, baseSha, ahead: counts.ahead })
  }

  return selectBestBaseSha(evaluations, remoteName)
}

/**
 * @param {string | undefined} pullRequestBaseBranch
 * @param {string | undefined} gitRoot
 * @param {{
 *   remoteName?: string,
 *   sourceBranch?: string,
 *   currentBranch?: string,
 *   defaultRemoteBranch?: string,
 *   localOnly?: boolean,
 *   verifyShallowAncestry?: boolean,
 * }} [options]
 * @returns {Promise<string | null>}
 */
async function getPullRequestBaseBranchAsync (pullRequestBaseBranch, gitRoot, options) {
  const [remoteName, sourceBranch] = await Promise.all([
    options?.remoteName ? Promise.resolve(options.remoteName) : getGitRemoteNameAsync(gitRoot),
    options?.sourceBranch ? Promise.resolve(options.sourceBranch) : getSourceBranchAsync(gitRoot),
  ])
  const defaultRemoteBranch = options?.defaultRemoteBranch
  const localOnly = Boolean(options?.localOnly)
  const verifyShallowAncestry = Boolean(options?.verifyShallowAncestry)

  // Check shallow boundaries before computing ancestry: unshallowing only adds parents
  // (never removes them), so checking first avoids a TOCTOU race where concurrent recovery
  // clears a boundary after getMergeBaseAsync already computed an older shallow merge base.
  const resolveCandidateBase = async candidate => {
    if (verifyShallowAncestry && await hasShallowBoundaryInRangeAsync(candidate, sourceBranch, gitRoot)) {
      return null
    }
    return (await getMergeBaseAsync(candidate, sourceBranch, gitRoot)) || null
  }

  if (pullRequestBaseBranch) {
    let candidate
    if (await hasLocalGitObjectAsync(pullRequestBaseBranch, gitRoot)) {
      candidate = pullRequestBaseBranch
    } else if (localOnly) {
      const remoteRef = `${remoteName}/${pullRequestBaseBranch}`
      if (await hasLocalGitObjectAsync(remoteRef, gitRoot)) {
        candidate = remoteRef
      } else {
        return null
      }
    } else {
      await checkAndFetchBranchesAsync([pullRequestBaseBranch], remoteName, gitRoot)
      candidate = (await hasLocalGitObjectAsync(pullRequestBaseBranch, gitRoot))
        ? pullRequestBaseBranch
        : `${remoteName}/${pullRequestBaseBranch}`
    }
    return await resolveCandidateBase(candidate)
  }

  let localBranches = await getLocalBranchesAsync(remoteName, gitRoot)
  const existingRemoteBranches = new Set(localBranches.map(branch => stripRemotePrefix(branch, remoteName)))
  const branchesToProbe = defaultRemoteBranch
    ? [defaultRemoteBranch, ...POSSIBLE_BASE_BRANCHES]
    : POSSIBLE_BASE_BRANCHES
  const hasMissingBaseBranch = branchesToProbe.some(branch => !existingRemoteBranches.has(branch))
  if (hasMissingBaseBranch && !localOnly) {
    await checkAndFetchBranchesAsync(branchesToProbe, remoteName, gitRoot, { existingRemoteBranches })
    localBranches = await getLocalBranchesAsync(remoteName, gitRoot)
  }

  // Exclude the remote tracking ref for the current non-default branch when it points to HEAD
  // (e.g. CI push on release/1.0, attached or detached), while keeping default branches and
  // preserving diffing against origin/<branch> when there are unpushed local commits.
  const effectiveSourceBranch = normalizeShortBranchName(sourceBranch, remoteName) ||
    normalizeShortBranchName(options?.currentBranch, remoteName)
  const allCandidates = selectCandidateBranches(localBranches, remoteName, defaultRemoteBranch)
  const excludedShortBranches = new Set()
  if (effectiveSourceBranch) {
    const matchingRemoteRef = allCandidates.find(
      branch => stripRemotePrefix(branch, remoteName) === effectiveSourceBranch &&
        !isDefaultCandidateBranch(branch, remoteName, defaultRemoteBranch)
    )
    if (matchingRemoteRef) {
      const [headSha, remoteSha] = await Promise.all([
        getRevParseAsync('HEAD', gitRoot),
        getRevParseAsync(matchingRemoteRef, gitRoot),
      ])
      if (headSha && remoteSha && headSha === remoteSha) {
        excludedShortBranches.add(effectiveSourceBranch)
      }
    }
  } else {
    const nonDefaultCandidates = allCandidates.filter(
      branch => !isDefaultCandidateBranch(branch, remoteName, defaultRemoteBranch)
    )
    if (nonDefaultCandidates.length) {
      const headSha = await getRevParseAsync('HEAD', gitRoot)
      if (headSha) {
        const candidateShas = await Promise.all(
          nonDefaultCandidates.map(candidate => getRevParseAsync(candidate, gitRoot))
        )
        for (let i = 0; i < nonDefaultCandidates.length; i++) {
          if (candidateShas[i] && candidateShas[i] === headSha) {
            excludedShortBranches.add(stripRemotePrefix(nonDefaultCandidates[i], remoteName))
          }
        }
      }
    }
  }

  const filteredCandidates = excludedShortBranches.size
    ? selectCandidateBranches(localBranches, remoteName, defaultRemoteBranch, excludedShortBranches)
    : allCandidates
  const candidateBranches = filteredCandidates.length ? filteredCandidates : allCandidates
  if (!candidateBranches.length) {
    return null
  }
  if (candidateBranches.length === 1 && !(localOnly && hasMissingBaseBranch)) {
    return await resolveCandidateBase(candidateBranches[0])
  }

  const evaluateCandidate = async candidate => {
    if (verifyShallowAncestry && await hasShallowBoundaryInRangeAsync(candidate, sourceBranch, gitRoot)) {
      return { branch: candidate, baseSha: '', ahead: null, hasShallowBoundary: true }
    }
    const baseSha = await getMergeBaseAsync(candidate, sourceBranch, gitRoot)
    if (!baseSha) {
      return { branch: candidate, baseSha: '', ahead: null, hasShallowBoundary: false }
    }
    const counts = await getCountsAsync(sourceBranch, candidate, gitRoot)
    return { branch: candidate, baseSha, ahead: counts ? counts.ahead : null, hasShallowBoundary: false }
  }

  const defaultCandidates = []
  const otherCandidates = []
  for (const candidate of candidateBranches) {
    if (isDefaultCandidateBranch(candidate, remoteName, defaultRemoteBranch)) {
      defaultCandidates.push(candidate)
    } else {
      otherCandidates.push(candidate)
    }
  }

  const defaultEvaluations = await Promise.all(defaultCandidates.map(evaluateCandidate))
  const zeroAheadDefault = defaultEvaluations.find(
    evaluation => evaluation.baseSha && evaluation.ahead === 0
  )
  if (zeroAheadDefault) {
    return zeroAheadDefault.baseSha
  }

  // When running local-only with unfetched remote base branches, defer non-zero-ahead selection
  // until shallow recovery settles and remote base branches can be probed safely.
  if (localOnly && hasMissingBaseBranch) {
    return null
  }

  const otherEvaluations = await Promise.all(otherCandidates.map(evaluateCandidate))
  const allEvaluations = [...defaultEvaluations, ...otherEvaluations]
  if (verifyShallowAncestry && allEvaluations.some(
    evaluation => evaluation.hasShallowBoundary || !evaluation.baseSha || evaluation.ahead === null
  )) {
    return null
  }

  return selectBestBaseSha(allEvaluations, remoteName, defaultRemoteBranch)
}

function getPullRequestDiff (baseCommit, targetCommit, gitRoot) {
  if (!baseCommit) {
    return
  }
  return getGitDiff(baseCommit, targetCommit, gitRoot)
}

/**
 * @param {string} namesOutput
 * @returns {string[]}
 */
function parseNameOnlyDiff (namesOutput) {
  if (!namesOutput) return []
  return namesOutput.split(/\r?\n/).filter(Boolean)
}

/**
 * @param {string[]} changedFiles
 * @param {number} [marker] Zero is outside every declaration, so a failed patch cannot look like a line-one edit.
 * @returns {Record<string, number[]>}
 */
function buildFileLevelModifiedFiles (changedFiles, marker = 1) {
  /** @type {Record<string, number[]>} */
  const modifiedFiles = {}
  for (const file of changedFiles) {
    modifiedFiles[file] = [marker]
  }
  return modifiedFiles
}

/**
 * Validates that a filesystem-cached modified-files payload maps filenames to line-number arrays.
 *
 * @param {unknown} data
 */
function isValidCachedModifiedFiles (data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  for (const lines of Object.values(data)) {
    if (!Array.isArray(lines)) return false
    for (const line of lines) {
      if (typeof line !== 'number' || !Number.isSafeInteger(line * 2) || line < 0) return false
    }
  }
  return true
}

/**
 * Resolves modified files for impacted tests detection using async Git commands,
 * shortcut paths for merge commits and default-branch tips, granularity-aware diffs,
 * and optional cross-process filesystem caching.
 *
 * @param {{
 *   testEnvironmentMetadata: TestEnvironmentMetadata,
 *   gitRoot: string | undefined,
 *   testFramework?: string,
 *   candidateFiles?: string[],
 *   waitForGitHistoryRecovery?: () => Promise<void>,
 *   getUserProvidedGitMetadata?: () => Record<string, string | undefined>,
 * }} options
 * @returns {Promise<Record<string, number[]>>}
 */
async function getModifiedFilesForCheckout ({
  testEnvironmentMetadata,
  gitRoot,
  testFramework,
  candidateFiles,
  waitForGitHistoryRecovery,
  getUserProvidedGitMetadata = getUserProviderGitMetadata,
}) {
  const isCustomCheckout = testEnvironmentMetadata[GIT_CHECKOUT_IS_CUSTOM] === 'true'
  const userProvidedGitMetadata = getUserProvidedGitMetadata()
  const diffMetadata = isCustomCheckout ? userProvidedGitMetadata : testEnvironmentMetadata
  const {
    [GIT_PULL_REQUEST_BASE_BRANCH]: pullRequestBaseBranch,
    [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: pullRequestBaseBranchSha,
    [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: pullRequestBaseBranchHeadSha,
    [GIT_COMMIT_HEAD_SHA]: commitHeadSha,
  } = diffMetadata
  const commitSha = testEnvironmentMetadata[GIT_COMMIT_SHA]
  const branch = testEnvironmentMetadata[GIT_BRANCH]
  const ciGitMergeCommitSha = isCustomCheckout ? undefined : testEnvironmentMetadata[CI_GIT_MERGE_COMMIT_SHA]
  const targetCommit = commitHeadSha ||
    (isCustomCheckout && validateGitCommitSha(commitSha) ? commitSha : undefined)
  const isLineLevel = isLineLevelImpactedTestsFramework(testFramework)
  const useDeclarations = isLineLevel && testFramework !== 'cucumber'
  const normalizedCandidateFiles = isLineLevel && Array.isArray(candidateFiles) && candidateFiles.length
    ? [...new Set(candidateFiles)].sort()
    : undefined
  const hasExplicitBaseBranchOverride = Boolean(!isCustomCheckout &&
    userProvidedGitMetadata?.[GIT_PULL_REQUEST_BASE_BRANCH])

  let patchUnavailable = false
  const computeModifiedFiles = async () => {
    let baseBranchSha = pullRequestBaseBranchSha
    let diffTargetCommit = targetCommit
    let remoteName
    let sourceBranch
    let defaultRemoteBranch
    let skipStage1FetchCheck = false
    let waitedForHistoryRecovery = false

    const ensureShallowHistoryReady = async (knownShallow = false) => {
      if (waitedForHistoryRecovery || typeof waitForGitHistoryRecovery !== 'function') return false
      waitedForHistoryRecovery = true
      const shallow = knownShallow ||
        (typeof isShallowRepositoryAsync === 'function' && await isShallowRepositoryAsync(true, gitRoot))
      if (shallow) {
        try {
          await waitForGitHistoryRecovery()
        } catch {
          // Proceed with local discovery even if git history recovery failed.
        }
        return true
      }
      return false
    }

    // Fast path 1: CI PR merge commit (e.g. GitHub Actions refs/pull/N/merge) where HEAD's first parent
    // is the base branch tip and second parent is the PR head. Diffing firstParent..HEAD matches the PR changes
    // without ls-remote or fetching the base branch ref.
    if (
      !baseBranchSha &&
      !isCustomCheckout &&
      !hasExplicitBaseBranchOverride &&
      ciGitMergeCommitSha &&
      commitSha &&
      commitSha === ciGitMergeCommitSha
    ) {
      const parents = await getCommitParentsAsync(commitSha, gitRoot)
      if (parents.length === 2) {
        const [firstParent, secondParent] = parents
        const headMatches = !commitHeadSha || secondParent === commitHeadSha
        const baseMatches = !pullRequestBaseBranchHeadSha || firstParent === pullRequestBaseBranchHeadSha
        if ((commitHeadSha || pullRequestBaseBranchHeadSha) && headMatches && baseMatches) {
          baseBranchSha = firstParent
          diffTargetCommit = commitSha
        }
      }
    }

    // Fast path 2: Non-PR run at the exact tip of the remote's default branch can skip candidate branch
    // probing and fetches. When an explicit target commit matches the remote tip, the commit-to-commit diff
    // is guaranteed empty; otherwise reuse remoteDefaultSha as baseBranchSha so Stage 1 still checks tracked
    // working-tree edits locally without hitting the network.
    if (!baseBranchSha && !pullRequestBaseBranch) {
      remoteName = await getGitRemoteNameAsync(gitRoot)
      ;[sourceBranch, defaultRemoteBranch] = await Promise.all([
        getSourceBranchAsync(gitRoot),
        getDefaultRemoteBranchAsync(remoteName, gitRoot),
      ])
      const isOnDefaultBranch = Boolean(
        defaultRemoteBranch &&
        (sourceBranch === defaultRemoteBranch ||
          (sourceBranch === 'HEAD' && !isCustomCheckout &&
            normalizeShortBranchName(branch, remoteName) === defaultRemoteBranch))
      )
      if (isOnDefaultBranch) {
        const [headSha, remoteDefaultSha] = await Promise.all([
          getRevParseAsync(diffTargetCommit || 'HEAD', gitRoot),
          getRevParseAsync(`refs/remotes/${remoteName}/${defaultRemoteBranch}`, gitRoot),
        ])
        if (headSha && remoteDefaultSha && headSha === remoteDefaultSha) {
          if (diffTargetCommit) {
            return {}
          }
          baseBranchSha = remoteDefaultSha
          skipStage1FetchCheck = true
        }
      }
    }

    if (!baseBranchSha) {
      if (!remoteName) {
        remoteName = await getGitRemoteNameAsync(gitRoot)
      }
      const canWaitForHistoryRecovery = !waitedForHistoryRecovery && typeof waitForGitHistoryRecovery === 'function'
      const wasShallow = canWaitForHistoryRecovery &&
        typeof isShallowRepositoryAsync === 'function' &&
        await isShallowRepositoryAsync(true, gitRoot)
      if (wasShallow) {
        // Probe local history first without fetching (to avoid .git/shallow.lock contention)
        // and only accept results whose commit range has no shallow boundary commits.
        baseBranchSha = await getPullRequestBaseBranchAsync(pullRequestBaseBranch, gitRoot, {
          remoteName,
          sourceBranch,
          currentBranch: isCustomCheckout ? undefined : branch,
          defaultRemoteBranch,
          localOnly: true,
          verifyShallowAncestry: true,
        })
        if (!baseBranchSha) {
          await ensureShallowHistoryReady(true)
          baseBranchSha = await getPullRequestBaseBranchAsync(pullRequestBaseBranch, gitRoot, {
            remoteName,
            sourceBranch,
            currentBranch: isCustomCheckout ? undefined : branch,
            defaultRemoteBranch,
          })
        }
      } else {
        baseBranchSha = await getPullRequestBaseBranchAsync(pullRequestBaseBranch, gitRoot, {
          remoteName,
          sourceBranch,
          currentBranch: isCustomCheckout ? undefined : branch,
          defaultRemoteBranch,
        })
      }
    }

    if (!baseBranchSha) {
      throw new Error('No modified tests could have been retrieved')
    }

    if (!skipStage1FetchCheck && !waitedForHistoryRecovery && typeof waitForGitHistoryRecovery === 'function') {
      const neededCommits = [baseBranchSha, diffTargetCommit].filter(Boolean)
      let hasAllLocal = false
      if (typeof hasLocalGitObjectAsync === 'function') {
        const localChecks = await Promise.all(neededCommits.map(commit => hasLocalGitObjectAsync(commit, gitRoot)))
        hasAllLocal = localChecks.every(Boolean)
      }
      if (hasAllLocal) {
        skipStage1FetchCheck = true
      } else {
        await ensureShallowHistoryReady()
      }
    }

    // Stage 1: tree-only --name-only --no-renames diff triggers zero blob reads/fetches in partial clones.
    let namesOutput
    try {
      namesOutput = await getGitDiffAsync(baseBranchSha, diffTargetCommit, gitRoot, {
        nameOnly: true,
        remoteName,
        skipFetchCheck: skipStage1FetchCheck,
        throwOnError: true,
      })
    } catch {
      throw new Error('No modified tests could have been retrieved')
    }

    const changedFiles = parseNameOnlyDiff(namesOutput)
    if (!changedFiles.length) {
      return {}
    }

    if (!isLineLevel) {
      return buildFileLevelModifiedFiles(changedFiles)
    }

    // Stage 2: keep the PR's file selection, but take declaration coordinates from the
    // checkout being executed. A merge can introduce unrelated files and shift line numbers.
    const useWorktree = useDeclarations && diffTargetCommit && diffTargetCommit !== currentHeadSha
    let matchedFiles = changedFiles
    if (normalizedCandidateFiles) {
      const candidateSet = new Set(normalizedCandidateFiles)
      matchedFiles = changedFiles.filter(file => candidateSet.has(file))
      if (!matchedFiles.length) return {}
    }
    const pathChunks = []
    if (normalizedCandidateFiles || useWorktree) {
      for (let i = 0; i < matchedFiles.length; i += GIT_DIFF_PATHS_CHUNK_SIZE) {
        pathChunks.push(matchedFiles.slice(i, i + GIT_DIFF_PATHS_CHUNK_SIZE))
      }
    } else {
      pathChunks.push(undefined)
    }
    const removals = useDeclarations ? new Map() : undefined
    let diffs
    try {
      diffs = await Promise.all(pathChunks.map(paths =>
        getGitDiffAsync(baseBranchSha, useWorktree ? undefined : diffTargetCommit, gitRoot, {
          paths,
          fullIndex: !!removals,
          remoteName,
          skipFetchCheck: true,
          throwOnError: true,
        })
      ))
    } catch {
      // A large checkout patch can exceed Git's output buffer even when the name-only diff succeeded.
      patchUnavailable = true
      return buildFileLevelModifiedFiles(matchedFiles, 0)
    }

    /** @type {Record<string, number[]>} */
    const modified = {}
    for (const diff of diffs) Object.assign(modified, getModifiedFilesFromDiff(diff, removals))
    if (useDeclarations) {
      // An empty, binary or unrecognized patch cannot prove a known changed file is unaffected.
      for (const file of matchedFiles) {
        if (!modified[file]?.length) modified[file] = [0]
      }
    }
    if (!removals?.size) return modified

    // New-side locations alone cannot distinguish a reformatted test from deleted shared setup.
    // Read each original blob once across all path chunks. Only numeric positions cross workers.
    const ids = new Set()
    for (const { id } of removals.values()) {
      if (id) ids.add(id)
    }
    let originals
    try {
      if (ids.size) originals = await getGitBlobsAsync([...ids], gitRoot)
    } catch (err) {
      log.debug('Could not read original test sources: %s', err.message)
    }
    for (const [file, { id, ranges }] of removals) {
      const original = originals?.get(id)
      if (original === undefined) {
        patchUnavailable = true
        modified[file] = [0]
      } else {
        modified[file] = getSurvivingTestChanges(file, original, ranges, modified[file])
      }
    }
    return modified
  }

  const hasPinnedBaseSha = validateGitCommitSha(pullRequestBaseBranchSha)
  const hasValidTargetCommit = !targetCommit || validateGitCommitSha(targetCommit)
  let currentHeadSha = ''
  let canUseFsCache = Boolean(isCacheEnabled() && commitSha && hasPinnedBaseSha && hasValidTargetCommit)
  if ((canUseFsCache && !targetCommit) || (useDeclarations && targetCommit)) {
    const [hasWorkingTreeChanges, headSha] = await Promise.all([
      hasWorkingTreeChangesAsync(gitRoot),
      getRevParseAsync('HEAD', gitRoot),
    ])
    if (hasWorkingTreeChanges || !headSha) {
      canUseFsCache = false
    } else {
      currentHeadSha = headSha
    }
  }
  if (!canUseFsCache) {
    return await computeModifiedFiles()
  }

  const cacheKey = buildCacheKey('modified-files', [
    gitRoot ? path.resolve(gitRoot) : process.cwd(),
    commitSha,
    branch || '',
    targetCommit || '',
    currentHeadSha,
    pullRequestBaseBranch || '',
    pullRequestBaseBranchSha || '',
    pullRequestBaseBranchHeadSha || '',
    ciGitMergeCommitSha || '',
    hasExplicitBaseBranchOverride,
    isLineLevel ? (testFramework === 'cucumber' ? 'line-v2' : 'line-v6') : 'file',
    normalizedCandidateFiles || null,
  ])

  return await new Promise((resolve, reject) => {
    withCache(cacheKey, (activeCacheKey, done) => {
      computeModifiedFiles().then(
        modifiedFiles => {
          if (activeCacheKey && !patchUnavailable) {
            writeToCache(activeCacheKey, modifiedFiles)
          }
          done(null, modifiedFiles)
        },
        err => done(err)
      )
    }, (err, modifiedFiles) => {
      if (err) return reject(err)
      resolve(modifiedFiles)
    }, undefined, isValidCachedModifiedFiles)
  })
}

/**
 * @param {string} diff
 * @param {Map<string, { id?: string, ranges: { start: number, end: number, gap?: number }[] }>} [removals]
 */
function getModifiedFilesFromDiff (diff, removals) {
  if (!diff) return null
  const result = {}
  let hasModifiedFiles = false

  const filesRegex = /^diff --git a\/(?<file>.+) b\/(?<file2>.+)$/
  const linesRegex = /^@@ -(?<oldStart>\d+)(?:,(?<removed>\d+))? \+(?<start>\d+)(?:,(?<count>\d+))? @@/

  let currentFile = null
  let id

  // Go line by line
  for (const line of diff.split('\n')) {
    // Check for new file
    const fileMatch = filesRegex.exec(line)
    if (fileMatch && fileMatch.groups.file) {
      currentFile = fileMatch.groups.file
      id = undefined
      result[currentFile] = []
      hasModifiedFiles = true
      continue
    }
    if (removals && line.startsWith('index ')) {
      id = /^index ([a-f0-9]{40}|[a-f0-9]{64})\.\./.exec(line)?.[1]
      continue
    }

    // Check for changed lines
    const lineMatch = linesRegex.exec(line)
    if (lineMatch && currentFile) {
      const start = Number(lineMatch.groups.start)
      const count = lineMatch.groups.count ? Number(lineMatch.groups.count) : 1
      const removed = Number(lineMatch.groups.removed ?? 1)
      if (count === 0) {
        // Git anchors a pure deletion *after* the surviving line. Keep the gap between lines:
        // deleting a hook after `})` is outside that test, but deleting a statement inside it is not.
        result[currentFile].push(start + 0.5)
      }
      if (removals && removed && /\.[cm]?[jt]sx?$/i.test(currentFile)) {
        if (!removals.has(currentFile)) removals.set(currentFile, { id, ranges: [] })
        const oldStart = Number(lineMatch.groups.oldStart)
        removals.get(currentFile).ranges.push({
          start: oldStart,
          end: oldStart + removed - 1,
          gap: count === 0 ? start + 0.5 : undefined,
        })
      }
      for (let j = 0; j < count; j++) result[currentFile].push(start + j)
    }
  }

  if (!hasModifiedFiles) {
    return null
  }
  return result
}

/**
 * @typedef {object} AttemptToFixExecutionResult
 * @property {string} name
 * @property {number} executions
 * @property {number} failedCount
 * @property {boolean} isDisabled
 * @property {boolean} isQuarantined
 */

/**
 * @typedef {Map<string, AttemptToFixExecutionResult>} AttemptToFixExecutions
 */

/**
 * Returns a collision-free identity for a test's suite and name.
 *
 * @param {string | undefined} testSuite
 * @param {string} testName
 */
function getTestOptimizationIdentity (testSuite, testName) {
  return JSON.stringify([testSuite, testName])
}

/**
 * Formats a test name for user-facing Test Optimization summaries.
 *
 * @param {string | undefined} testSuite
 * @param {string} testName
 */
function formatTestOptimizationName (testSuite, testName) {
  return testSuite ? `${testSuite} › ${testName}` : testName
}

/**
 * Replaces characters that could make one test occupy multiple CI log lines.
 *
 * @param {string} value
 */
function sanitizeTestOptimizationName (value) {
  return stripVTControlCharacters(value)
    .replaceAll(TEST_OPTIMIZATION_NAME_CONTROL_RE, '')
    .replaceAll(TEST_OPTIMIZATION_NAME_WHITESPACE_RE, ' ')
    .trim()
}

/**
 * Truncates the beginning of a value while preserving its distinguishing suffix.
 *
 * @param {string} value
 * @param {number} maxLength
 */
function truncateTestOptimizationNameStart (value, maxLength) {
  if (value.length <= maxLength) return value

  let start = value.length - maxLength + 1
  const code = value.charCodeAt(start)
  if (code >= 0xDC_00 && code <= 0xDF_FF) start++
  return `…${value.slice(start)}`
}

/**
 * Truncates the middle of a value while preserving both its context and suffix.
 *
 * @param {string} value
 * @param {number} maxLength
 */
function truncateTestOptimizationNameMiddle (value, maxLength) {
  if (value.length <= maxLength) return value

  let prefixLength = Math.ceil((maxLength - 1) / 2)
  let suffixLength = maxLength - prefixLength - 1
  const prefixCode = value.charCodeAt(prefixLength - 1)
  if (prefixCode >= 0xD8_00 && prefixCode <= 0xDB_FF) prefixLength--
  const suffixCode = value.charCodeAt(value.length - suffixLength)
  if (suffixCode >= 0xDC_00 && suffixCode <= 0xDF_FF) suffixLength--
  return `${value.slice(0, prefixLength)}…${value.slice(-suffixLength)}`
}

/**
 * Formats a bounded, single-line test name for CI output.
 *
 * @param {string | undefined} testSuite
 * @param {string} testName
 */
function formatTestOptimizationDisplayName (testSuite, testName) {
  const sanitizedSuite = testSuite ? sanitizeTestOptimizationName(testSuite) : ''
  const sanitizedName = sanitizeTestOptimizationName(testName)
  if (!sanitizedSuite) {
    return truncateTestOptimizationNameMiddle(sanitizedName, MAX_TEST_OPTIMIZATION_NAME_LENGTH)
  }

  const separator = ' › '
  if (sanitizedSuite.length + separator.length + sanitizedName.length <= MAX_TEST_OPTIMIZATION_NAME_LENGTH) {
    return `${sanitizedSuite}${separator}${sanitizedName}`
  }

  const suiteLength = Math.min(60, sanitizedSuite.length)
  const testNameLength = MAX_TEST_OPTIMIZATION_NAME_LENGTH - separator.length - suiteLength
  return truncateTestOptimizationNameStart(sanitizedSuite, suiteLength) +
    `${separator}${truncateTestOptimizationNameMiddle(sanitizedName, testNameLength)}`
}

/**
 * Renders a bounded bullet list for Test Optimization summaries.
 *
 * @param {Array<{ text: string, suffix?: string }>} items
 */
function formatTestOptimizationList (items) {
  const shown = items.slice(0, MAX_TEST_OPTIMIZATION_SUMMARY_ITEMS)
  const more = items.length - shown.length
  const moreSuffix = more > 0 ? `\n  ... and ${more} more` : ''

  let formattedItems = ''
  let isFirstItem = true
  for (const { text, suffix } of shown) {
    if (!isFirstItem) formattedItems += '\n'
    formattedItems += `  • ${truncateTestOptimizationNameMiddle(
      sanitizeTestOptimizationName(text),
      MAX_TEST_OPTIMIZATION_NAME_LENGTH
    )}${suffix ? ` (${suffix})` : ''}`
    isFirstItem = false
  }
  return formattedItems + moreSuffix
}

/**
 * Logs a compact message when an attempt-to-fix test execution starts.
 *
 * @param {string | undefined} testSuite
 * @param {string} testName
 * @param {Set<string>} [loggedAttemptToFixTests]
 */
function logAttemptToFixTestExecution (testSuite, testName, loggedAttemptToFixTests) {
  if (!testName) return

  if (loggedAttemptToFixTests) {
    const identity = getTestOptimizationIdentity(testSuite, testName)
    if (loggedAttemptToFixTests.has(identity)) return

    loggedAttemptToFixTests.add(identity)
  }

  // eslint-disable-next-line no-console -- Intentional user-facing attempt-to-fix progress report
  console.warn(`Datadog Test Optimization: attempting to fix ${formatTestOptimizationDisplayName(testSuite, testName)}`)
}

/**
 * @typedef {object} TestManagementExecutionResult
 * @property {string} name
 * @property {'disabled'|'quarantined'} action
 * @property {boolean} failed
 */

/**
 * @typedef {Map<string, TestManagementExecutionResult>} TestManagementExecutions
 */

/**
 * Records the effective non-Attempt-to-Fix Test Management action for one execution.
 *
 * @param {{
 *   testSuite?: string,
 *   testName: string,
 *   status?: string,
 *   isAttemptToFix?: boolean,
 *   isDisabled?: boolean,
 *   isQuarantined?: boolean
 * }} execution
 * @param {TestManagementExecutions} [executions]
 */
function recordTestManagementExecution (execution, executions = testManagementExecutions) {
  if (!execution?.testName || execution.isAttemptToFix) return

  const action = execution.isDisabled
    ? 'disabled'
    : execution.isQuarantined ? 'quarantined' : undefined
  if (!action) return
  if (action === 'quarantined' && execution.status !== 'pass' && execution.status !== 'fail') return
  if (getValueFromEnvSources('DD_TEST_MANAGEMENT_REPORT_ENABLED') === false) return

  const identity = getTestOptimizationIdentity(execution.testSuite, execution.testName)
  const name = formatTestOptimizationName(execution.testSuite, execution.testName)
  let result = executions.get(identity)

  if (!result) {
    result = {
      name,
      action,
      failed: false,
    }
    executions.set(identity, result)
  } else if (action === 'disabled') {
    result.action = action
  }

  result.failed ||= execution.status === 'fail'
}

/**
 * Records a single attempt-to-fix execution for the end-of-session user summary.
 *
 * @param {AttemptToFixExecutions} attemptToFixExecutions
 * @param {{
 *   testSuite?: string,
 *   testName: string,
 *   status: string,
 *   isDisabled?: boolean,
 *   isQuarantined?: boolean
 * }} execution
 */
function recordAttemptToFixExecution (attemptToFixExecutions, execution) {
  if (!execution?.testName || getValueFromEnvSources('DD_TEST_MANAGEMENT_REPORT_ENABLED') === false) return

  const { testSuite, testName, status, isDisabled, isQuarantined } = execution
  const identity = getTestOptimizationIdentity(testSuite, testName)
  const name = formatTestOptimizationName(testSuite, testName)
  let result = attemptToFixExecutions.get(identity)

  if (!result) {
    result = {
      name,
      executions: 0,
      failedCount: 0,
      isDisabled: false,
      isQuarantined: false,
    }
    attemptToFixExecutions.set(identity, result)
  }

  result.executions++
  result.isDisabled ||= !!isDisabled
  result.isQuarantined ||= !!isQuarantined

  if (status === 'fail') {
    result.failedCount++
  }
}

function collectDynamicNameFromTraceSpan (span, newTestsWithDynamicNames) {
  const meta = span.meta
  if (meta?.[TEST_HAS_DYNAMIC_NAME] !== 'true') return

  const suite = meta[TEST_SUITE]
  const name = meta[TEST_NAME]
  if (suite && name) {
    newTestsWithDynamicNames.add(`${suite} › ${name}`)
  }
}

function collectAttemptToFixExecutionFromTraceSpan (span, attemptToFixExecutions) {
  const meta = span.meta
  if (meta?.[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] !== 'true' ||
    meta[TEST_MANAGEMENT_NO_AUTO_RETRY] === 'true') return

  recordAttemptToFixExecution(attemptToFixExecutions, {
    testSuite: meta[TEST_SUITE],
    testName: meta[TEST_NAME],
    status: meta[TEST_STATUS],
    isDisabled: meta[TEST_MANAGEMENT_IS_DISABLED] === 'true' &&
      meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] !== 'true',
    isQuarantined: meta[TEST_MANAGEMENT_IS_QUARANTINED] === 'true' &&
      meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] !== 'true',
  })
}

/**
 * Records a Test Management execution from a worker trace span.
 *
 * @param {{ meta?: Record<string, string> }} span
 * @param {TestManagementExecutions} executions
 */
function collectTestManagementExecutionFromTraceSpan (span, executions) {
  const meta = span.meta
  if (!meta) return

  recordTestManagementExecution({
    testSuite: meta[TEST_SUITE],
    testName: meta[TEST_NAME],
    status: meta[TEST_STATUS],
    isAttemptToFix: meta[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] === 'true' &&
      meta[TEST_MANAGEMENT_NO_AUTO_RETRY] !== 'true',
    isDisabled: meta[TEST_MANAGEMENT_IS_DISABLED] === 'true' &&
      meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] !== 'true',
    isQuarantined: meta[TEST_MANAGEMENT_IS_QUARANTINED] === 'true' &&
      meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] !== 'true',
  }, executions)
}

/** @typedef {{ type?: string, meta?: Record<string, string> }[][]} WorkerTraces */

/**
 * Scans worker traces and populates Test Optimization summary data.
 *
 * @param {WorkerTraces} traces
 * @param {{
 *   newTestsWithDynamicNames?: Set<string>,
 *   testAnnotations?: Map<string, { mustFail: boolean, noAutoRetry: boolean }>,
 *   attemptToFixExecutions?: AttemptToFixExecutions,
 *   testManagementExecutions?: TestManagementExecutions
 * }} summaries
 */
function collectTestOptimizationSummariesFromTraces (traces, summaries) {
  if (!Array.isArray(traces)) return

  const {
    newTestsWithDynamicNames,
    attemptToFixExecutions,
    testManagementExecutions: executions = testManagementExecutions,
    testAnnotations,
  } = summaries

  try {
    for (const trace of traces) {
      for (const span of trace) {
        if (testAnnotations && span.type === 'test' &&
          (span.meta?.[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] === 'true' ||
            span.meta?.[TEST_MANAGEMENT_NO_AUTO_RETRY] === 'true')) {
          testAnnotations.set(`${span.meta[TEST_SUITE]} › ${span.meta[TEST_NAME]}`, {
            mustFail: span.meta[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] === 'true',
            noAutoRetry: span.meta[TEST_MANAGEMENT_NO_AUTO_RETRY] === 'true',
          })
        }
        if (newTestsWithDynamicNames) {
          collectDynamicNameFromTraceSpan(span, newTestsWithDynamicNames)
        }
        if (attemptToFixExecutions) {
          collectAttemptToFixExecutionFromTraceSpan(span, attemptToFixExecutions)
        }
        collectTestManagementExecutionFromTraceSpan(span, executions)
      }
    }
  } catch {
    // A malformed worker payload must not interrupt the test run.
  }
}

/**
 * Scans worker traces for tests tagged with TEST_HAS_DYNAMIC_NAME and populates the provided Set.
 *
 * @param {WorkerTraces} traces
 * @param {Set<string>} newTestsWithDynamicNames - Set to populate with "suite › name" strings
 */
function collectDynamicNamesFromTraces (traces, newTestsWithDynamicNames) {
  collectTestOptimizationSummariesFromTraces(traces, { newTestsWithDynamicNames })
}

/**
 * Scans worker traces for attempt-to-fix test spans.
 *
 * @param {WorkerTraces} traces
 * @param {AttemptToFixExecutions} attemptToFixExecutions
 */
function collectAttemptToFixExecutionsFromTraces (traces, attemptToFixExecutions) {
  collectTestOptimizationSummariesFromTraces(traces, { attemptToFixExecutions })
}

function getAttemptToFixManagementNotes (result) {
  const notes = []

  if (result.isDisabled) {
    notes.push('Test was marked as disabled but was run because it is attempt to fix.')
  }
  if (result.isQuarantined) {
    notes.push('Test was marked as quarantined but was not quarantined because it is attempt to fix.')
  }

  return notes
}

function hasAttemptToFixManagementNotes (result) {
  return result.isDisabled || result.isQuarantined
}

function addAttemptToFixResultLine (lines, result) {
  lines.push(`  • ${truncateTestOptimizationNameMiddle(
    sanitizeTestOptimizationName(result.name),
    MAX_TEST_OPTIMIZATION_NAME_LENGTH
  )}`)

  for (const note of getAttemptToFixManagementNotes(result)) {
    lines.push(`    ${note}`)
  }
}

/**
 * Formats the attempt-to-fix end-of-session summary.
 *
 * @param {AttemptToFixExecutions} attemptToFixExecutions
 * @param {boolean} [includeTestNames]
 */
function formatAttemptToFixSummary (attemptToFixExecutions, includeTestNames = true) {
  if (attemptToFixExecutions.size === 0) return ''

  const results = [...attemptToFixExecutions.values()]
  const failedResults = results.filter(result => result.failedCount > 0)
  const totalExecutions = results.reduce((total, result) => total + result.executions, 0)

  if (failedResults.length === 0) {
    const lines = [
      `Attempt to fix passed: all ${totalExecutions} execution(s) passed for ${results.length} test(s).`,
    ]

    if (includeTestNames) {
      for (const result of results) {
        if (hasAttemptToFixManagementNotes(result)) {
          addAttemptToFixResultLine(lines, result)
        }
      }
    }

    return lines.join('\n')
  }

  const totalFailedExecutions = failedResults.reduce(
    (total, result) => total + result.failedCount,
    0
  )
  const lines = [
    `Attempt to fix failed: ${totalFailedExecutions} of ${totalExecutions} execution(s) failed ` +
      `across ${failedResults.length} of ${results.length} test(s).`,
  ]

  if (includeTestNames) {
    for (const result of failedResults) {
      addAttemptToFixResultLine(lines, result)
    }
    for (const result of results) {
      if (result.failedCount === 0 && hasAttemptToFixManagementNotes(result)) {
        addAttemptToFixResultLine(lines, result)
      }
    }
  }

  return lines.join('\n')
}

/**
 * Formats the disabled and quarantined Test Management summary.
 *
 * @param {TestManagementExecutions} executions
 * @param {boolean} [includeTestNames]
 */
function formatTestManagementSummary (executions, includeTestNames = true) {
  if (executions.size === 0) return ''

  const results = [...executions.values()]
  const disabledResults = results.filter(result => result.action === 'disabled')
  const quarantinedResults = results.filter(result => result.action === 'quarantined')
  const failedQuarantinedResults = quarantinedResults.filter(result => result.failed)
  const lines = ['Test Management']

  if (disabledResults.length > 0) {
    const testLabel = disabledResults.length === 1 ? 'test' : 'tests'
    lines.push(`  Disabled: ${disabledResults.length} ${testLabel} skipped.`)
  }
  if (quarantinedResults.length > 0) {
    const testLabel = quarantinedResults.length === 1 ? 'test' : 'tests'
    if (failedQuarantinedResults.length > 0) {
      const failureLabel = failedQuarantinedResults.length === 1 ? 'failure' : 'failures'
      lines.push(
        `  Quarantined: ${quarantinedResults.length} ${testLabel} run; ` +
        `${failedQuarantinedResults.length} ${failureLabel} did not affect the test session.`
      )
    } else {
      lines.push(`  Quarantined: ${quarantinedResults.length} ${testLabel} run; all passed.`)
    }
  }

  if (includeTestNames) {
    lines.push('', '  Affected tests:')
    results.sort((a, b) => a.name.localeCompare(b.name))
    for (const result of results) {
      const status = result.action === 'disabled'
        ? 'disabled'
        : result.failed ? 'quarantined, failed' : 'quarantined, passed'
      lines.push(
        `  • [${status}] ${truncateTestOptimizationNameMiddle(
          sanitizeTestOptimizationName(result.name),
          MAX_TEST_OPTIMIZATION_NAME_LENGTH
        )}`
      )
    }
  }

  return lines.join('\n')
}

/**
 * Formats the dynamic-name warning section of the Test Optimization summary.
 *
 * @param {Set<string>} newTestsWithDynamicNames
 */
function formatDynamicNamesSummary (newTestsWithDynamicNames) {
  if (newTestsWithDynamicNames.size === 0) return ''

  const items = [...newTestsWithDynamicNames].map(name => ({ text: name }))
  return (
    `${newTestsWithDynamicNames.size} test(s) detected as new but their names contain ` +
    'dynamic data (timestamps, UUIDs, etc.).\n' +
    'Tests with changing names are always treated as new on every run, ' +
    'causing unnecessary Early Flake Detection retries and preventing correct new test detection.\n' +
    'Consider using stable, deterministic test names.\n\n' +
    formatTestOptimizationList(items)
  )
}

/**
 * Logs a single Test Optimization session summary.
 *
 * @param {{
 *   attemptToFixExecutions?: AttemptToFixExecutions,
 *   testManagementExecutions?: TestManagementExecutions,
 *   newTestsWithDynamicNames?: Set<string>,
 *   extraSections?: string[]
 * }} summary
 */
function logTestOptimizationSummary (summary) {
  const {
    attemptToFixExecutions,
    testManagementExecutions: executions = testManagementExecutions,
    newTestsWithDynamicNames,
    extraSections = [],
  } = summary
  const sections = []
  const isTestManagementReportEnabled =
    getValueFromEnvSources('DD_TEST_MANAGEMENT_REPORT_ENABLED') !== false
  const testManagementTestCount = (attemptToFixExecutions?.size || 0) + executions.size
  const includeTestNames = testManagementTestCount <= MAX_TEST_MANAGEMENT_REPORT_ITEMS
  const attemptToFixSummary = isTestManagementReportEnabled && attemptToFixExecutions
    ? formatAttemptToFixSummary(attemptToFixExecutions, includeTestNames)
    : ''
  const testManagementSummary = isTestManagementReportEnabled
    ? formatTestManagementSummary(executions, includeTestNames)
    : ''
  const dynamicNamesSummary = newTestsWithDynamicNames
    ? formatDynamicNamesSummary(newTestsWithDynamicNames)
    : ''

  if (attemptToFixSummary) sections.push(attemptToFixSummary)
  if (testManagementSummary) sections.push(testManagementSummary)
  if (attemptToFixSummary || testManagementSummary) {
    if (!includeTestNames) {
      sections.push(`Individual test names omitted because ${testManagementTestCount} tests were affected.`)
    }
    sections.push('Hide this report: DD_TEST_MANAGEMENT_REPORT_ENABLED=false')
  }
  sections.push(...extraSections.filter(Boolean))
  if (dynamicNamesSummary) sections.push(dynamicNamesSummary)

  if (sections.length === 0) {
    executions.clear()
    if (executions !== testManagementExecutions) {
      testManagementExecutions.clear()
    }
    if (attemptToFixExecutions) {
      attemptToFixExecutions.clear()
    }
    if (newTestsWithDynamicNames) {
      newTestsWithDynamicNames.clear()
    }
    return
  }

  const line = '-'.repeat(50)
  // eslint-disable-next-line no-console -- Intentional user-facing session summary
  console.warn(`\n${line}\nDatadog Test Optimization\n${line}\n${sections.join('\n\n')}\n`)

  if (attemptToFixExecutions) {
    attemptToFixExecutions.clear()
  }
  executions.clear()
  if (executions !== testManagementExecutions) {
    testManagementExecutions.clear()
  }
  if (newTestsWithDynamicNames) {
    newTestsWithDynamicNames.clear()
  }
}

/**
 * Logs a "Datadog Test Optimization" warning about new tests with dynamic names.
 * Clears the Set after logging. No-op if the Set is empty.
 *
 * @param {Set<string>} newTestsWithDynamicNames
 */
function logDynamicNamesWarning (newTestsWithDynamicNames) {
  logTestOptimizationSummary({ newTestsWithDynamicNames })
}

function isModifiedTest (testPath, testStartLine, testEndLine, modifiedFiles, testFramework) {
  if (modifiedFiles === undefined) {
    return false
  }

  const lines = modifiedFiles[testPath]

  if (!lines) {
    return false
  }

  // For unsupported frameworks, consider the test modified if any lines were changed
  if (!isLineLevelImpactedTestsFramework(testFramework)) {
    return lines.length > 0
  }

  // Gherkin scope ranges include the gap after their last line (e.g. a deleted Background).
  const end = testFramework === 'cucumber' ? testEndLine + 0.5 : testEndLine
  return lines[0] === 0 || lines.some(line => line >= testStartLine && line <= end)
}
