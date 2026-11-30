'use strict'

// Capture real timers at module load time, before any test can install fake timers.
const realClearTimeout = clearTimeout
const realSetTimeout = setTimeout

const { readFileSync } = require('node:fs')
const { builtinModules, createRequire } = require('node:module')
const { performance } = require('node:perf_hooks')
const path = require('path')
const satisfies = require('../../../vendor/dist/semifies')
const { DD_MAJOR } = require('../../../version')
const { storage } = require('../../datadog-core')
const shimmer = require('../../datadog-shimmer')
const { getEnvironmentVariable, getValueFromEnvSources } = require('../../dd-trace/src/config/helper')
const log = require('../../dd-trace/src/log')
const { getTestAnnotations, copyTestAnnotations } = require('../../dd-trace/src/ci-visibility/test-annotations')
const {
  EMPTY_EFD_RETRY_POLICY,
  getEfdRetryCountForDuration,
  hasEfdRetries,
} = require('../../dd-trace/src/ci-visibility/efd-retry-policy')
const {
  getDynamicAtrRetryCount,
} = require('../../dd-trace/src/ci-visibility/dynamic-atr-retries')
const { FINAL_FLUSH_FALLBACK_DELAY, FINAL_FLUSH_TIMEOUT } =
  require('../../dd-trace/src/ci-visibility/final-flush')
const {
  getCoveredFilesFromCoverage,
  JEST_WORKER_TRACE_PAYLOAD_CODE,
  JEST_WORKER_COVERAGE_PAYLOAD_CODE,
  JEST_WORKER_TELEMETRY_PAYLOAD_CODE,
  JEST_WORKER_QUARANTINE_PAYLOAD_CODE,
  getTestLineStart,
  getTestSuitePath,
  getTestParametersString,
  getIsFaultyEarlyFlakeDetection,
  JEST_WORKER_LOGS_PAYLOAD_CODE,
  getTestEndLine,
  isModifiedTest,
  DYNAMIC_NAME_RE,
  collectTestOptimizationSummariesFromTraces,
  recordTestManagementExecution,
  recordAttemptToFixExecution,
  logAttemptToFixTestExecution,
  logTestOptimizationSummary,
  TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE,
  getTestCoverageLinesData,
  applySkippedCoverageToCoverage,
  getTestOptimizationRequestResults,
} = require('../../dd-trace/src/plugins/util/test')
const {
  getFormattedJestTestParameters,
  getJestTestName,
  getRawJestTestName,
  getJestSuitesToRun,
  removeSeedSuffixFromTestName,
} = require('../../dd-trace/src/plugins/util/jest')
const {
  addCoverageBackfillUntestedFiles,
  getCoverageBackfillFiles,
} = require('./jest/coverage-backfill')
const { getSessionError } = require('./jest/session-error')
const {
  getChannelPromise,
  publishWithCompletion,
} = require('./helpers/channel')
const { addHook, channel, getHooks, tracingChannel } = require('./helpers/instrument')

const testSessionStartCh = channel('ci:jest:session:start')
const testSessionFinishCh = channel('ci:jest:session:finish')
const codeCoverageReportCh = channel('ci:jest:coverage-report')
const bundlerLoadCh = channel('dd-trace:bundler:load')

const testSessionConfigurationCh = channel('ci:jest:session:configuration')

const testSuiteStartCh = channel('ci:jest:test-suite:start')
const testSuiteFinishCh = channel('ci:jest:test-suite:finish')
const testSuiteErrorCh = channel('ci:jest:test-suite:error')

const workerReportTraceCh = channel('ci:jest:worker-report:trace')
const workerReportCoverageCh = channel('ci:jest:worker-report:coverage')
const workerReportLogsCh = channel('ci:jest:worker-report:logs')
const workerReportTelemetryCh = channel('ci:jest:worker-report:telemetry')

const testSuiteCodeCoverageCh = channel('ci:jest:test-suite:code-coverage')

const testStartCh = channel('ci:jest:test:start')
const testSkippedCh = channel('ci:jest:test:skip')
const testFinishCh = channel('ci:jest:test:finish')
const testErrCh = channel('ci:jest:test:err')
const testFnCh = channel('ci:jest:test:fn')
const snapshotStorage = storage('ci:jest:snapshots')
let activeSnapshotTrackers = 0
const testSuiteHookFnCh = channel('ci:jest:test-suite:hook:fn')
const suiteSetupStartCh = channel('ci:jest:suite-setup:start')
const suiteSetupFinishCh = channel('ci:jest:suite-setup:finish')
const consoleLogSubmissionCh = channel('ci:log-submission:console')
const logSubmissionFlushCh = channel('ci:log-submission:flush')

const skippableSuitesCh = channel('ci:jest:test-suite:skippable')
const libraryConfigurationCh = channel('ci:jest:library-configuration')
const knownTestsCh = channel('ci:jest:known-tests')
const testManagementTestsCh = channel('ci:jest:test-management-tests')
const modifiedFilesCh = channel('ci:jest:modified-files')

const itrSkippedSuitesCh = channel('ci:jest:itr:skipped-suites')

// Message sent by jest's main process to workers to run a test suite (=test file)
// https://github.com/jestjs/jest/blob/1d682f21c7a35da4d3ab3a1436a357b980ebd0fa/packages/jest-worker/src/types.ts#L37
const CHILD_MESSAGE_CALL = 1

// Maximum time we'll wait for the tracer to flush.
// Let the exporter enforce its hard deadline and invoke its completion callback
// before Jest's --forceExit fallback takes over.
const FLUSH_TIMEOUT = FINAL_FLUSH_TIMEOUT + FINAL_FLUSH_FALLBACK_DELAY + 5000
const JEST_SESSION_STATE = Symbol.for('dd-trace:jest:session')
const JEST_BAIL_REPORTER_PATH = require.resolve('./jest/bail-reporter')
const JEST_CIRCUS_TEST_RUNNER_PATH = /(?:^|[\\/])jest-circus(?:[\\/]|$)/
const UNSUPPORTED_JEST_TEST_RUNNER_WARNING =
  'dd-trace Test Optimization supports jest-circus; another test runner was detected; ' +
  'suite and test events may be incomplete.'
const DD_JEST_HANDLE_TEST_EVENT_WRAPPED = Symbol('dd-trace:jest:handle-test-event-wrapped')
const DD_JEST_HANDLE_TEST_EVENT_DATADOG = Symbol('dd-trace:jest:handle-test-event-datadog')
const DD_JEST_CONCURRENT_TEST_ORIGINAL = Symbol('dd-trace:jest:concurrent-test-original')
const isJestWorker = !!getEnvironmentVariable('JEST_WORKER_ID')
const jestSessionState = (globalThis[JEST_SESSION_STATE] ||= {})

// https://github.com/jestjs/jest/blob/41f842a46bb2691f828c3a5f27fc1d6290495b82/packages/jest-circus/src/types.ts#L9C8-L9C54
const RETRY_TIMES = Symbol.for('RETRY_TIMES')
const RETRY_TIMES_SETTER = Symbol.for('RETRY_TIMES_SETTER')

let skippableSuites = []
let skippableSuitesCoverage
let skippedSuitesCoverage = {}
let knownTests = {}
let isCodeCoverageEnabled = false
let isCoverageReportUploadEnabled = false
let isItrEnabled = false
let isSuitesSkippingEnabled = false
let isUserCodeCoverageEnabled = false
let isSuitesSkipped = false
let numSkippedSuites = 0
let hasUnskippableSuites = false
let hasForcedToRunSuites = false
let isEarlyFlakeDetectionEnabled = false
let earlyFlakeDetectionFaultyThreshold = 30
let isEarlyFlakeDetectionFaulty = false
let hasFilteredSkippableSuites = false
let isKnownTestsEnabled = false
let isTestManagementTestsEnabled = false
let testManagementTests = {}
let testManagementAttemptToFixRetries = 0
let isImpactedTestsEnabled = false
let modifiedFiles
let repositoryRoot
let lastCoverageMap
let lastCoverageMapRootDir
let coverageBackfillContexts
let coverageBackfillFiles
let coverageReporterClass
let coverageReporterRequire
let activeTestSuiteAbsolutePath
/** Whether line coverage caches the instrumented code of the test file that runs, for later runs. */
let isTestFileCached = true
let isConsoleErrorWrapped = false

const testContexts = new WeakMap()
const originalTestFns = new WeakMap()
const originalHookFns = new WeakMap()
const concurrentHookContextQueues = new WeakMap()
const concurrentHookFns = new WeakMap()
const efdRetryMetadataByTest = new WeakMap()
const removedRetryTests = new WeakSet()
const retriedTestsToNumAttempts = new Map()
const efdTestStatuses = new Map()
const attemptToFixRetriedTestsStatuses = new Map()
const wrappedWorkerChannels = new WeakMap()
// New tests whose names contain likely dynamic data (timestamps, UUIDs, etc.)
// Populated in-process for runInBand, and via worker-report:trace for parallel mode.
const newTestsWithDynamicNames = new Set()
const loggedAttemptToFixTests = new Set()
const testSuiteMockedFiles = new Map()
const testsToBeRetried = new Set()
// Per-test: how many EFD retries were determined after the first execution.
const efdDeterminedRetries = new Map()
// Per-test: total executions to report, including retries Jest ran before the test they belong to.
const efdExpectedExecutions = new Map()
// Tests whose first run exceeded the 5-min threshold — tagged "slow".
const efdSlowAbortedTests = new Set()
// Tests whose first execution determines the duration-based EFD retry count.
const efdCandidates = new Set()
// Per-declaration dynamic ATR retry count, retained across attempts of the same Jest test object.
const dynamicAtrRetryCountByTest = new Map()
// Jest only accepts a suite-wide retry ceiling. Excluded and terminal dynamic failures are
// temporarily cleared to keep that ceiling from scheduling another retry, then
// restored before Jest reports the suite result.
const terminalRetryErrorsByTest = new Map()
// Custom environments may prevent extensions after their base constructor runs.
const retryResultHandlerRegistrations = new WeakMap()
// Tests that are genuinely new (not in known tests list).
const newTests = new Set()
const testSuiteJestObjects = new Map()
const deferredTestSuiteFinishes = new Map()
const testSuiteDatadogEnvironments = new Map()
const wrappedJestGlobals = new WeakSet()
const wrappedJestEsmLoaders = new WeakSet()
const wrappedJestObjects = new WeakSet()
const wrappedWorkerInitializers = new WeakSet()
const publishedRuntimeReferenceErrors = new WeakMap()
const jestEsmLoggingModulePathsByRuntime = new WeakMap()
const jestLoggingPackagesByRuntime = new WeakMap()
const instrumentedJestLoggingModules = new WeakMap()
const wrappedCoverageReporters = new WeakSet()
const coverageReporterRequires = new WeakMap()
const handledJestEvents = new WeakSet()

/**
 * @typedef {object} ConcurrentTestOptions
 * @property {(...args: unknown[]) => unknown} [concurrentTest]
 * @property {unknown} [concurrentTestThisArg]
 * @property {EfdRetryGate[]} [efdRetryGates]
 * @property {boolean} [isAttemptToFixRetry]
 * @property {boolean} [isEfdRetry]
 * @property {number} [efdRetryIndex]
 * @property {boolean} [isModified]
 * @property {(...args: unknown[]) => unknown} [sourceTestFn]
 * @property {string} [testParameters]
 * @property {number} [timeout]
 */

/**
 * @typedef {object} JestRetryOptions
 * @property {object} [concurrentTestState]
 * @property {EfdRetryGate[]} [efdRetryGates]
 * @property {object} jestEvent
 * @property {object} state
 * @property {boolean} [isModified]
 * @property {number} retryCount
 * @property {string} retryType
 * @property {string} testFullName
 */

/**
 * @typedef {object} EfdRetryGate
 * @property {Promise<boolean>} promise
 * @property {(shouldRun: boolean) => void} resolve
 */

/**
 * @typedef {object} DetachedEfdRetry
 * @property {object} ctx
 * @property {() => void} resolve
 * @property {() => void} start
 */

const ATR_RETRY_SUPPRESSION_FLAG = '_ddDisableAtrRetry'
const MINIMUM_JEST_VERSION = DD_MAJOR >= 6 ? '>=28.0.0' : '>=24.8.0'
const MINIMUM_JEST_VERSION_BEFORE_30 = DD_MAJOR >= 6 ? '>=28.0.0 <30.0.0' : '>=24.8.0 <30.0.0'
const MINIMUM_JEST_WORKER_VERSION_BEFORE_30 = DD_MAJOR >= 6 ? '>=28.0.0 <30.0.0' : '>=24.9.0 <30.0.0'
const MINIMUM_JEST_CONFIG_ASYNC_VERSION = DD_MAJOR >= 6 ? '>=28.0.0' : '>=25.1.0'
const MINIMUM_JEST_TEST_SCHEDULER_VERSION = DD_MAJOR >= 6 ? '>=28.0.0' : '>=27.0.0'
const MINIMUM_JEST_COVERAGE_BACKFILL_VERSION = '>=28.0.0'
const atrSuppressedErrors = new Map()
let hasWarnedDeprecatedJestVersion = false
let hasWarnedUnsupportedJestTestRunner = false
let isJestCoverageBackfillSupported = false
let hasFinishedTestSession = false
let jestEachBind

// Track quarantined tests whose errors were suppressed, keyed by "suite › testName"
const quarantinedFailingTests = new Set()

/**
 * @param {string} suite
 * @param {string} name
 * @param {{ mustFail: boolean, noAutoRetry: boolean }|undefined} annotations
 */
function getEffectiveManagementProperties (suite, name, annotations) {
  const properties = testManagementTests?.jest?.suites?.[suite]?.tests?.[name]?.properties
  if (!properties || !annotations) return properties
  return {
    ...properties,
    disabled: !annotations.mustFail && properties.disabled,
    quarantined: !annotations.mustFail && properties.quarantined,
    attempt_to_fix: !annotations.noAutoRetry && properties.attempt_to_fix,
  }
}

function getJestRepositoryRoot (readConfigsResult) {
  const configuredRepositoryRoot = readConfigsResult.configs
    ?.find(config => config.testEnvironmentOptions?._ddRepositoryRoot)
    ?.testEnvironmentOptions._ddRepositoryRoot

  return configuredRepositoryRoot || process.cwd()
}

/**
 * Sends suppressed quarantine test names from a worker process to the main process.
 * Supports both child_process (process.send) and worker_threads (parentPort.postMessage).
 * Returns true if the data was sent (worker mode), false if in main process (runInBand).
 *
 * @param {string[]} testNames
 */
function sendQuarantineInfoToMainProcess (testNames) {
  const payload = [JEST_WORKER_QUARANTINE_PAYLOAD_CODE, JSON.stringify(testNames)]

  if (process.send) {
    process.send(payload)
    return true
  }

  try {
    const { isMainThread, parentPort } = require('node:worker_threads')
    if (!isMainThread && parentPort) {
      parentPort.postMessage(payload)
      return true
    }
  } catch {
    // Not in a worker context
  }

  return false
}

// based on https://github.com/facebook/jest/blob/main/packages/jest-circus/src/formatNodeAssertErrors.ts#L41
function formatJestError (errors) {
  let error
  if (Array.isArray(errors)) {
    const [originalError, asyncError] = errors
    if (originalError === null || !originalError.stack) {
      error = asyncError
      error.message = originalError
    } else {
      error = originalError
    }
  } else {
    error = errors
  }
  return error
}

function warnDeprecatedJestVersion (frameworkVersion) {
  if (DD_MAJOR >= 6 || hasWarnedDeprecatedJestVersion || !frameworkVersion ||
      !satisfies(frameworkVersion, '<28.0.0')) {
    return
  }

  hasWarnedDeprecatedJestVersion = true
  // eslint-disable-next-line no-console
  console.warn(
    'dd-trace support for Jest<28.0.0 is deprecated and will be removed in dd-trace v6. ' +
      'Please upgrade Jest to >=28.0.0.'
  )
}

/** @param {object[]} configs resolved Jest project configurations */
function warnIfUnsupportedJestTestRunner (configs) {
  if (hasWarnedUnsupportedJestTestRunner || !testSessionConfigurationCh.hasSubscribers) return

  const usesUnsupportedTestRunner = getEnvironmentVariable('JEST_JASMINE') === '1' ||
    configs.some(config => !JEST_CIRCUS_TEST_RUNNER_PATH.test(config.testRunner))

  if (usesUnsupportedTestRunner) {
    hasWarnedUnsupportedJestTestRunner = true
    // eslint-disable-next-line no-console
    console.warn(UNSUPPORTED_JEST_TEST_RUNNER_WARNING)
  }
}

const isLineCoverageRequested = ['1', 'true'].includes(getEnvironmentVariable('DD_TEST_LINE_COVERAGE_ENABLED'))
/** @type {typeof import('../../dd-trace/src/ci-visibility/line-coverage') | undefined} */
let lineCoverage

/**
 * The line-coverage module, loaded only when per-test line coverage is requested: it pulls in a parser.
 *
 * @returns {typeof import('../../dd-trace/src/ci-visibility/line-coverage') | undefined}
 */
function getLineCoverage () {
  if (!isLineCoverageRequested) return
  lineCoverage ??= require('../../dd-trace/src/ci-visibility/line-coverage')
  return lineCoverage
}

/**
 * What the main process instruments for the test workers once the first test file goes to a worker: code that they
 * would each instrument for line coverage after loading the instrumenter cold (see instrument-requests.js).
 *
 * @type {{ root: string, cacheDirectories: string[] } | undefined}
 */
let lineCoverageRequests

/**
 * Plans to instrument code for the test workers when line coverage is collected, the workers are child processes,
 * and Jest caches transformed code, where the workers cache instrumented code.
 *
 * @param {{ runInBand?: boolean, workerThreads?: boolean, maxWorkers?: number }} globalConfig
 * @param {Array<{ cache?: boolean, cacheDirectory?: string }>} configs
 */
function planLineCoverageRequests (globalConfig, configs) {
  lineCoverageRequests = undefined
  if (!shouldCollectLineCoverage() || globalConfig.runInBand || globalConfig.workerThreads ||
      !(globalConfig.maxWorkers > 1)) {
    return
  }
  const cacheDirectories = new Set()
  for (const config of configs) {
    if (config.cache !== false && typeof config.cacheDirectory === 'string') cacheDirectories.add(config.cacheDirectory)
  }
  if (cacheDirectories.size > 0) {
    lineCoverageRequests = { root: repositoryRoot || process.cwd(), cacheDirectories: [...cacheDirectories] }
  }
}

function serveLineCoverageRequests () {
  const { root, cacheDirectories } = lineCoverageRequests
  lineCoverageRequests = undefined
  try {
    require('../../dd-trace/src/ci-visibility/line-coverage/instrument-requests')
      .serveInstrumentRequests(root, cacheDirectories)
  } catch (error) {
    log.debug('Line coverage could not instrument code for the test workers: %s', error.message)
  }
}

/**
 * Source maps by path, null for a path with no file: Jest names its cache files after a hash of
 * their content.
 *
 * @type {Map<string, string | null>}
 */
const sourceMapsByPath = new Map()

const INLINE_SOURCE_MAP_RE = /\/\/[#@] sourceMappingURL=data:application\/json[^,]*;base64,([\w+/=]+)\s*$/

/**
 * The source map of code Jest transformed: the file its transformer cached, or the one the code
 * carries inline.
 *
 * @param {string} code
 * @param {string | null | undefined} sourceMapPath
 * @returns {string | undefined}
 */
function getTransformedSourceMap (code, sourceMapPath) {
  if (sourceMapPath) {
    let sourceMap = sourceMapsByPath.get(sourceMapPath)
    if (sourceMap === undefined) {
      try {
        sourceMap = readFileSync(sourceMapPath, 'utf8')
      } catch {
        // Jest names a map file for code read from its cache whether or not one was written.
        sourceMap = null
      }
      sourceMapsByPath.set(sourceMapPath, sourceMap)
    }
    if (sourceMap !== null) return sourceMap
  }
  const inline = INLINE_SOURCE_MAP_RE.exec(code.slice(-4096))
  if (inline) return Buffer.from(inline[1], 'base64').toString('utf8')
}

const lineCoverageTransformers = new WeakSet()

/**
 * Hands the code of every module of the repository that `transformer` returns to the line-coverage
 * collector. This is the one place every Jest version passes module code through with its source
 * map: from 30.4 the runtime compiles it in a class that is not exported. ECMAScript modules, which
 * Jest compiles as source text modules, come through `transformAsync` when a transformer is
 * asynchronous.
 *
 * @param {object} transformer Jest's ScriptTransformer
 * @returns {object}
 */
function instrumentScriptTransformer (transformer) {
  if (!isLineCoverageRequested || typeof transformer?.transform !== 'function' ||
      lineCoverageTransformers.has(transformer)) {
    return transformer
  }
  lineCoverageTransformers.add(transformer)
  transformer.transform = shimmer.wrapFunction(transformer.transform, transform => function (filename, options) {
    return instrumentTransformResult(this, filename, options, transform.apply(this, arguments))
  })
  if (typeof transformer.transformAsync === 'function') {
    transformer.transformAsync = shimmer.wrapFunction(transformer.transformAsync, transformAsync =>
      function (filename, options) {
        return transformAsync.apply(this, arguments)
          .then(result => instrumentTransformResult(this, filename, options, result))
      })
  }
  return transformer
}

/**
 * @param {object} transformer Jest's ScriptTransformer
 * @param {string} filename
 * @param {{ supportsStaticESM?: boolean, isInternalModule?: boolean } | undefined} options
 * @param {{ code?: string, sourceMapPath?: string | null } | undefined} result
 */
function instrumentTransformResult (transformer, filename, options, result) {
  if (!lineCoverage?.isActive() || options?.isInternalModule || typeof result?.code !== 'string' ||
      !lineCoverage.shouldInstrument(filename)) {
    return result
  }
  // The result is Jest's cached object: leave it as it is.
  return {
    ...result,
    code: lineCoverage.instrumentSource(result.code, filename, {
      isModule: options?.supportsStaticESM === true,
      reuse: true,
      sourceMap: () => getTransformedSourceMap(result.code, result.sourceMapPath),
      // Instrumented code is cached where Jest caches transformed code, and only when Jest does.
      cacheDirectory: transformer?._config?.cache === false ? undefined : transformer?._config?.cacheDirectory,
      writeCache: isTestFileCached || filename !== activeTestSuiteAbsolutePath,
    }),
  }
}

function getTestEnvironmentOptions (config) {
  if (config.projectConfig && config.projectConfig.testEnvironmentOptions) { // newer versions
    return config.projectConfig.testEnvironmentOptions
  }
  if (config.testEnvironmentOptions) {
    return config.testEnvironmentOptions
  }
  return {}
}

const MAX_IGNORED_TEST_NAMES = 10

/**
 * @typedef {Parameters<typeof logTestOptimizationSummary>[0]} TestOptimizationSummary
 */

function getTestStats (testStatuses) {
  return testStatuses.reduce((acc, testStatus) => {
    acc[testStatus]++
    return acc
  }, { pass: 0, fail: 0 })
}

/**
 * Formats the ignored-failure section for the Test Optimization summary.
 *
 * @param {{
 *   efdNames: string[],
 *   quarantineNames: string[],
 *   totalCount: number,
 *   efdFailureCount: number
 * } | undefined} ignoredFailures
 */
function formatIgnoredFailuresSummary (ignoredFailures) {
  if (!ignoredFailures?.efdFailureCount) return ''

  const shown = ignoredFailures.efdNames.slice(0, MAX_IGNORED_TEST_NAMES)
  const more = ignoredFailures.efdNames.length - shown.length
  const moreSuffix = more > 0 ? `\n  ... and ${more} more` : ''
  let formattedItems = ''
  let isFirstItem = true
  for (const text of shown) {
    if (!isFirstItem) formattedItems += '\n'
    formattedItems += `  • ${text} (Early Flake Detection)`
    isFirstItem = false
  }
  formattedItems += moreSuffix

  return `${ignoredFailures.efdFailureCount} test failure(s) were ignored. Exit code set to 0.\n\n${formattedItems}`
}

/**
 * Logs a single "Datadog Test Optimization" summary at session end.
 *
 * @param {{
 *   efdNames: string[],
 *   quarantineNames: string[],
 *   totalCount: number,
 *   efdFailureCount: number
 * } | undefined} ignoredFailures
 * @param {NonNullable<TestOptimizationSummary['attemptToFixExecutions']>} attemptToFixExecutions
 * @param {boolean} allTestsSkipped
 */
function logSessionSummary (ignoredFailures, attemptToFixExecutions, allTestsSkipped) {
  logTestOptimizationSummary({
    attemptToFixExecutions,
    extraSections: [
      formatIgnoredFailuresSummary(ignoredFailures),
      allTestsSkipped ? TEST_IMPACT_ANALYSIS_ALL_TESTS_SKIPPED_MESSAGE : '',
    ],
    newTestsWithDynamicNames,
  })
  loggedAttemptToFixTests.clear()
}

function getTestStatusFromJestResult (status) {
  if (status === 'failed') return 'fail'
  if (status === 'passed') return 'pass'
}

function getAttemptToFixExecutionsFromJestResults (result) {
  const executions = new Map()
  const rootDir = result.globalConfig?.rootDir || process.cwd()

  for (const { testResults, testFilePath } of result.results.testResults) {
    const testSuite = getTestSuitePath(testFilePath, rootDir)
    const testManagementTestsForSuite = testManagementTests
      ?.jest
      ?.suites
      ?.[testSuite]
      ?.tests
    if (!testManagementTestsForSuite) continue

    for (const { fullName, status, _ddTestAnnotations } of testResults) {
      const testName = removeSeedSuffixFromTestName(fullName)
      const testManagementTest = getEffectiveManagementProperties(testSuite, testName, _ddTestAnnotations)
      if (!testManagementTest?.attempt_to_fix) continue
      const testStatus = getTestStatusFromJestResult(status) ||
        (status === 'pending' || status === 'todo' ? 'skip' : undefined)
      if (!testStatus) continue

      recordAttemptToFixExecution(executions, {
        testSuite,
        testName,
        status: testStatus,
        isDisabled: testManagementTest.disabled,
        isQuarantined: testManagementTest.quarantined,
      })
    }
  }

  return executions
}

/**
 * Records test-management results reported by Jest after all retries have finished.
 *
 * @param {{
 *   globalConfig?: { rootDir?: string },
 *   results: {
 *     testResults: Array<{
 *       testResults: Array<{ fullName: string, status: string }>,
 *       testFilePath: string
 *     }>
 *   }
 * }} result
 * @param {string[]} quarantineFailureNames
 */
function recordTestManagementExecutionsFromJestResults (result, quarantineFailureNames) {
  const rootDir = result.globalConfig?.rootDir || process.cwd()
  const failedQuarantinedTests = new Set(quarantineFailureNames)

  for (const { testResults, testFilePath } of result.results.testResults) {
    const testSuite = getTestSuitePath(testFilePath, rootDir)
    const testManagementTestsForSuite = testManagementTests
      ?.jest
      ?.suites
      ?.[testSuite]
      ?.tests
    if (!testManagementTestsForSuite) continue

    for (const { fullName, status, _ddTestAnnotations } of testResults) {
      const testName = removeSeedSuffixFromTestName(fullName)
      const testManagementTest = getEffectiveManagementProperties(testSuite, testName, _ddTestAnnotations)
      if (!testManagementTest) continue

      const name = `${testSuite} › ${testName}`
      recordTestManagementExecution({
        testSuite,
        testName,
        status: failedQuarantinedTests.has(name) ? 'fail' : getTestStatusFromJestResult(status),
        isAttemptToFix: testManagementTest.attempt_to_fix,
        isDisabled: testManagementTest.disabled,
        isQuarantined: testManagementTest.quarantined,
      })
    }
  }
}

function wrapConsoleErrorForJestReferenceErrors () {
  if (isConsoleErrorWrapped) return

  isConsoleErrorWrapped = true
  // eslint-disable-next-line no-console
  const originalConsoleError = console.error
  // eslint-disable-next-line no-console
  console.error = function () {
    const [message] = arguments
    if (
      typeof message === 'string' &&
      message.includes('Jest environment has been torn down') &&
      activeTestSuiteAbsolutePath
    ) {
      publishRuntimeReferenceError({ _testPath: activeTestSuiteAbsolutePath }, message)
    }
    return originalConsoleError.apply(this, arguments)
  }
}

function isDatadogJestEventHandled (event) {
  return event && typeof event === 'object' && handledJestEvents.has(event)
}

function markDatadogJestEventHandled (event) {
  if (event && typeof event === 'object') {
    handledJestEvents.add(event)
  }
}

/**
 * Gets the original Jest concurrent registration function behind a Datadog wrapper.
 *
 * @param {(...args: unknown[]) => unknown} concurrentTest
 * @returns {(...args: unknown[]) => unknown}
 */
function getOriginalConcurrentTest (concurrentTest) {
  return concurrentTest[DD_JEST_CONCURRENT_TEST_ORIGINAL] || concurrentTest
}

/**
 * Marks a Datadog concurrent registration wrapper with its original Jest function.
 *
 * @param {(...args: unknown[]) => unknown} wrappedConcurrentTest
 * @param {(...args: unknown[]) => unknown} originalConcurrentTest
 */
function setOriginalConcurrentTest (wrappedConcurrentTest, originalConcurrentTest) {
  Object.defineProperty(wrappedConcurrentTest, DD_JEST_CONCURRENT_TEST_ORIGINAL, {
    configurable: true,
    value: originalConcurrentTest,
  })
}

/**
 * Stops further retries only after Jest's test-result handlers have observed the failure.
 *
 * @param {{ name: string, test?: { errors: unknown[] } }} event
 */
function suppressTerminalRetryErrors (event) {
  if (event.name === 'test_done' && terminalRetryErrorsByTest.has(event.test)) {
    event.test.errors = []
  }
}

/**
 * Restores terminal failures before custom environments inspect the completed describe block.
 *
 * @param {{ name: string }} event
 */
function restoreTerminalRetryErrors (event) {
  if (event.name !== 'run_describe_finish' || terminalRetryErrorsByTest.size === 0) return

  for (const [test, errors] of terminalRetryErrorsByTest) {
    test.errors = errors
  }
  terminalRetryErrorsByTest.clear()
}

/**
 * Wraps a custom Jest environment handler so Datadog still observes events even
 * when the custom environment does not call `super.handleTestEvent`.
 *
 * @param {(event: object, state: object) => Promise<void>|void} handleTestEvent
 * @param {(event: object, state: object) => Promise<void>|void} datadogHandleTestEvent
 * @returns {(event: object, state: object) => Promise<void>|void}
 */
function getWrappedCustomHandleTestEvent (handleTestEvent, datadogHandleTestEvent) {
  if (
    !handleTestEvent ||
    handleTestEvent === datadogHandleTestEvent ||
    handleTestEvent[DD_JEST_HANDLE_TEST_EVENT_WRAPPED]
  ) {
    return handleTestEvent || datadogHandleTestEvent
  }

  const wrappedHandleTestEvent = function (event, state) {
    restoreTerminalRetryErrors(event)
    const result = handleTestEvent.call(this, event, state)
    const runDatadogHandler = value => {
      if (isDatadogJestEventHandled(event)) return value

      const datadogResult = datadogHandleTestEvent.call(this, event, state)
      if (typeof datadogResult?.then === 'function') {
        return datadogResult.then(() => value)
      }
      return value
    }

    if (event.name === 'add_test') {
      runDatadogHandler(result)
      return result
    }

    if (typeof result?.then === 'function') {
      return result.then(runDatadogHandler)
    }
    return runDatadogHandler(result)
  }
  wrappedHandleTestEvent[DD_JEST_HANDLE_TEST_EVENT_WRAPPED] = true
  return wrappedHandleTestEvent
}

/**
 * Mirrors the test selection checks Jest Circus performs after publishing `test_start`.
 *
 * @param {object} test
 * @param {boolean} hasFocusedTests
 * @param {RegExp|undefined} testNamePattern
 */
function isJestTestSkipped (test, hasFocusedTests, testNamePattern) {
  if (
    test.mode === 'skip' ||
    (hasFocusedTests && test.mode !== 'only') ||
    (testNamePattern && !testNamePattern.test(getRawJestTestName(test)))
  ) {
    return true
  }

  let parent = test.parent
  while (parent) {
    if (parent.mode === 'skip') return true
    parent = parent.parent
  }
  return false
}

function getWrappedEnvironment (BaseEnvironment, jestVersion) {
  const hasConcurrentTestsStartEvent = satisfies(jestVersion, '>=30.0.0')
  const hasTestsInChildren = satisfies(jestVersion, '>=26.0.0')

  /**
   * @param {object} describeBlock
   * @returns {object[]|undefined}
   */
  function getTestEntries (describeBlock) {
    return hasTestsInChildren ? describeBlock?.children : describeBlock?.tests
  }

  return class DatadogEnvironment extends BaseEnvironment {
    #activeDetachedEfdRetries
    #boundTestEach = new WeakSet()
    #describeRetryAttempts
    #detachedEfdRetryConcurrency
    #detachedEfdRetryQueue
    #discardedEfdRetryTests
    #earlyFlakeDetectionRetryPolicy
    #efdRetryGatesByName
    #expect
    #pendingPre30ConcurrentTests
    #registeringConcurrentTestState
    /** @type {Map<object, { finish: (finalStatus?: string) => void, finalStatus: string }>|undefined} */
    #pendingDescribeRetryFinishes
    /** @type {(() => void)|undefined} */
    #restoreSnapshotState
    /** @type {Set<string>|undefined} */
    #snapshotTestNames
    /** Whether per-test line coverage runs for this test file. */
    #isLineCoverageEnabled = false

    constructor (config, context) {
      super(config, context)
      const rootDir = config.globalConfig ? config.globalConfig.rootDir : config.rootDir
      this.rootDir = rootDir
      this.nameToParams = {}
      this.global._ddtrace = global._ddtrace
      this.hasSnapshotTests = undefined
      this.testSuiteAbsolutePath = context.testPath
      activeTestSuiteAbsolutePath = this.testSuiteAbsolutePath
      testSuiteDatadogEnvironments.set(this.testSuiteAbsolutePath, this)
      wrapConsoleErrorForJestReferenceErrors()
      this.globalConfig = config.globalConfig

      this.displayName = config.projectConfig?.displayName?.name || config.displayName
      this.testEnvironmentOptions = getTestEnvironmentOptions(config)
      this.#isLineCoverageEnabled = this.testEnvironmentOptions._ddLineCoverageEnabled === true
      if (this.#isLineCoverageEnabled) getLineCoverage()?.installGlobal(this.global)
      isTestFileCached = this.testEnvironmentOptions._ddLineCoverageCachesTestFiles !== false

      const repositoryRoot = this.testEnvironmentOptions._ddRepositoryRoot
      this.testSuite = getTestSuitePath(context.testPath, rootDir)

      // TODO: could we grab testPath from `this.getVmContext().expect.getState()` instead?
      // so we don't rely on context being passed (some custom test environment do not pass it)
      if (repositoryRoot) {
        this.testSourceFile = getTestSuitePath(context.testPath, repositoryRoot)
        this.repositoryRoot = repositoryRoot
      }

      this.isEarlyFlakeDetectionEnabled = this.testEnvironmentOptions._ddIsEarlyFlakeDetectionEnabled
      this.isFlakyTestRetriesEnabled = this.testEnvironmentOptions._ddIsFlakyTestRetriesEnabled
      this.flakyTestRetriesCount = this.testEnvironmentOptions._ddFlakyTestRetriesCount
      this.isDynamicAtrEnabled = this.testEnvironmentOptions._ddIsDynamicAtrEnabled
      this.dynamicAtrBuckets = this.testEnvironmentOptions._ddDynamicAtrBuckets
      this.isDiEnabled = this.testEnvironmentOptions._ddIsDiEnabled
      this.isKnownTestsEnabled = this.testEnvironmentOptions._ddIsKnownTestsEnabled
      this.isTestManagementTestsEnabled = this.testEnvironmentOptions._ddIsTestManagementTestsEnabled
      this.isImpactedTestsEnabled = this.testEnvironmentOptions._ddIsImpactedTestsEnabled
      this.hasConcurrentTests = false
      this.concurrentTestState = undefined
      this.concurrentTestContexts = new Map()
      this.concurrentTestStates = new WeakMap()
      this.concurrentTestSourceFns = new WeakMap()
      this.testParametersByFunction = new WeakMap()
      this.wrappedConcurrentTestFunctions = new WeakSet()
      this.jestEachBind = undefined
      this.#activeDetachedEfdRetries = 0
      this.#detachedEfdRetryConcurrency = 1
      this.#pendingPre30ConcurrentTests = 0
      this.#earlyFlakeDetectionRetryPolicy =
        this.testEnvironmentOptions._ddEarlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY

      if (this.isKnownTestsEnabled) {
        try {
          this.knownTestsForThisSuite = this.getKnownTestsForSuite(this.testEnvironmentOptions._ddKnownTests)

          if (!Array.isArray(this.knownTestsForThisSuite)) {
            log.warn('this.knownTestsForThisSuite is not an array so new test and Early Flake detection is disabled.')
            this.isEarlyFlakeDetectionEnabled = false
            this.isKnownTestsEnabled = false
          }
        } catch {
          // If there has been an error parsing the tests, we'll disable Early Flake Deteciton
          this.isEarlyFlakeDetectionEnabled = false
          this.isKnownTestsEnabled = false
        }
      }

      this.hasAutomaticRetries = false
      this.testResultAnnotations = []
      this.hasExplicitRetries = !!this.global[RETRY_TIMES]
      if (this.isFlakyTestRetriesEnabled) {
        const currentNumRetries = this.global[RETRY_TIMES]
        if (!currentNumRetries) {
          this.hasAutomaticRetries = true
          // When dynamic ATR is enabled, use the max bucket value as the initial count.
          // The actual duration-based count is computed per test after the first attempt.
          if (this.isDynamicAtrEnabled) {
            this.global[RETRY_TIMES] = Math.max(
              1,
              this.dynamicAtrBuckets
                ? Math.max(...this.dynamicAtrBuckets)
                : this.#earlyFlakeDetectionRetryPolicy.schedulingRetryCount
            )
          } else {
            this.global[RETRY_TIMES] = this.flakyTestRetriesCount
          }
        }
      }

      if (this.isTestManagementTestsEnabled) {
        try {
          const hasTestManagementTests = !!testManagementTests?.jest
          testManagementAttemptToFixRetries = this.testEnvironmentOptions._ddTestManagementAttemptToFixRetries
          this.testManagementTestsForThisSuite = hasTestManagementTests
            ? this.getTestManagementTestsForSuite(testManagementTests?.jest?.suites?.[this.testSuite]?.tests)
            : this.getTestManagementTestsForSuite(this.testEnvironmentOptions._ddTestManagementTests)
        } catch (e) {
          log.error('Error parsing test management tests', e)
          this.isTestManagementTestsEnabled = false
        }
      }

      if (this.isImpactedTestsEnabled) {
        try {
          this.modifiedFiles = modifiedFiles ?? this.testEnvironmentOptions._ddModifiedFiles
        } catch (e) {
          log.error('Error parsing impacted tests', e)
          this.isImpactedTestsEnabled = false
        }
      }

      this[DD_JEST_HANDLE_TEST_EVENT_DATADOG] = DatadogEnvironment.prototype.handleTestEvent
      this.wrapCustomHandleTestEvent(DatadogEnvironment.prototype.handleTestEvent)
    }

    /**
     * Rechecks custom `handleTestEvent` implementations after subclass instance fields
     * and constructors have run.
     *
     * @returns {Promise<void>|void}
     */
    setup () {
      this.wrapCustomHandleTestEvent(DatadogEnvironment.prototype.handleTestEvent)

      if (super.setup) {
        const result = super.setup()
        if (typeof result?.then === 'function') {
          return result.then(() => {
            this.wrapCustomHandleTestEvent(DatadogEnvironment.prototype.handleTestEvent)
          })
        }
        this.wrapCustomHandleTestEvent(DatadogEnvironment.prototype.handleTestEvent)
        return result
      }
    }

    /**
     * Rebuilds serial `test.each` so every generated row function keeps its parameters.
     *
     * @param {Function|undefined} test
     * @param {boolean} needsEachError
     */
    bindTestEach (test, needsEachError = false) {
      if (typeof test?.each !== 'function' || this.#boundTestEach.has(test)) return
      this.#boundTestEach.add(test)

      const bind = this.getJestEachBind()
      if (typeof bind !== 'function') {
        const environment = this
        shimmer.wrap(test, 'each', each => function (...args) {
          const testParameters = getFormattedJestTestParameters(args)
          const eachBind = each.apply(this, args)
          return function (...args) {
            const [testName] = args
            environment.setNameToParams(testName, testParameters)
            return eachBind.apply(this, args)
          }
        })
        return
      }

      // Jest creates each row function at runtime, so Orchestrion cannot associate parameters statically.
      const environment = this
      test.each = function wrappedTestEach (...eachArgs) {
        const testParameters = getFormattedJestTestParameters(eachArgs)
        return function (...testArgs) {
          let parameterIndex = 0
          const sourceTestFn = testArgs[1]
          const eachTest = function (testName, testFn, ...callArgs) {
            const parameters = testParameters?.[parameterIndex++]
            if (parameters !== undefined && typeof testFn === 'function') {
              environment.appendNameToParams(testName, parameters)
              environment.testParametersByFunction.set(
                testFn,
                getTestParametersString(environment.nameToParams, testName)
              )
            }
            copyTestAnnotations(sourceTestFn, testFn)
            return test.call(this, testName, testFn, ...callArgs)
          }
          const boundTest = bind(eachTest, !needsEachError, needsEachError)
          const eachBind = boundTest.apply(this, eachArgs)
          return eachBind.apply(this, testArgs)
        }
      }
    }

    /** @param {Function|undefined} test */
    bindTestEachGlobals (test) {
      this.bindTestEach(test)
      this.bindTestEach(test?.only)
      this.bindTestEach(test?.skip)
      this.bindTestEach(test?.failing, true)
      this.bindTestEach(test?.only?.failing, true)
      this.bindTestEach(test?.skip?.failing, true)
    }

    /**
     * Wraps Jest's concurrent test registration methods so eager concurrent bodies
     * in older Jest versions execute inside their test span context.
     *
     * @param {object} state
     */
    wrapConcurrentTest (state) {
      this.concurrentTestState = state
      this.wrapConcurrentTestGlobals(this.global.test, state)
    }

    /**
     * Wraps one Jest `test` function object's concurrent registration methods.
     *
     * @param {Function|undefined} test
     * @param {object} state
     */
    wrapConcurrentTestGlobals (test, state) {
      if (!state) return

      const concurrentTest = test?.concurrent
      if (typeof concurrentTest !== 'function') return

      this.wrapConcurrentTestFunction(test, 'concurrent', state)
      this.wrapConcurrentTestFunction(test.concurrent, 'only', state)
      this.wrapConcurrentTestFunction(test.concurrent, 'failing', state)
      this.wrapConcurrentTestFunction(test.concurrent.only, 'failing', state)
    }

    /**
     * Wraps one concurrent test function variant.
     *
     * @param {object} target
     * @param {string} methodName
     * @param {object} state
     */
    wrapConcurrentTestFunction (target, methodName, state) {
      let concurrentTest = target?.[methodName]
      if (typeof concurrentTest !== 'function' || this.wrappedConcurrentTestFunctions.has(concurrentTest)) return

      const originalConcurrentTest = getOriginalConcurrentTest(concurrentTest)
      if (originalConcurrentTest !== concurrentTest) {
        target[methodName] = originalConcurrentTest
        concurrentTest = originalConcurrentTest
      }
      if (typeof concurrentTest !== 'function') return

      const environment = this
      shimmer.wrap(target, methodName, concurrentTest => {
        return function wrappedConcurrentTest (testName, testFn, ...args) {
          if (typeof testFn !== 'function') {
            return concurrentTest.apply(this, arguments)
          }

          environment.hasConcurrentTests = true
          const asyncError = environment.isImpactedTestsEnabled
            ? new Error('Datadog concurrent test registration')
            : undefined
          const wrappedTestFn = environment.createConcurrentTestFn(testName, testFn, asyncError, state, {
            concurrentTest,
            concurrentTestThisArg: this,
            sourceTestFn: environment.concurrentTestSourceFns.get(testFn),
            timeout: args[0],
          })
          return environment.registerConcurrentTest(concurrentTest, this, testName, wrappedTestFn, ...args)
        }
      })

      const wrappedConcurrentTest = target[methodName]
      setOriginalConcurrentTest(wrappedConcurrentTest, concurrentTest)
      this.wrappedConcurrentTestFunctions.add(wrappedConcurrentTest)
      this.bindConcurrentEach(wrappedConcurrentTest, methodName === 'failing')
    }

    /**
     * Retains declaration identity when older Circus replaces the supplied callback.
     *
     * @param {Function} test
     * @param {unknown} thisArg
     * @param {string} testName
     * @param {Function} testFn
     * @param {...unknown} args
     */
    registerConcurrentTest (test, thisArg, testName, testFn, ...args) {
      const previous = this.#registeringConcurrentTestState
      this.#registeringConcurrentTestState = this.concurrentTestStates.get(testFn)
      try {
        return test.call(thisArg, testName, testFn, ...args)
      } finally {
        this.#registeringConcurrentTestState = previous
      }
    }

    /**
     * Rebuilds a concurrent `.each` helper so each generated row calls the wrapped test function.
     *
     * @param {Function} concurrentTest
     * @param {boolean} needsEachError
     */
    bindConcurrentEach (concurrentTest, needsEachError) {
      if (typeof concurrentTest?.each !== 'function') return

      const bind = this.getJestEachBind()
      if (typeof bind !== 'function') return

      const environment = this
      concurrentTest.each = function wrappedConcurrentEach (...eachArgs) {
        const testParameters = getFormattedJestTestParameters(eachArgs)
        return function (...testArgs) {
          let parameterIndex = 0
          const sourceTestFn = testArgs[1]
          const concurrentEachTest = function (testName, testFn, ...callArgs) {
            const parameters = testParameters?.[parameterIndex++]
            if (parameters !== undefined) {
              environment.appendNameToParams(testName, parameters)
            }
            if (typeof testFn === 'function' && typeof sourceTestFn === 'function') {
              copyTestAnnotations(sourceTestFn, testFn)
              environment.concurrentTestSourceFns.set(testFn, sourceTestFn)
            }
            return concurrentTest.call(this, testName, testFn, ...callArgs)
          }
          const boundTest = bind(concurrentEachTest, false, needsEachError)
          const eachBind = boundTest.apply(this, eachArgs)
          return eachBind.apply(this, testArgs)
        }
      }
    }

    /**
     * Creates a Jest test function wrapper and stores its concurrent execution state.
     *
     * @param {string} testName
     * @param {(...args: unknown[]) => unknown} testFn
     * @param {Error|undefined} asyncError
     * @param {object} state
     * @param {ConcurrentTestOptions|undefined} options
     * @returns {(...args: unknown[]) => unknown}
     */
    createConcurrentTestFn (testName, testFn, asyncError, state, options) {
      const concurrentTestState = {
        concurrentTest: options?.concurrentTest,
        concurrentTestThisArg: options?.concurrentTestThisArg,
        ctx: this.createConcurrentTestContext(testName, testFn, asyncError, state, options),
        numExecutions: 0,
        state,
        testFn,
      }
      concurrentTestState.ctx.concurrentTestState = concurrentTestState
      const environment = this
      const wrappedTestFn = shimmer.wrapFunction(testFn, testFn => function (...args) {
        return environment.runConcurrentTestFn(concurrentTestState, testFn, this, args)
      })
      copyTestAnnotations(options?.sourceTestFn || testFn, wrappedTestFn)
      this.concurrentTestStates.set(wrappedTestFn, concurrentTestState)
      return wrappedTestFn
    }

    /**
     * Gets Jest's table-driven test binder from the user's Jest installation.
     *
     * @returns {Function|undefined}
     */
    getJestEachBind () {
      if (this.jestEachBind !== undefined) return this.jestEachBind

      if (typeof jestEachBind === 'function') {
        this.jestEachBind = jestEachBind
        return this.jestEachBind
      }

      let jestEach
      try {
        const requireFromPath = createRequire(path.join(this.rootDir, 'package.json'))
        jestEach = requireFromPath('jest-each')
      } catch {
        try {
          const requireFromPath = createRequire(path.join(process.cwd(), 'package.json'))
          jestEach = requireFromPath('jest-each')
        } catch {
          jestEach = undefined
        }
      }
      this.jestEachBind = jestEach?.bind
      return this.jestEachBind
    }

    /**
     * Creates the context used to start and finish a concurrent test span.
     *
     * @param {string} testName
     * @param {(...args: unknown[]) => unknown} testFn
     * @param {Error|undefined} asyncError
     * @param {object} state
     * @param {ConcurrentTestOptions|undefined} options
     * @returns {object}
     */
    createConcurrentTestContext (testName, testFn, asyncError, state, options) {
      const testFullName = this.getTestNameFromAddTestEvent({ testName }, state)
      const isNewTest = this.isKnownTestsEnabled && !this.knownTestsForThisSuite?.includes(testFullName)
      const sourceTestFn = options?.sourceTestFn || testFn
      const policy = this.getTestPolicy(testFullName, sourceTestFn)
      const ctx = {
        name: testFullName,
        suite: this.testSuite,
        testSourceFile: this.testSourceFile,
        displayName: this.displayName,
        testParameters: options?.testParameters || getTestParametersString(this.nameToParams, testName),
        frameworkVersion: jestVersion,
        isNew: isNewTest,
        isEfdRetry: options?.isEfdRetry === true,
        efdRetryGates: options?.efdRetryGates,
        efdRetryIndex: options?.efdRetryIndex,
        ...policy,
        isAttemptToFixRetry: options?.isAttemptToFixRetry === true,
        isJestRetry: false,
        isModified: options?.isModified ?? this.isTestModified(asyncError, sourceTestFn),
        hasDynamicName: isNewTest && DYNAMIC_NAME_RE.test(testFullName),
        testSuiteAbsolutePath: this.testSuiteAbsolutePath,
        testTimeout: options?.timeout || state.testTimeout,
      }
      let contexts = this.concurrentTestContexts.get(testFullName)
      if (contexts) {
        contexts.push(ctx)
      } else {
        contexts = [ctx]
        this.concurrentTestContexts.set(testFullName, contexts)
      }
      return ctx
    }

    /**
     * Checks if a test overlaps modified lines for impacted-test detection.
     *
     * @param {Error|undefined} asyncError
     * @param {Function|undefined} testFn
     */
    isTestModified (asyncError, testFn) {
      if (!this.isImpactedTestsEnabled || !asyncError || typeof testFn !== 'function') return false

      const testStartLine = getTestLineStart(asyncError, this.testSuite)
      const testEndLine = getTestEndLine(getTestAnnotations(testFn).source || testFn, testStartLine)
      return isModifiedTest(
        this.testSourceFile,
        testStartLine,
        testEndLine,
        this.modifiedFiles,
        'jest'
      )
    }

    /**
     * Gets the next registered concurrent test context for a full Jest test name.
     *
     * @param {string} testName
     * @returns {object|undefined}
     */
    getNextConcurrentTestContext (testName) {
      const contexts = this.concurrentTestContexts.get(testName)
      if (!contexts?.length) return

      const ctx = contexts.shift()
      if (contexts.length === 0) {
        this.concurrentTestContexts.delete(testName)
      }
      return ctx
    }

    /**
     * Removes one registered concurrent test context from the name fallback queue.
     *
     * @param {string} testName
     * @param {object} ctx
     */
    removeConcurrentTestContext (testName, ctx) {
      const contexts = this.concurrentTestContexts.get(testName)
      if (!contexts?.length) return

      const contextIndex = contexts.indexOf(ctx)
      if (contextIndex === -1) return

      contexts.splice(contextIndex, 1)
      if (contexts.length === 0) {
        this.concurrentTestContexts.delete(testName)
      }
    }

    /**
     * Records formatted parameters for one table-driven Jest test declaration.
     *
     * @param {string} name
     * @param {unknown[]} params
     */
    setNameToParams (name, params) {
      this.nameToParams[name] = [...params]
    }

    /**
     * Appends formatted parameters for one table-driven Jest test row.
     *
     * @param {string} name
     * @param {unknown[]|object} params
     */
    appendNameToParams (name, params) {
      if (this.nameToParams[name]) {
        this.nameToParams[name].push(params)
      } else {
        this.nameToParams[name] = [params]
      }
    }

    /**
     * @param {object} concurrentTestState
     * @param {number|undefined} startedAt
     */
    completePre30ConcurrentTest (concurrentTestState, startedAt) {
      if (!concurrentTestState.trackEfdCompletion) return

      concurrentTestState.trackEfdCompletion = false
      const { ctx } = concurrentTestState
      if (startedAt !== undefined) {
        ctx.efdDurationMs = performance.now() - startedAt
        this.determineEfdRetries(ctx.name, ctx.efdDurationMs)
      }
      this.#pendingPre30ConcurrentTests--
      this.drainDetachedEfdRetries()
    }

    /**
     * @param {object} concurrentTestState
     * @param {unknown} result
     * @param {number|undefined} startedAt
     * @returns {unknown}
     */
    trackPre30ConcurrentTest (concurrentTestState, result, startedAt) {
      if (typeof result?.then !== 'function') {
        this.completePre30ConcurrentTest(concurrentTestState, startedAt)
        return result
      }

      return Promise.resolve(result).finally(() => {
        this.completePre30ConcurrentTest(concurrentTestState, startedAt)
      })
    }

    /**
     * @param {EfdRetryGate} retryGate
     * @param {object} ctx
     * @param {() => unknown} run
     * @returns {Promise<void>}
     */
    enqueueDetachedEfdRetry (retryGate, ctx, run) {
      /**
       * @param {() => void} resolve
       */
      const enqueue = (resolve) => {
        /**
         * @param {boolean} shouldRun
         */
        const onDecision = (shouldRun) => {
          if (!shouldRun) {
            ctx.isDiscardedEfdRetry = true
            resolve()
            return
          }

          /**
           * @type {() => void}
           */
          let start
          const startPromise = new Promise(resolve => {
            start = resolve
          })
          const retry = { ctx, resolve, start }
          /**
           * @param {unknown} error
           */
          const onRejected = (error) => {
            retry.ctx.detachedEfdRetryError = error
            this.finishDetachedEfdRetry(retry)
          }
          startPromise.then(() => this.runDetachedEfdRetryWithTimeout(ctx, run)).then(
            () => this.finishDetachedEfdRetry(retry),
            onRejected
          )
          this.#detachedEfdRetryQueue ??= []
          this.#detachedEfdRetryQueue.push(retry)
          this.drainDetachedEfdRetries()
        }
        retryGate.promise.then(onDecision)
      }
      return new Promise(enqueue)
    }

    /**
     * Applies the timeout Jest 28/29 cannot start around a detached concurrent retry body.
     *
     * @param {object} ctx
     * @param {() => unknown} run
     * @returns {Promise<void>}
     */
    runDetachedEfdRetryWithTimeout (ctx, run) {
      return new Promise((resolve, reject) => {
        let completed = false
        const timeoutId = realSetTimeout(() => {
          if (completed) return

          completed = true
          reject(new Error(`Exceeded timeout of ${ctx.testTimeout} ms for a test.`))
        }, ctx.testTimeout)

        const settle = (callback, value) => {
          if (completed) return

          completed = true
          timeoutId.unref?.()
          realClearTimeout(timeoutId)
          callback(value)
        }

        let result
        try {
          result = run()
        } catch (error) {
          settle(reject, error)
          return
        }
        Promise.resolve(result).then(
          () => settle(resolve),
          error => settle(reject, error)
        )
      })
    }

    drainDetachedEfdRetries () {
      const queue = this.#detachedEfdRetryQueue
      if (!queue) return

      while (
        this.#pendingPre30ConcurrentTests === 0 &&
        this.#activeDetachedEfdRetries < this.#detachedEfdRetryConcurrency &&
        queue.length > 0
      ) {
        this.#activeDetachedEfdRetries++
        queue.shift().start()
      }
    }

    /**
     * @param {DetachedEfdRetry} retry
     */
    finishDetachedEfdRetry (retry) {
      this.#activeDetachedEfdRetries--
      retry.resolve()
      this.drainDetachedEfdRetries()
    }

    /**
     * Preserves Jest's immediate error when a callback test also returns a value.
     *
     * @param {() => unknown} run
     * @param {(error?: Error) => void} done
     */
    runCallbackEfdRetry (run, done) {
      let result
      try {
        result = run()
      } catch (error) {
        done(error)
        return
      }
      if (result !== undefined) {
        done(new Error(
          "Test functions cannot both take a 'done' callback and return something. " +
          "Either use a 'done' callback, or return a promise."
        ))
      }
    }

    /**
     * Runs a concurrent test function inside its test span context.
     *
     * @param {{ ctx: object, numExecutions: number }} concurrentTestState
     * @param {(...args: unknown[]) => unknown} testFn
     * @param {object} thisArg
     * @param {unknown[]} args
     * @returns {unknown|void}
     */
    runConcurrentTestFn (concurrentTestState, testFn, thisArg, args) {
      const ctx = concurrentTestState.ctx
      if (ctx.isDisabled && !ctx.isAttemptToFix) {
        const done = args[0]
        if (typeof done === 'function') {
          done()
        }
        this.completePre30ConcurrentTest(concurrentTestState)
        return
      }

      const runTest = () => testFn.apply(thisArg, args)
      const runTestInContext = () => {
        if (!ctx.isAttemptToFixRetry && !ctx.isEfdRetry) {
          ctx.isJestRetry = concurrentTestState.numExecutions > 0
        }
        concurrentTestState.numExecutions++

        if (ctx.currentStore) {
          return testFnCh.runStores(ctx, runTest)
        }

        let result
        testStartCh.runStores(ctx, () => {
          result = testFnCh.runStores(ctx, runTest)
        })
        return result
      }

      const retryGate = ctx.efdRetryGates?.[ctx.efdRetryIndex - 1]
      if (retryGate && !hasConcurrentTestsStartEvent) {
        ctx.detachedEfdRetryPromise = this.enqueueDetachedEfdRetry(retryGate, ctx, runTestInContext)
        return
      }
      if (retryGate && typeof args[0] === 'function') {
        this.runCallbackEfdRetry(runTestInContext, args[0])
        return
      }

      if (!concurrentTestState.trackEfdCompletion) {
        return runTestInContext()
      }

      const startedAt = efdCandidates.has(ctx.name) ? performance.now() : undefined
      let result
      try {
        result = runTestInContext()
      } catch (error) {
        this.completePre30ConcurrentTest(concurrentTestState, startedAt)
        throw error
      }
      return this.trackPre30ConcurrentTest(concurrentTestState, result, startedAt)
    }

    /**
     * Ensures Datadog handles Jest circus events even when a custom environment overrides
     * `handleTestEvent` without calling `super.handleTestEvent`.
     *
     * @param {(event: object, state: object) => Promise<void>|void} datadogHandleTestEvent
     */
    wrapCustomHandleTestEvent (datadogHandleTestEvent) {
      const descriptor = Object.getOwnPropertyDescriptor(this, 'handleTestEvent')
      let handleTestEvent = getWrappedCustomHandleTestEvent(this.handleTestEvent, datadogHandleTestEvent)

      Object.defineProperty(this, 'handleTestEvent', {
        configurable: true,
        enumerable: descriptor?.enumerable ?? false,
        get () {
          return handleTestEvent
        },
        set (value) {
          handleTestEvent = getWrappedCustomHandleTestEvent(value, datadogHandleTestEvent)
        },
      })
    }

    /**
     * Jest snapshot counter issue during test retries
     *
     * Problem:
     * - Jest tracks snapshot calls using an internal counter per test name
     * - Each `toMatchSnapshot()` call increments this counter
     * - When a test is retried, it keeps the same name but the counter continues from where it left off
     *
     * Example Issue:
     * Original test run creates: `exports["test can do multiple snapshots 1"] = "hello"`
     * Retried test expects:      `exports["test can do multiple snapshots 2"] = "hello"`
     *
     * This mismatch causes snapshot tests to fail on retry because Jest is looking
     * for the wrong snapshot number. The solution is to reset the snapshot state.
     */
    resetSnapshotState () {
      try {
        const expectGlobal = this.getVmContext().expect
        const { snapshotState: { _counters: counters } } = expectGlobal.getState()
        if (counters) {
          counters.clear()
        }
      } catch (e) {
        log.warn('Error resetting snapshot state', e)
      }
    }

    /**
     * Jest mock state issue during test retries
     *
     * Problem:
     * - Jest tracks mock function calls using internal state (call count, call arguments, etc.)
     * - When a test is retried, the mock state is not automatically reset
     * - This causes assertions like `toHaveBeenCalledTimes(1)` to fail because the call count
     *   accumulates across retries
     *
     * The solution is to clear all mocks before each retry attempt.
     */
    resetMockState () {
      try {
        if (this.moduleMocker?.clearAllMocks) {
          this.moduleMocker.clearAllMocks()
          return
        }
        const jestObject = testSuiteJestObjects.get(this.testSuiteAbsolutePath)
        if (jestObject?.clearAllMocks) {
          jestObject.clearAllMocks()
        }
      } catch (e) {
        log.warn('Error resetting mock state', e)
      }
    }

    getSnapshotState () {
      return this.#expect?.getState?.()?.snapshotState
    }

    /**
     * Attributes snapshot increments to the executing test when serial and concurrent bodies can overlap.
     * Both Jest and image snapshot matchers write this shared counter directly.
     */
    #trackQuarantinedSnapshots () {
      if (!this.hasConcurrentTests || !this.testManagementTestsForThisSuite?.quarantined?.length) return

      const snapshotState = this.getSnapshotState()
      const descriptor = snapshotState && Object.getOwnPropertyDescriptor(snapshotState, 'unmatched')
      if (!descriptor?.configurable || typeof descriptor.value !== 'number') return

      let unmatched = descriptor.value
      try {
        Object.defineProperty(snapshotState, 'unmatched', {
          configurable: true,
          enumerable: descriptor.enumerable,
          get () { return unmatched },
          /** @param {number} value */
          set (value) {
            const ctx = /** @type {{ unmatchedSnapshots?: number }|undefined} */ (snapshotStorage.getStore())
            if (ctx?.unmatchedSnapshots !== undefined && value > unmatched) {
              ctx.unmatchedSnapshots += value - unmatched
            }
            unmatched = value
          },
        })
      } catch (error) {
        log.error('Could not track quarantined Jest snapshots: %s', error)
        return
      }

      if (activeSnapshotTrackers++ === 0) testFnCh.bindStore(snapshotStorage)
      this.#restoreSnapshotState = () => {
        try {
          Object.defineProperty(snapshotState, 'unmatched', { ...descriptor, value: unmatched })
        } catch (error) {
          log.error('Could not restore Jest snapshot state: %s', error)
        } finally {
          if (--activeSnapshotTrackers === 0) testFnCh.unbindStore(snapshotStorage)
        }
      }
    }

    /**
     * Keeps the snapshot results of a quarantined test from failing the run.
     *
     * Jest fails the run on unmatched or obsolete snapshots even when no test failed.
     *
     * @param {object} test
     */
    ignoreQuarantinedSnapshotResults (test) {
      const ctx = testContexts.get(test)
      const unmatchedBeforeTest = ctx?.unmatchedSnapshotsBeforeTest
      const unmatchedSnapshots = ctx?.unmatchedSnapshots
      // Jest retries the attempts that still have errors and resets their snapshot results itself.
      if ((unmatchedBeforeTest === undefined && unmatchedSnapshots === undefined) || test.errors?.length) return

      const snapshotState = this.getSnapshotState()
      if (!snapshotState) return

      if (unmatchedSnapshots !== undefined) {
        snapshotState.unmatched -= unmatchedSnapshots
        ctx.unmatchedSnapshots = 0
      } else if (snapshotState.unmatched > unmatchedBeforeTest) {
        snapshotState.unmatched = unmatchedBeforeTest
      }
      // Jest's name-based marker can consume other tests' keys, so delete only keys owned by this test.
      const keys = snapshotState._uncheckedKeys
      const testNames = this.#snapshotTestNames
      if (!keys?.delete || !testNames) return
      const testName = getRawJestTestName(test)
      const hintPrefix = `${testName}: `
      for (const key of keys) {
        const snapshotName = key.slice(0, key.lastIndexOf(' '))
        if (snapshotName !== testName && !snapshotName.startsWith(hintPrefix)) continue
        let belongsToAnotherTest = false
        // Snapshot names do not identify their owner when another registered name matches the same key.
        for (const name of testNames) {
          if (name !== testName &&
            (snapshotName === name || snapshotName.startsWith(`${name}: `))) {
            belongsToAnotherTest = true
            break
          }
        }
        if (!belongsToAnotherTest) keys.delete(key)
      }
    }

    /**
     * @param {string} testName
     * @param {Function|undefined} testFn
     */
    getTestPolicy (testName, testFn) {
      const { mustFail, noAutoRetry } = getTestAnnotations(testFn)
      const properties = this.isTestManagementTestsEnabled ? this.testManagementTestsForThisSuite : undefined
      return {
        mustFail,
        noAutoRetry,
        assignedManagementProperties: {
          isAttemptToFix: !!properties?.attemptToFix?.includes(testName),
          isDisabled: !!properties?.disabled?.includes(testName),
          isQuarantined: !!properties?.quarantined?.includes(testName),
        },
        isAttemptToFix: !noAutoRetry && !!properties?.attemptToFix?.includes(testName),
        isDisabled: !mustFail && !!properties?.disabled?.includes(testName),
        isQuarantined: !mustFail && !!properties?.quarantined?.includes(testName),
      }
    }

    // This function returns an array if the known tests are valid and null otherwise.
    getKnownTestsForSuite (suiteKnownTests) {
      // `suiteKnownTests` is `this.testEnvironmentOptions._ddKnownTests`,
      // which is only set if jest is configured to run in parallel.
      if (suiteKnownTests) {
        return suiteKnownTests
      }
      // Global variable `knownTests` is set only in the main process.
      // If jest is configured to run serially, the tests run in the same process, so `knownTests` is set.
      // The assumption is that if the key `jest` is defined in the dictionary, the response is valid.
      if (knownTests?.jest) {
        return knownTests.jest[this.testSuite] || []
      }
      return null
    }

    getTestManagementTestsForSuite (testManagementTests) {
      if (this.testManagementTestsForThisSuite) {
        return this.testManagementTestsForThisSuite
      }
      if (!testManagementTests) {
        return {
          attemptToFix: [],
          disabled: [],
          quarantined: [],
        }
      }
      let testManagementTestsForSuite = testManagementTests
      // If jest is using workers, test management tests are serialized to json.
      // If jest runs in band, they are not.
      if (typeof testManagementTestsForSuite === 'string') {
        testManagementTestsForSuite = JSON.parse(testManagementTestsForSuite)
      }

      const result = {
        attemptToFix: [],
        disabled: [],
        quarantined: [],
      }

      for (const [testName, { properties }] of Object.entries(testManagementTestsForSuite)) {
        if (properties?.attempt_to_fix) {
          result.attemptToFix.push(testName)
        }
        if (properties?.disabled) {
          result.disabled.push(testName)
        }
        if (properties?.quarantined) {
          result.quarantined.push(testName)
        }
      }

      return result
    }

    /**
     * @param {number} retryCount
     * @returns {EfdRetryGate[]}
     */
    createEfdRetryGates (retryCount) {
      const gates = []
      for (let retryIndex = 0; retryIndex < retryCount; retryIndex++) {
        /** @type {(shouldRun: boolean) => void} */
        let resolveGate
        const promise = new Promise(resolve => {
          resolveGate = resolve
        })
        gates.push({ promise, resolve: resolveGate })
      }
      return gates
    }

    /**
     * Registers retry tests while Jest still accepts additions to the test tree.
     *
     * @param {JestRetryOptions} options
     */
    retryTest ({
      concurrentTestState: registeredConcurrentTestState,
      efdRetryGates,
      jestEvent,
      state,
      isModified,
      retryCount,
      retryType,
    }) {
      const { testName, fn, mode, timeout } = jestEvent
      const isAttemptToFixRetry = retryType === 'Test Management (Attempt to Fix)'
      const isEfdRetry = retryType === 'Impacted tests' || retryType === 'Early flake detection'
      const concurrentTestState = registeredConcurrentTestState || this.concurrentTestStates.get(fn)
      let originalTest
      if (isEfdRetry && !efdRetryGates) {
        originalTest = getTestEntries(state.currentDescribeBlock)?.at(-1)
        if (originalTest?.fn !== fn) {
          log.error('%s could not retain its original Jest test', retryType)
          return 0
        }
      }
      let registeredRetryCount = 0
      for (let retryIndex = 1; retryIndex <= retryCount; retryIndex++) {
        const testEntries = getTestEntries(state.currentDescribeBlock)
        const initialTestCount = testEntries?.length
        let retryFn
        if (concurrentTestState) {
          const test = concurrentTestState.concurrentTest ??
            getOriginalConcurrentTest(this.global.test?.concurrent)
          if (typeof test !== 'function') {
            log.error('%s could not retry concurrent test because test is undefined', retryType)
            continue
          }
          retryFn = this.createConcurrentTestFn(
            testName,
            concurrentTestState.testFn,
            undefined,
            concurrentTestState.state,
            {
              concurrentTest: concurrentTestState.concurrentTest,
              concurrentTestThisArg: concurrentTestState.concurrentTestThisArg,
              efdRetryGates,
              efdRetryIndex: retryIndex,
              isAttemptToFixRetry,
              isEfdRetry,
              isModified: isModified ?? concurrentTestState.ctx.isModified,
              testParameters: concurrentTestState.ctx.testParameters,
              timeout,
            }
          )
          this.registerConcurrentTest(test, concurrentTestState.concurrentTestThisArg, testName, retryFn, timeout)
        } else if (this.global.test) {
          const test = mode === 'only' ? this.global.test.only : this.global.test
          // The child-count check below proves Jest added a node, so retries can share the test
          // function instead of retaining one wrapper per scheduled execution.
          retryFn = fn
          test(testName, retryFn, timeout)
        } else {
          log.error('%s could not retry test because global.test is undefined', retryType)
          continue
        }

        if (isEfdRetry) {
          const retryTest = testEntries?.length === initialTestCount + 1 ? testEntries.at(-1) : undefined
          if (retryTest?.fn !== retryFn) {
            log.error('%s could not retain its pre-registered Jest retry', retryType)
            continue
          }
          efdRetryMetadataByTest.set(retryTest, {
            isModified: Boolean(isModified),
            originalTest,
            retryIndex,
          })
        }
        registeredRetryCount++
      }
      return registeredRetryCount
    }

    /**
     * Registers retries for the test Jest just added, keeping a registration failure out of the
     * `add_test` dispatch, where Jest would report it as a test file error.
     *
     * @param {JestRetryOptions} retryOptions
     */
    registerRetryTests (retryOptions) {
      // Jest turns later additions into "Cannot add a test after tests have started running".
      if (retryOptions.state.hasStarted) {
        log.error('%s could not register retries after Jest started', retryOptions.retryType)
        return false
      }

      const testEntries = getTestEntries(retryOptions.state.currentDescribeBlock)
      const initialTestCount = testEntries?.length
      try {
        const registeredRetryCount = this.retryTest(retryOptions)
        if (registeredRetryCount === retryOptions.retryCount) return true
      } catch (error) {
        log.error('%s could not register retries', retryOptions.retryType, error)
      }

      if (testEntries && initialTestCount !== undefined) {
        const retryTests = testEntries.splice(initialTestCount)
        for (const retryTest of retryTests) {
          removedRetryTests.add(retryTest)
          const retryCtx = this.concurrentTestStates.get(retryTest.fn)?.ctx
          if (retryCtx) {
            this.removeConcurrentTestContext(retryOptions.testFullName, retryCtx)
          }
        }
        const tests = retryOptions.state.currentDescribeBlock?.tests
        if (tests) {
          let writeIndex = 0
          for (const test of tests) {
            if (!removedRetryTests.has(test)) {
              tests[writeIndex++] = test
            }
          }
          tests.length = writeIndex
        }
      }
      this.#efdRetryGatesByName?.delete(retryOptions.testFullName)
      log.error('%s did not register every retry', retryOptions.retryType)
      return false
    }

    /**
     * Drops the pre-registered EFD retries that exceed the retry count Jest may still run.
     *
     * @param {string} testName
     * @param {object} executedTest The Jest test node that selected the retry count.
     * @param {number} [retryCount] Retries to keep. Every retry is dropped when omitted.
     */
    discardEfdRetries (testName, executedTest, retryCount = 0) {
      const siblings = getTestEntries(executedTest.parent)
      const executedTestIndex = siblings ? siblings.indexOf(executedTest) : -1
      if (executedTestIndex === -1) return 0

      const originalTest = efdRetryMetadataByTest.get(executedTest)?.originalTest ?? executedTest

      // Circus iterates children live, so only entries after the test that just ran may move.
      // Whichever pre-registered slot runs first is the original execution; the next retryCount
      // slots are its retries, independent of Jest's randomized physical node order.
      let runnableRetryCount = 0
      let writeIndex = executedTestIndex + 1
      for (let readIndex = writeIndex; readIndex < siblings.length; readIndex++) {
        const sibling = siblings[readIndex]
        const siblingOriginalTest = efdRetryMetadataByTest.get(sibling)?.originalTest
        if (sibling === originalTest || siblingOriginalTest === originalTest) {
          if (runnableRetryCount >= retryCount) {
            removedRetryTests.add(sibling)
            const discardedCtx = this.concurrentTestStates.get(sibling.fn)?.ctx
            if (discardedCtx) {
              this.removeConcurrentTestContext(testName, discardedCtx)
            }
            continue
          }
          runnableRetryCount++
        }
        siblings[writeIndex++] = sibling
      }
      siblings.length = writeIndex

      const tests = executedTest.parent?.tests
      if (tests) {
        writeIndex = 0
        for (const test of tests) {
          if (!removedRetryTests.has(test)) {
            tests[writeIndex++] = test
          }
        }
        tests.length = writeIndex
      }
      return runnableRetryCount
    }

    /**
     * @param {object} describeBlock
     * @param {boolean} hasFocusedTests
     * @param {RegExp|undefined} testNamePattern
     */
    markPre30ConcurrentTests (describeBlock, hasFocusedTests, testNamePattern) {
      if (describeBlock.mode === 'skip') return 0

      let testCount = 0
      for (const child of describeBlock.children) {
        if (child.type === 'describeBlock') {
          testCount += this.markPre30ConcurrentTests(child, hasFocusedTests, testNamePattern)
          continue
        }
        if (
          child.type !== 'test' ||
          !child.concurrent ||
          efdRetryMetadataByTest.has(child) ||
          isJestTestSkipped(child, hasFocusedTests, testNamePattern)
        ) {
          continue
        }

        const concurrentTestState = this.concurrentTestStates.get(child.fn)
        if (concurrentTestState) {
          concurrentTestState.trackEfdCompletion = true
          testCount++
        }
      }
      return testCount
    }

    /**
     * @param {object} describeBlock
     * @param {object} state
     */
    preparePre30ConcurrentTests (describeBlock, state) {
      const testNamePattern = state.testNamePattern
        ? new RegExp(state.testNamePattern.source, state.testNamePattern.flags)
        : undefined
      this.#detachedEfdRetryConcurrency = state.maxConcurrency ?? 1
      this.#detachedEfdRetryQueue = []
      this.#pendingPre30ConcurrentTests = this.markPre30ConcurrentTests(
        describeBlock,
        state.hasFocusedTests,
        testNamePattern
      )
      this.drainDetachedEfdRetries()
    }

    /**
     * @param {object[]} tests
     */
    orderConcurrentEfdRetries (tests) {
      if (!this.#efdRetryGatesByName) return

      const retryTests = []
      let originalTestIndex = 0
      for (const test of tests) {
        if (efdRetryMetadataByTest.has(test)) {
          retryTests.push(test)
        } else {
          tests[originalTestIndex++] = test
        }
      }
      for (const retryTest of retryTests) {
        tests[originalTestIndex++] = retryTest
      }
    }

    /**
     * @param {string} testName
     * @param {number} durationMs
     */
    determineEfdRetries (testName, durationMs) {
      if (efdDeterminedRetries.has(testName)) return

      const retryCount = getEfdRetryCountForDuration(durationMs, this.#earlyFlakeDetectionRetryPolicy)
      efdDeterminedRetries.set(testName, retryCount)
      efdExpectedExecutions.set(testName, retryCount + 1)
      const retryGates = this.#efdRetryGatesByName?.get(testName)
      if (retryGates) {
        for (let retryIndex = 0; retryIndex < retryGates.length; retryIndex++) {
          retryGates[retryIndex].resolve(retryIndex < retryCount)
        }
      }
      if (retryCount === 0) {
        efdSlowAbortedTests.add(testName)
      }
    }

    removeDiscardedEfdRetries () {
      if (!this.#discardedEfdRetryTests) return

      for (const retryTest of this.#discardedEfdRetryTests) {
        const siblings = getTestEntries(retryTest.parent)
        const retryTestIndex = siblings?.indexOf(retryTest) ?? -1
        if (retryTestIndex !== -1) {
          siblings.splice(retryTestIndex, 1)
        }
      }
      this.#discardedEfdRetryTests = undefined
    }

    // The `add_test` payload has no test node, so derive its full name from the current describe block.
    getTestNameFromAddTestEvent (event, state) {
      const describeSuffix = getRawJestTestName(state.currentDescribeBlock)
      const testName = describeSuffix ? `${describeSuffix} ${event.testName}` : event.testName
      return removeSeedSuffixFromTestName(testName)
    }

    /**
     * Classifies a newly registered test and pre-registers every retry Jest may need.
     *
     * @param {object} event
     * @param {object} state
     */
    handleAddTestEvent (event, state) {
      if (event.concurrent) {
        this.hasConcurrentTests = true
      }
      const registeredTest = getTestEntries(state.currentDescribeBlock)?.at(-1)
      if (registeredTest && this.testManagementTestsForThisSuite?.quarantined?.length) {
        this.#snapshotTestNames ??= new Set()
        this.#snapshotTestNames.add(getRawJestTestName(registeredTest))
      }
      if (event.failing) {
        return
      }

      const testFullName = this.getTestNameFromAddTestEvent(event, state)
      const concurrentTestState = this.concurrentTestStates.get(event.fn) ||
        this.#registeringConcurrentTestState
      if (concurrentTestState && registeredTest?.fn === event.fn) {
        testContexts.set(registeredTest, concurrentTestState.ctx)
      }
      if (retriedTestsToNumAttempts.has(testFullName)) {
        return
      }
      const isSkipped = event.mode === 'todo' || event.mode === 'skip'
      const { isAttemptToFix, isDisabled, noAutoRetry } = this.getTestPolicy(testFullName, event.fn)
      if (isAttemptToFix && !isSkipped) {
        retriedTestsToNumAttempts.set(testFullName, 0)
        testsToBeRetried.add(testFullName)
        const retriesRegistered = this.registerRetryTests({
          concurrentTestState,
          jestEvent: event,
          state,
          retryCount: testManagementAttemptToFixRetries,
          retryType: 'Test Management (Attempt to Fix)',
          testFullName,
        })
        if (!retriesRegistered) {
          retriedTestsToNumAttempts.delete(testFullName)
          testsToBeRetried.delete(testFullName)
        }
      }

      const isModified = this.isImpactedTestsEnabled && (
        concurrentTestState?.ctx?.isModified ||
        this.isTestModified(event.asyncError, event.fn)
      )
      const isNew = this.isKnownTestsEnabled && !this.knownTestsForThisSuite.includes(testFullName)

      if (isNew && !isSkipped && !isAttemptToFix) {
        newTests.add(testFullName)
        if (DYNAMIC_NAME_RE.test(testFullName)) {
          // Populated directly for runInBand; for parallel workers the main process
          // collects these from the TEST_HAS_DYNAMIC_NAME span tag via worker-report:trace.
          newTestsWithDynamicNames.add(`${this.testSuite} › ${testFullName}`)
        }
      }

      if (
        noAutoRetry ||
        isAttemptToFix ||
        isDisabled ||
        isSkipped ||
        !this.isEarlyFlakeDetectionEnabled ||
        !hasEfdRetries(this.#earlyFlakeDetectionRetryPolicy) ||
        (!isNew && !isModified)
      ) {
        return
      }

      retriedTestsToNumAttempts.set(testFullName, 0)
      testsToBeRetried.add(testFullName)
      const schedulingRetryCount = this.#earlyFlakeDetectionRetryPolicy.schedulingRetryCount
      const efdRetryGates = concurrentTestState
        ? this.createEfdRetryGates(schedulingRetryCount)
        : undefined
      if (efdRetryGates) {
        this.#efdRetryGatesByName ??= new Map()
        this.#efdRetryGatesByName.set(testFullName, efdRetryGates)
      }
      const retriesRegistered = this.registerRetryTests({
        concurrentTestState,
        efdRetryGates,
        isModified,
        jestEvent: event,
        state,
        retryCount: schedulingRetryCount,
        retryType: isModified ? 'Impacted tests' : 'Early flake detection',
        testFullName,
      })
      if (retriesRegistered) {
        efdCandidates.add(testFullName)
      } else {
        retriedTestsToNumAttempts.delete(testFullName)
        testsToBeRetried.delete(testFullName)
      }
    }

    async handleTestEvent (event, state) {
      if (isDatadogJestEventHandled(event)) return
      markDatadogJestEventHandled(event)

      if (event.name === 'add_test') {
        this.handleAddTestEvent(event, state)
      }

      restoreTerminalRetryErrors(event)

      if (super.handleTestEvent) {
        await super.handleTestEvent(event, state)
      }

      if (event.name === 'run_start') {
        this.#finishPendingDescribeRetries()
        this.#describeRetryAttempts = undefined
        this.#trackQuarantinedSnapshots()
        const registerResultHandler = retryResultHandlerRegistrations.get(this)
        retryResultHandlerRegistrations.delete(this)
        registerResultHandler?.()
      } else if (event.name === 'setup') {
        this.#expect = event.runtimeGlobals?.expect ?? this.global.expect
        this.wrapConcurrentTest(state)
        this.wrapConcurrentTestGlobals(event.runtimeGlobals?.test, state)
        this.bindTestEachGlobals(event.runtimeGlobals?.test ?? this.global.test)
      }
      if (
        event.name === 'run_describe_start' &&
        !hasConcurrentTestsStartEvent &&
        !event.describeBlock.parent &&
        this.#efdRetryGatesByName?.size > 0
      ) {
        this.preparePre30ConcurrentTests(event.describeBlock, state)
      }
      if (event.name === 'describe_retry' && this.#describeRetryAttempts) {
        const block = event.describeBlock
        this.#describeRetryAttempts.set(block, (this.#describeRetryAttempts.get(block) ?? 0) + 1)
        // Replaying a parent gives each nested describe a fresh native retry budget.
        const blocks = [block]
        while (blocks.length) {
          for (const child of blocks.pop().children) {
            if (child.type !== 'describeBlock') continue
            this.#describeRetryAttempts.delete(child)
            blocks.push(child)
          }
        }
      }
      if (event.name === 'concurrent_tests_start') {
        this.orderConcurrentEfdRetries(event.tests)
      } else if (event.name === 'test_start') {
        const pendingFinish = this.#pendingDescribeRetryFinishes?.get(event.test)
        if (pendingFinish) {
          this.#pendingDescribeRetryFinishes?.delete(event.test)
          // An actual replay makes the preceding execution nonterminal.
          pendingFinish.finish()
        }
        const testName = getJestTestName(event.test)
        const registeredConcurrentTestState = testContexts.get(event.test)?.concurrentTestState
        const concurrentTestState = this.concurrentTestStates.get(event.test.fn) ||
          registeredConcurrentTestState
        // Older Circus replaces concurrent callbacks after registration to schedule their execution.
        copyTestAnnotations(concurrentTestState?.testFn, event.test.fn)
        const { isAttemptToFix, isDisabled, isQuarantined, mustFail, noAutoRetry, assignedManagementProperties } =
          this.getTestPolicy(testName, event.test.fn)
        if (!isAttemptToFix && isDisabled) {
          event.test.mode = 'skip'
        }
        if (
          event.test.mode === 'todo' ||
          isJestTestSkipped(event.test, state.hasFocusedTests, state.testNamePattern)
        ) {
          return
        }

        let concurrentCtx = concurrentTestState?.ctx
        if (concurrentCtx) {
          this.removeConcurrentTestContext(testName, concurrentCtx)
        } else if (event.test.concurrent) {
          concurrentCtx = this.getNextConcurrentTestContext(testName)
        }
        if (hasConcurrentTestsStartEvent && concurrentCtx?.efdRetryGates) {
          const retryGate = concurrentCtx.efdRetryGates[concurrentCtx.efdRetryIndex - 1]
          const shouldRun = await retryGate.promise
          if (!shouldRun) {
            concurrentCtx.isDiscardedEfdRetry = true
            event.test.mode = 'skip'
            return
          }
        }
        if (testsToBeRetried.has(testName)) {
          // This is needed because we're retrying tests with the same name
          this.resetSnapshotState()
          this.resetMockState()
        }

        let isNewTest = false
        let numEfdRetry = null
        let numOfAttemptsToFixRetries = null
        const testParameters = concurrentCtx?.testParameters ||
          concurrentTestState?.ctx?.testParameters ||
          this.testParametersByFunction.get(event.test.fn) ||
          getTestParametersString(this.nameToParams, event.test.name)

        if (isAttemptToFix) {
          numOfAttemptsToFixRetries = retriedTestsToNumAttempts.get(testName)
          retriedTestsToNumAttempts.set(testName, numOfAttemptsToFixRetries + 1)
        }

        const efdRetryMetadata = efdRetryMetadataByTest.get(event.test)
        let isModified = efdRetryMetadata?.isModified ||
          this.isTestModified(event.test.asyncError, event.test.fn)
        if (concurrentCtx?.isModified || concurrentTestState?.ctx?.isModified) {
          isModified = true
        }

        if (this.isKnownTestsEnabled) {
          isNewTest = newTests.has(testName)
        }

        const willRunEfd = !noAutoRetry && this.isEarlyFlakeDetectionEnabled &&
          hasEfdRetries(this.#earlyFlakeDetectionRetryPolicy) &&
          (isNewTest || isModified)
        event.test[ATR_RETRY_SUPPRESSION_FLAG] = Boolean(isAttemptToFix || willRunEfd)

        if (!isAttemptToFix && willRunEfd) {
          numEfdRetry = retriedTestsToNumAttempts.get(testName)
          retriedTestsToNumAttempts.set(testName, numEfdRetry + 1)
        }

        const isJestRetry = event.test?.invocations > 1
        const hasDynamicName = isNewTest && DYNAMIC_NAME_RE.test(testName)
        const ctx = concurrentCtx || concurrentTestState?.ctx || {}
        ctx.name = testName
        ctx.suite = this.testSuite
        ctx.testSourceFile = this.testSourceFile
        ctx.displayName = this.displayName
        ctx.testParameters = testParameters
        ctx.frameworkVersion = jestVersion
        ctx.isNew = isNewTest
        ctx.isEfdRetry ||= numEfdRetry > 0
        ctx.efdRetryIndex ??= efdRetryMetadata?.retryIndex
        ctx.isAttemptToFix = isAttemptToFix
        ctx.isAttemptToFixRetry ||= numOfAttemptsToFixRetries > 0
        ctx.isJestRetry = isJestRetry
        ctx.assignedManagementProperties = assignedManagementProperties
        ctx.mustFail = mustFail
        ctx.noAutoRetry = noAutoRetry
        if (noAutoRetry && state.describeRetryOptions) {
          ctx.hasDescribeRetryPolicy = false
          ctx.hasDescribeRetriesRemaining = false
          for (let block = event.test.parent; block; block = block.parent) {
            const options = state.describeRetryOptions.get(block)
            if (!options) continue
            this.#describeRetryAttempts ??= new WeakMap()
            ctx.hasDescribeRetryPolicy = true
            const retryCount = Number.parseInt(options.numRetries, 10) || 0
            if (retryCount > (this.#describeRetryAttempts.get(block) ?? 0)) {
              ctx.hasDescribeRetriesRemaining = true
              break
            }
          }
        }
        ctx.hadErrorsBeforeExecution = event.test.errors.length > 0
        ctx.isDisabled = isDisabled
        ctx.isQuarantined = isQuarantined
        ctx.isModified = isModified
        ctx.hasDynamicName = hasDynamicName
        ctx.testSuiteAbsolutePath = this.testSuiteAbsolutePath
        ctx.describeBlock = event.test.parent
        if (concurrentTestState) {
          ctx.concurrentTestState = concurrentTestState
          concurrentTestState.ctx = ctx
        }
        if (isQuarantined && !isAttemptToFix && !event.test.concurrent && !ctx.concurrentTestState) {
          if (this.#restoreSnapshotState) {
            ctx.unmatchedSnapshots = 0
          } else if (!this.hasConcurrentTests) {
            ctx.unmatchedSnapshotsBeforeTest = this.getSnapshotState()?.unmatched
          }
        }
        testContexts.set(event.test, ctx)

        if (isAttemptToFix) {
          logAttemptToFixTestExecution(this.testSuite, testName, loggedAttemptToFixTests)
        }

        const wrapTestAndHooks = () => {
          let p = event.test.parent
          const hooks = []
          while (p != null) {
            hooks.push(...p.hooks)
            p = p.parent
          }
          for (const hook of hooks) {
            let hookFn = hook.fn
            if (originalHookFns.has(hook)) {
              hookFn = originalHookFns.get(hook)
            } else {
              originalHookFns.set(hook, hookFn)
            }
            const newHookFn = shimmer.wrapFunction(hookFn, hookFn => function (...args) {
              return testFnCh.runStores(ctx, () => hookFn.apply(this, args))
            })
            hook.fn = newHookFn
          }

          const originalFn = event.test.fn
          originalTestFns.set(event.test, originalFn)

          const newFn = shimmer.wrapFunction(event.test.fn, testFn => function (...args) {
            return testFnCh.runStores(ctx, () => testFn.apply(this, args))
          })

          event.test.fn = newFn
        }

        const isConcurrentTest = event.test.concurrent || ctx.concurrentTestState
        if (isConcurrentTest) {
          if (!ctx.currentStore && event.test.errors?.length) {
            testStartCh.runStores(ctx, () => {})
          }
        } else if (ctx.currentStore) {
          wrapTestAndHooks()
        } else {
          testStartCh.runStores(ctx, wrapTestAndHooks)
        }
      }

      if (event.name === 'hook_start' && (event.hook.type === 'beforeEach' || event.hook.type === 'afterEach')) {
        const ctx = testContexts.get(event.test) || this.concurrentTestStates.get(event.test?.fn)?.ctx
        if (ctx?.concurrentTestState && (!ctx.isDisabled || ctx.isAttemptToFix)) {
          let hookFn = event.hook.fn
          if (originalHookFns.has(event.hook)) {
            hookFn = originalHookFns.get(event.hook)
          } else {
            originalHookFns.set(event.hook, hookFn)
          }
          let hookContexts = concurrentHookContextQueues.get(event.hook)
          if (!hookContexts) {
            hookContexts = []
            concurrentHookContextQueues.set(event.hook, hookContexts)
          }
          hookContexts.push(ctx)
          if (!ctx.currentStore) {
            testStartCh.runStores(ctx, () => {})
          }
          let concurrentHookFn = concurrentHookFns.get(event.hook)
          if (!concurrentHookFn) {
            concurrentHookFn = shimmer.wrapFunction(hookFn, hookFn => function (...args) {
              const hookContexts = concurrentHookContextQueues.get(event.hook)
              const [hookCtx] = hookContexts || []
              if (hookCtx) {
                hookContexts.shift()
                return testFnCh.runStores(hookCtx, () => hookFn.apply(this, args))
              }
              return hookFn.apply(this, args)
            })
            concurrentHookFns.set(event.hook, concurrentHookFn)
          }
          event.hook.fn = concurrentHookFn
        }
      }

      if (this.#isLineCoverageEnabled) {
        // A beforeAll hook is suite-scope setup, and its lines belong to every test of the block. The
        // block's own afterAll hooks, like its tests, are not part of it.
        if (event.name === 'hook_start' && event.hook.type === 'beforeAll') {
          suiteSetupStartCh.publish({ describeBlock: event.hook.parent })
        } else if (
          (event.name === 'hook_start' && event.hook.type === 'afterAll') ||
          ((event.name === 'hook_success' || event.name === 'hook_failure') && event.hook.type === 'beforeAll')
        ) {
          suiteSetupFinishCh.publish({})
        }
      }

      if (event.name === 'hook_start' && (event.hook.type === 'beforeAll' || event.hook.type === 'afterAll')) {
        const ctx = { testSuiteAbsolutePath: this.testSuiteAbsolutePath }
        let hookFn = event.hook.fn
        if (originalHookFns.has(event.hook)) {
          hookFn = originalHookFns.get(event.hook)
        } else {
          originalHookFns.set(event.hook, hookFn)
        }
        event.hook.fn = shimmer.wrapFunction(hookFn, hookFn => function (...args) {
          return testSuiteHookFnCh.runStores(ctx, () => hookFn.apply(this, args))
        })
      }

      if (event.name === 'test_done') {
        const retryCtx = testContexts.get(event.test)
        if (!hasConcurrentTestsStartEvent && retryCtx?.concurrentTestState) {
          this.completePre30ConcurrentTest(retryCtx.concurrentTestState)
        }
        if (retryCtx?.detachedEfdRetryPromise) {
          await retryCtx.detachedEfdRetryPromise
          if (retryCtx.detachedEfdRetryError !== undefined) {
            event.test.errors.push(retryCtx.detachedEfdRetryError)
          }
        }
        if (retryCtx?.isDiscardedEfdRetry) {
          this.#discardedEfdRetryTests ??= new Set()
          this.#discardedEfdRetryTests.add(event.test)
          return
        }

        const originalError = event.test?.errors?.[0]
        let status = 'pass'
        if (event.test.errors && event.test.errors.length) {
          status = 'fail'
        }
        // restore in case it is retried
        if (originalTestFns.has(event.test)) {
          event.test.fn = originalTestFns.get(event.test)
        }
        // If ATR retry is being suppressed for this test (due to EFD or Attempt to Fix taking precedence)
        // and the test has errors for this attempt, store the errors temporarily and clear them
        // so Jest won't treat this attempt as failed (the real status will be reported after retries).
        if (event.test?.[ATR_RETRY_SUPPRESSION_FLAG] && event.test.errors?.length) {
          atrSuppressedErrors.set(event.test, event.test.errors)
          event.test.errors = []
        }

        let attemptToFixPassed = false
        let attemptToFixFailed = false
        let failedAllTests = false
        let isAttemptToFix = false
        const testName = getJestTestName(event.test)
        if (this.isTestManagementTestsEnabled) {
          isAttemptToFix = retryCtx?.isAttemptToFix === true
          if (isAttemptToFix) {
            if (attemptToFixRetriedTestsStatuses.has(testName)) {
              attemptToFixRetriedTestsStatuses.get(testName).push(status)
            } else {
              attemptToFixRetriedTestsStatuses.set(testName, [status])
            }
            const testStatuses = attemptToFixRetriedTestsStatuses.get(testName)
            // Check if this is the last attempt to fix.
            // If it is, we'll set the failedAllTests flag to true if all the tests failed
            // If all tests passed, we'll set the attemptToFixPassed flag to true
            if (testStatuses.length === testManagementAttemptToFixRetries + 1) {
              if (testStatuses.includes('fail')) {
                attemptToFixFailed = true
              }
              if (testStatuses.every(status => status === 'fail')) {
                failedAllTests = true
              } else if (testStatuses.every(status => status === 'pass')) {
                attemptToFixPassed = true
              }
            }
          }
        }

        // The first execution selects how many pre-registered EFD retries remain runnable.
        if (
          !retryCtx?.noAutoRetry &&
          this.isEarlyFlakeDetectionEnabled &&
          efdCandidates.has(testName) &&
          event.test.invocations === 1 &&
          !efdDeterminedRetries.has(testName)
        ) {
          this.determineEfdRetries(testName, event.test.duration ?? 0)
          if (!this.#efdRetryGatesByName?.has(testName)) {
            this.discardEfdRetries(testName, event.test, efdDeterminedRetries.get(testName))
          }
        }

        const isEfdRetry = retryCtx?.isEfdRetry === true
        if (!retryCtx?.noAutoRetry && efdCandidates.has(testName)) {
          let testStatuses = efdTestStatuses.get(testName)
          if (testStatuses) {
            testStatuses.push(status)
          } else {
            testStatuses = [status]
            efdTestStatuses.set(testName, testStatuses)
          }
          const efdRetryCount = efdDeterminedRetries.get(testName) ?? 0
          if (efdRetryCount > 0 && testStatuses.length === efdExpectedExecutions.get(testName) &&
            testStatuses.every(status => status === 'fail')) {
            failedAllTests = true
          }
        }

        // ATR: set failedAllTests when all auto test retries were exhausted and every attempt failed
        if (this.isFlakyTestRetriesEnabled && !retryCtx?.noAutoRetry && !isAttemptToFix && !isEfdRetry) {
          // Dynamic ATR: after the first attempt, compute the duration-based retry budget.
          if (
            this.isDynamicAtrEnabled &&
            event.test?.invocations === 1 &&
            !dynamicAtrRetryCountByTest.has(event.test)
          ) {
            const dynamicCount = getDynamicAtrRetryCount(
              event.test.duration ?? 0,
              this.#earlyFlakeDetectionRetryPolicy,
              this.dynamicAtrBuckets
            )
            // Jest captures this ceiling when it starts running the describe block.
            const nativeRetryCount = Math.max(0, Number.parseInt(this.global[RETRY_TIMES], 10) || 0)
            dynamicAtrRetryCountByTest.set(event.test, Math.min(dynamicCount, nativeRetryCount))
          }
          const maxRetries = this.isDynamicAtrEnabled && dynamicAtrRetryCountByTest.has(event.test)
            ? dynamicAtrRetryCountByTest.get(event.test)
            : (Number(this.global[RETRY_TIMES]) || 0)
          if (event.test?.invocations === maxRetries + 1 && status === 'fail') {
            failedAllTests = true
          }
        }

        const promises = {}
        const numRetries = this.global[RETRY_TIMES]
        const numTestExecutions = event.test?.invocations
        // Dynamic ATR: use the per-test duration-based count instead of the global flat limit.
        const suppressAutomaticRetries = retryCtx?.noAutoRetry && !this.hasExplicitRetries
        const dynamicAtrCount = suppressAutomaticRetries
          ? 0
          : this.isDynamicAtrEnabled && !retryCtx?.noAutoRetry && dynamicAtrRetryCountByTest.has(event.test)
            ? dynamicAtrRetryCountByTest.get(event.test)
            : undefined
        const effectiveMaxRetries = dynamicAtrCount === undefined ? numRetries : dynamicAtrCount
        const willBeRetriedByAutoTestRetry = effectiveMaxRetries > 0 && numTestExecutions - 1 < effectiveMaxRetries
        const isFailedTestReplayAllowed = !this.hasConcurrentTests
        const willBeRetriedByFailedTestReplay = isFailedTestReplayAllowed && willBeRetriedByAutoTestRetry
        const mightHitBreakpoint = !retryCtx?.noAutoRetry && this.isDiEnabled &&
          isFailedTestReplayAllowed && numTestExecutions >= 2

        // For quarantined tests, track failures so the session can be marked as passing later,
        // and suppress errors so Jest does not mark the test suite as failing.
        // The actual status ('fail') is already captured above for dd-trace reporting.
        // Only suppress on the final execution — not when ATR/EFD/ATF will retry the test.
        if (!event.test?.[ATR_RETRY_SUPPRESSION_FLAG] && !willBeRetriedByAutoTestRetry) {
          const quarantineCtx = testContexts.get(event.test)
          if (quarantineCtx?.isQuarantined && !quarantineCtx.isAttemptToFix && event.test.errors?.length) {
            quarantinedFailingTests.add(`${quarantineCtx.suite} › ${quarantineCtx.name}`)
            event.test.errors = []
          }
        }
        this.ignoreQuarantinedSnapshotResults(event.test)

        // Quarantine must consume terminal failures before we save errors for Jest's final result.
        const isTerminalFailure = (dynamicAtrCount !== undefined && failedAllTests) || suppressAutomaticRetries
        if (isTerminalFailure && event.test.errors?.length) {
          terminalRetryErrorsByTest.set(event.test, event.test.errors)
        }

        const ctx = testContexts.get(event.test)
        if (!ctx) {
          log.warn('"ci:jest:test_done": no context found for test "%s"', testName)
          return
        }
        if (!isJestWorker) {
          recordTestManagementExecution({
            testSuite: ctx.suite,
            testName: ctx.name,
            status,
            isAttemptToFix: ctx.isAttemptToFix,
            isDisabled: ctx.isDisabled,
            isQuarantined: ctx.isQuarantined,
          })
        }
        if (ctx.concurrentTestState && !ctx.currentStore && !ctx.isDisabled) {
          testStartCh.runStores(ctx, () => {})
        }

        const finalStatus = this.getFinalStatus(testName,
          status,
          !!ctx.isNew,
          !!ctx.isModified,
          isEfdRetry,
          isAttemptToFix,
          numTestExecutions,
          dynamicAtrCount,
          ctx)

        if (status === 'fail') {
          const shouldSetProbe = this.isDiEnabled && willBeRetriedByFailedTestReplay && numTestExecutions === 1
          testErrCh.publish({
            ...ctx.currentStore,
            error: formatJestError(originalError),
            shouldSetProbe,
            shouldWaitForHitProbe: mightHitBreakpoint,
            promises,
          })
        }

        if (promises.hitBreakpointPromise) {
          await promises.hitBreakpointPromise
        }

        let isAtrRetry = false
        let hasAutomaticRetries = this.hasAutomaticRetries || dynamicAtrRetryCountByTest.has(event.test)
        // Describe retries suppress per-test retries throughout the block, including nested describes.
        for (let block = event.test.parent; block; block = block.parent) {
          if (state.describeRetryOptions?.has(block)) {
            hasAutomaticRetries = false
            break
          }
        }
        if (this.isFlakyTestRetriesEnabled && !ctx.noAutoRetry && hasAutomaticRetries &&
          event.test?.invocations > 1 && !isAttemptToFix && !isEfdRetry) {
          isAtrRetry = true
        }

        /** @type {{ finish?: (finalStatus?: string) => void }|undefined} */
        const deferredFinish = ctx.noAutoRetry &&
          ctx.hasDescribeRetriesRemaining && !finalStatus
          ? {}
          : undefined
        testFinishCh.publish({
          ...ctx.currentStore,
          status,
          deferredFinish,
          testStartLine: getTestLineStart(event.test.asyncError, this.testSuite),
          attemptToFixPassed,
          failedAllTests,
          attemptToFixFailed,
          isAtrRetry,
          finalStatus,
          earlyFlakeAbortReason: efdSlowAbortedTests.has(testName) ? 'slow' : undefined,
          promises,
        })
        if (deferredFinish?.finish) {
          this.#pendingDescribeRetryFinishes ??= new Map()
          this.#pendingDescribeRetryFinishes.set(event.test, {
            finish: deferredFinish.finish,
            finalStatus: ctx.isQuarantined ? 'skip' : status,
          })
        }

        if (promises.hitBreakpointPromise) {
          await promises.hitBreakpointPromise
        }
        if (promises.isProbeReady) {
          await promises.isProbeReady
        }
        if (ctx.concurrentTestState) {
          ctx.currentStore = undefined
        }
      } else if (event.name === 'run_finish') {
        this.#finishPendingDescribeRetries()
        this.#restoreSnapshotState?.()
        this.#restoreSnapshotState = undefined
        this.removeDiscardedEfdRetries()
        // Mirror Circus result ordering, including skipped tests and generated retry entries.
        const entries = [state.rootDescribeBlock]
        this.testResultAnnotations = []
        const appendAnnotations = test => {
          const { mustFail, noAutoRetry } = getTestAnnotations(test.fn)
          this.testResultAnnotations.push({ mustFail, noAutoRetry })
        }
        while (entries.length) {
          const entry = entries.pop()
          if (hasTestsInChildren && entry.type === 'test') {
            appendAnnotations(entry)
          } else {
            // Jest 24/25 report a describe block's own tests before its nested blocks.
            if (!hasTestsInChildren) {
              for (const test of entry.tests) appendAnnotations(test)
            }
            for (let index = entry.children.length - 1; index >= 0; index--) entries.push(entry.children[index])
          }
        }
        for (const [test, errors] of atrSuppressedErrors) {
          // Do not restore errors for non-ATF quarantined tests — they should stay suppressed
          // so Jest doesn't see the failure (prevents --bail from stopping the run).
          const ctx = testContexts.get(test)
          if (ctx?.isQuarantined && !ctx.isAttemptToFix) {
            const testName = getJestTestName(test)
            quarantinedFailingTests.add(`${ctx.suite} › ${testName}`)
          } else {
            test.errors = errors
          }
        }
        atrSuppressedErrors.clear()

        // In parallel mode, send suppressed quarantine info to the main process
        // so it can include them in the session summary.
        // In runInBand mode, keep the set — it will be consumed by the session-level code directly.
        if (quarantinedFailingTests.size > 0 && sendQuarantineInfoToMainProcess([...quarantinedFailingTests])) {
          quarantinedFailingTests.clear()
        }

        efdDeterminedRetries.clear()
        efdExpectedExecutions.clear()
        efdSlowAbortedTests.clear()
        dynamicAtrRetryCountByTest.clear()
        efdCandidates.clear()
        newTests.clear()
        retriedTestsToNumAttempts.clear()
        attemptToFixRetriedTestsStatuses.clear()
        testsToBeRetried.clear()
        this.#efdRetryGatesByName = undefined
        this.#detachedEfdRetryQueue = undefined
        testSuiteDatadogEnvironments.delete(this.testSuiteAbsolutePath)
      } else if (event.name === 'test_skip' || event.name === 'test_todo') {
        const testName = getJestTestName(event.test)
        const retryGates = this.#efdRetryGatesByName?.get(testName)
        if (retryGates) {
          if (efdRetryMetadataByTest.has(event.test)) {
            this.#discardedEfdRetryTests ??= new Set()
            this.#discardedEfdRetryTests.add(event.test)
            return
          }
          for (const gate of retryGates) {
            gate.resolve(false)
          }
        } else {
          this.discardEfdRetries(testName, event.test)
        }
        const policy = this.getTestPolicy(testName, event.test.fn)
        testSkippedCh.publish({
          test: {
            ...policy,
            name: testName,
            suite: this.testSuite,
            testSourceFile: this.testSourceFile,
            displayName: this.displayName,
            frameworkVersion: jestVersion,
            testStartLine: getTestLineStart(event.test.asyncError, this.testSuite),
          },
          isDisabled: policy.isDisabled,
        })
      }
    }

    getEfdResult ({ testName, isNewTest, isModifiedTest }) {
      const isEfdEnabled = this.isEarlyFlakeDetectionEnabled
      const isEfdActive = isEfdEnabled &&
        hasEfdRetries(this.#earlyFlakeDetectionRetryPolicy) &&
        (isNewTest || isModifiedTest)
      const testStatuses = efdTestStatuses.get(testName)
      const isFinalEfdTestExecution = isEfdActive &&
        (efdSlowAbortedTests.has(testName) || testStatuses?.length === (efdExpectedExecutions.get(testName) ?? 0))

      let finalStatus
      if (isEfdActive && isFinalEfdTestExecution) {
        // For EFD: The framework reports 'pass' if ANY attempt passed (flaky but not failing)
        finalStatus = testStatuses && testStatuses.includes('pass') ? 'pass' : 'fail'
      }

      return { isEfdEnabled, isEfdActive, isFinalEfdTestExecution, finalStatus }
    }

    getAtrResult ({ status, isEfdRetry, isAttemptToFix, numberOfTestInvocations, dynamicAtrRetryCount }) {
      const maxRetries = dynamicAtrRetryCount ?? Number(this.global[RETRY_TIMES])
      const isAtrEnabled =
        this.isFlakyTestRetriesEnabled &&
        !isEfdRetry &&
        !isAttemptToFix &&
        Number.isFinite(maxRetries)
      const isLastAtrRetry =
        status === 'pass' || numberOfTestInvocations >= (maxRetries + 1)
      const isFinalAtrTestExecution = isAtrEnabled && isLastAtrRetry

      // For ATR: The last execution's status is what the framework reports
      return { isAtrEnabled, isFinalAtrTestExecution, finalStatus: status }
    }

    getAttemptToFixResult ({ testName, isAttemptToFix, numberOfExecutedRetries }) {
      const isAttemptToFixEnabled =
        this.isTestManagementTestsEnabled &&
        isAttemptToFix &&
        Number.isFinite(testManagementAttemptToFixRetries)
      const isFinalAttemptToFixExecution = isAttemptToFixEnabled &&
        numberOfExecutedRetries >= (testManagementAttemptToFixRetries + 1)

      let finalStatus
      if (isAttemptToFixEnabled && isFinalAttemptToFixExecution) {
        // For Attempt to Fix: 'pass' only if ALL attempts passed, 'fail' if ANY failed
        const testStatuses = attemptToFixRetriedTestsStatuses.get(testName)
        finalStatus = testStatuses && testStatuses.every(status => status === 'pass') ? 'pass' : 'fail'
      }

      return { isAttemptToFixEnabled, isFinalAttemptToFixExecution, finalStatus }
    }

    getFinalStatus (
      testName,
      status,
      isNewTest,
      isModifiedTest,
      isEfdRetry,
      isAttemptToFix,
      numberOfTestInvocations,
      dynamicAtrRetryCount,
      ctx
    ) {
      if (ctx.noAutoRetry) {
        // A sibling failure can replay every test, including passing and quarantined callbacks.
        if (ctx.hasDescribeRetriesRemaining) return
        const retryCount = this.hasExplicitRetries ? Number(this.global[RETRY_TIMES]) : 0
        const hasPendingTestRetry = !ctx.hasDescribeRetryPolicy &&
          !ctx.hadErrorsBeforeExecution && numberOfTestInvocations <= retryCount
        if (status === 'fail' && hasPendingTestRetry) return
        return ctx.isQuarantined ? 'skip' : status
      }
      const numberOfExecutedRetries = retriedTestsToNumAttempts.get(testName) ?? 0

      const efdResult = this.getEfdResult({
        testName,
        isNewTest,
        isModifiedTest,
      })
      const atrResult = this.getAtrResult({
        status,
        isEfdRetry,
        isAttemptToFix,
        numberOfTestInvocations,
        dynamicAtrRetryCount,
      })
      const attemptToFixResult = this.getAttemptToFixResult({
        testName,
        isAttemptToFix,
        numberOfExecutedRetries,
      })

      // When no retry features are active, every test execution is final
      const noRetryFeaturesActive =
        !efdResult.isEfdActive &&
        !atrResult.isAtrEnabled &&
        !attemptToFixResult.isAttemptToFixEnabled
      const isFinalTestExecution = noRetryFeaturesActive ||
        efdResult.isFinalEfdTestExecution ||
        atrResult.isFinalAtrTestExecution ||
        attemptToFixResult.isFinalAttemptToFixExecution

      if (!isFinalTestExecution) {
        return
      }

      // If the test is quarantined, regardless of its actual execution result,
      // the final status of its last execution should be reported as 'skip'.
      if (!attemptToFixResult.isAttemptToFixEnabled &&
        ctx.isQuarantined) {
        return 'skip'
      }

      return efdResult.finalStatus || attemptToFixResult.finalStatus || atrResult.finalStatus
    }

    #finishPendingDescribeRetries () {
      const pendingFinishes = this.#pendingDescribeRetryFinishes
      if (!pendingFinishes) return
      this.#pendingDescribeRetryFinishes = undefined
      for (const { finish, finalStatus } of pendingFinishes.values()) finish(finalStatus)
    }

    teardown () {
      this.#finishPendingDescribeRetries()
      this.#restoreSnapshotState?.()
      this.#restoreSnapshotState = undefined
      if (this._globalProxy?.propertyToValue) {
        for (const [key] of this._globalProxy.propertyToValue) {
          if (typeof key === 'string' && key.startsWith('_dd')) {
            this._globalProxy.propertyToValue.delete(key)
          }
        }
      }
      return super.teardown()
    }
  }
}

function getTestEnvironment (pkg, jestVersion) {
  if (pkg.default) {
    const wrappedTestEnvironment = getWrappedEnvironment(pkg.default, jestVersion)
    return new Proxy(pkg, {
      get (target, prop) {
        if (prop === 'default' || prop === 'TestEnvironment') {
          return wrappedTestEnvironment
        }
        return target[prop]
      },
    })
  }
  return getWrappedEnvironment(pkg, jestVersion)
}

function getRepositoryRootFromConfig (config, fallbackRootDir) {
  return config?.testEnvironmentOptions?._ddRepositoryRoot || repositoryRoot || fallbackRootDir || process.cwd()
}

function getRepositoryRootFromContexts (contexts, fallbackRootDir) {
  const [firstContext] = contexts || []
  return getRepositoryRootFromConfig(firstContext?.config, fallbackRootDir)
}

function getRepositoryRootFromTest (test, fallbackRootDir) {
  return getRepositoryRootFromConfig(test?.context?.config, fallbackRootDir)
}

function shouldCollectJestCoverageForTia () {
  return shouldReportJestSuiteCoverageForTia() ||
    (isJestCoverageBackfillSupported && isItrEnabled && isCoverageReportUploadEnabled)
}

function shouldReportJestSuiteCoverageForTia () {
  return isItrEnabled && isCodeCoverageEnabled && !isLineCoverageRequested
}

// Requested per-test line coverage takes the place of the per-suite coverage Test Impact Analysis
// collects, and runs when that would.
function shouldCollectLineCoverage () {
  return isLineCoverageRequested && isItrEnabled && isCodeCoverageEnabled
}

function hasJestCoverageMap () {
  return isUserCodeCoverageEnabled || shouldCollectJestCoverageForTia()
}

// TIA coverage backfill is part of Datadog Code Coverage, not the per-suite TIA coverage upload.
function isTiaCoverageBackfillEnabled () {
  return isJestCoverageBackfillSupported && isItrEnabled && isCoverageReportUploadEnabled && hasJestCoverageMap()
}

// Non-TIA Jest coverage keeps the legacy metric. TIA only reports it when Datadog Code Coverage is enabled and
// either the run is complete locally or the skipped suites can be backfilled.
function shouldReportCodeCoverageLinesPct () {
  if (!hasJestCoverageMap()) return false
  if (!isItrEnabled) return true
  if (!isCoverageReportUploadEnabled) return false

  // If no suites were actually skipped, the local Jest coverage map is complete and does not need backfill.
  return !isSuitesSkipped || isTiaCoverageBackfillEnabled()
}

function getHookRequire (hookMeta) {
  if (!hookMeta?.moduleBaseDir) return

  return createRequire(path.join(hookMeta.moduleBaseDir, 'package.json'))
}

function getCoverageBackfillRequire (CoverageReporter) {
  const hookedCoverageReporterRequire = CoverageReporter && coverageReporterRequires.get(CoverageReporter)
  if (hookedCoverageReporterRequire) return hookedCoverageReporterRequire
  if (coverageReporterRequire) return coverageReporterRequire

  const coverageReporterFilename = CoverageReporter?.filename || coverageReporterClass?.filename
  if (coverageReporterFilename) {
    return createRequire(`${path.join(path.dirname(coverageReporterFilename), 'CoverageWorker')}.js`)
  }

  return require
}

function addDatadogBailReporter (globalConfig) {
  if (!globalConfig.bail) return globalConfig

  const reporters = globalConfig.reporters || [['default', {}]]
  for (const [reporter] of reporters) {
    if (reporter === JEST_BAIL_REPORTER_PATH) {
      return globalConfig
    }
  }

  return {
    ...globalConfig,
    reporters: [
      ...reporters,
      [JEST_BAIL_REPORTER_PATH, {}],
    ],
  }
}

function getTestContexts (tests) {
  if (!tests?.length) return

  const contexts = new Set()
  for (const test of tests) {
    if (test.context) {
      contexts.add(test.context)
    }
  }
  return contexts.size ? contexts : undefined
}

function getCoverageBackfillContexts (contexts) {
  return contexts?.size ? contexts : coverageBackfillContexts || contexts
}

function resetSuiteSkippingRunState () {
  isSuitesSkipped = false
  numSkippedSuites = 0
  hasUnskippableSuites = false
  hasForcedToRunSuites = false
  hasFilteredSkippableSuites = false
  skippedSuitesCoverage = {}
  lastCoverageMap = undefined
  lastCoverageMapRootDir = undefined
  coverageBackfillContexts = undefined
  coverageBackfillFiles = undefined
}

function resetLibraryConfiguration () {
  knownTests = {}
  isCodeCoverageEnabled = false
  isCoverageReportUploadEnabled = false
  isItrEnabled = false
  isSuitesSkippingEnabled = false
  isEarlyFlakeDetectionEnabled = false
  earlyFlakeDetectionFaultyThreshold = 30
  isEarlyFlakeDetectionFaulty = false
  isKnownTestsEnabled = false
  isTestManagementTestsEnabled = false
  testManagementTests = {}
  testManagementAttemptToFixRetries = 0
  isImpactedTestsEnabled = false
  modifiedFiles = undefined
  repositoryRoot = undefined
}

function applySuiteSkipping (originalTests, rootDir, frameworkVersion) {
  if (!isItrEnabled || !isSuitesSkippingEnabled) return originalTests

  const repositoryRoot = getRepositoryRootFromTest(originalTests[0], rootDir)
  const jestSuitesToRun = getJestSuitesToRun(skippableSuites, originalTests, repositoryRoot, rootDir)
  hasFilteredSkippableSuites = true
  log.debug(
    'Jest discovered %d suites; skipped %d using %d skippable candidates; %d suites will run.',
    originalTests.length,
    jestSuitesToRun.skippedSuites.length,
    skippableSuites.length,
    jestSuitesToRun.suitesToRun.length
  )
  hasUnskippableSuites = jestSuitesToRun.hasUnskippableSuites
  hasForcedToRunSuites = jestSuitesToRun.hasForcedToRunSuites

  isSuitesSkipped ||= jestSuitesToRun.suitesToRun.length !== originalTests.length
  numSkippedSuites += jestSuitesToRun.skippedSuites.length
  const hasSkippableSuitesCoverage = skippableSuitesCoverage !== undefined
  skippedSuitesCoverage = isSuitesSkipped && isTiaCoverageBackfillEnabled() && hasSkippableSuitesCoverage
    ? skippableSuitesCoverage
    : {}
  coverageBackfillContexts = isSuitesSkipped && isTiaCoverageBackfillEnabled()
    ? getTestContexts(originalTests)
    : undefined
  coverageBackfillFiles = isSuitesSkipped && isTiaCoverageBackfillEnabled() && hasSkippableSuitesCoverage
    ? getCoverageBackfillFiles(skippableSuitesCoverage, repositoryRoot, getTestSuitePath)
    : undefined

  itrSkippedSuitesCh.publish({ skippedSuites: jestSuitesToRun.skippedSuites, frameworkVersion })

  return jestSuitesToRun.suitesToRun
}

function applySkippedCoverageToJestCoverageMap (coverageMap, rootDir) {
  if (!coverageMap || !isSuitesSkipped || !isTiaCoverageBackfillEnabled()) return
  applySkippedCoverageToCoverage(
    coverageMap,
    skippedSuitesCoverage,
    rootDir || process.cwd()
  )
}

function getTestSessionCoveragePayload (results, fallbackRootDir) {
  const payload = {}
  if (!shouldReportCodeCoverageLinesPct()) return payload

  try {
    const coverageMap = results?.coverageMap || lastCoverageMap
    const coverageRootDir = lastCoverageMapRootDir ||
      repositoryRoot ||
      fallbackRootDir ||
      process.cwd()
    if (isSuitesSkipped) {
      applySkippedCoverageToJestCoverageMap(coverageMap, coverageRootDir)
    }
    const coverageLinesData = getTestCoverageLinesData(
      coverageMap,
      undefined,
      coverageRootDir,
      isTiaCoverageBackfillEnabled()
    )
    payload.testCodeCoverageLinesTotal = coverageLinesData.percentage
    if (coverageLinesData.executableFiles) {
      payload.testSessionCoverageFiles = coverageLinesData.executableFiles
    }
  } catch {
    // ignore errors
  }

  return payload
}

function getNumBailFailures (results) {
  const numFailedTests = results?.numFailedTests || 0
  const numFailedSuites = results?.numRuntimeErrorTestSuites === undefined
    ? (numFailedTests === 0 ? results?.numFailedTestSuites || 0 : 0)
    : results.numRuntimeErrorTestSuites

  return numFailedTests + numFailedSuites
}

function shouldFinishBailTestSession (globalConfig, results) {
  return !!globalConfig?.bail && getNumBailFailures(results) >= globalConfig.bail
}

/**
 * @param {Record<string, unknown> & { onDone?: () => void }} payload
 */
async function waitForTestSessionFinish (payload) {
  if (!testSessionFinishCh.hasSubscribers || hasFinishedTestSession) return

  hasFinishedTestSession = true

  let timeoutId

  let onDone
  const flushPromise = new Promise((resolve) => {
    onDone = () => {
      clearTimeout(timeoutId)
      resolve()
    }
  })

  const timeoutPromise = new Promise((resolve) => {
    timeoutId = realSetTimeout(() => {
      resolve('timeout')
    }, FLUSH_TIMEOUT)
    timeoutId.unref?.()
  })

  publishWithCompletion(testSessionFinishCh, payload, onDone)

  const waitingResult = await Promise.race([
    Promise.all([flushPromise, getChannelPromise(logSubmissionFlushCh)]),
    timeoutPromise,
  ])

  if (waitingResult === 'timeout') {
    log.error('Timeout waiting for the tracer to flush')
  }
}

function getTestSessionFinishPayload (status, error, extra = {}) {
  return {
    status,
    isSuitesSkipped,
    isSuitesSkippingEnabled,
    isCodeCoverageEnabled,
    isCoverageReportUploadEnabled,
    numSkippedSuites,
    hasUnskippableSuites,
    hasForcedToRunSuites,
    error,
    isEarlyFlakeDetectionEnabled,
    isEarlyFlakeDetectionFaulty,
    isTestManagementTestsEnabled,
    ...extra,
  }
}

async function finishBailTestSession (results, fallbackRootDir) {
  await waitForTestSessionFinish(getTestSessionFinishPayload(
    'fail',
    getSessionError(results),
    getTestSessionCoveragePayload(results, fallbackRootDir)
  ))
}

jestSessionState.finishBailTestSession = finishBailTestSession

function reporterDispatcherWrapper (reporterDispatcherPackage) {
  const ReporterDispatcher = reporterDispatcherPackage.default ?? reporterDispatcherPackage
  if (ReporterDispatcher?.prototype?.onRunComplete) {
    shimmer.wrap(ReporterDispatcher.prototype, 'onRunComplete', onRunComplete => function (contexts, results) {
      if (isSuitesSkipped && isTiaCoverageBackfillEnabled()) {
        applySkippedCoverageToJestCoverageMap(results?.coverageMap, getRepositoryRootFromContexts(contexts))
      }
      return onRunComplete.apply(this, arguments)
    })
  }

  return reporterDispatcherPackage
}

function wrapCoverageReporter (CoverageReporter, hookMeta) {
  if (!CoverageReporter?.prototype?.onRunComplete || wrappedCoverageReporters.has(CoverageReporter)) {
    return
  }

  coverageReporterRequire = getHookRequire(hookMeta) || coverageReporterRequire
  if (coverageReporterRequire) {
    coverageReporterRequires.set(CoverageReporter, coverageReporterRequire)
  }
  coverageReporterClass = CoverageReporter
  wrappedCoverageReporters.add(CoverageReporter)
  if (CoverageReporter.prototype._addUntestedFiles) {
    shimmer.wrap(CoverageReporter.prototype, '_addUntestedFiles', addUntestedFiles => function (...args) {
      const rootDir = repositoryRoot || this._globalConfig?.rootDir || process.cwd()
      args[0] = getCoverageBackfillContexts(args[0])
      const result = addUntestedFiles.apply(this, args)
      if (!isSuitesSkipped || !isTiaCoverageBackfillEnabled()) return result

      const addBackfillAndApplyCoverage = () => {
        return addCoverageBackfillUntestedFiles({
          coverageMap: this._coverageMap,
          testContexts: args[0],
          rootDir,
          CoverageReporter,
          coverageBackfillFiles,
          getCoverageBackfillRequire,
        }).then(() => {
          applySkippedCoverageToJestCoverageMap(this._coverageMap, rootDir)
        })
      }

      return Promise.resolve(result).then(value => {
        return addBackfillAndApplyCoverage().then(() => value)
      })
    })
  }

  shimmer.wrap(CoverageReporter.prototype, 'onRunComplete', onRunComplete => async function (contexts, results) {
    const coverageContexts = getCoverageBackfillContexts(contexts)
    const rootDir = getRepositoryRootFromContexts(coverageContexts, this._globalConfig?.rootDir)
    const coverageMap = results?.coverageMap || this._coverageMap
    if (isSuitesSkipped && isTiaCoverageBackfillEnabled()) {
      await addCoverageBackfillUntestedFiles({
        coverageMap,
        testContexts: coverageContexts,
        rootDir,
        CoverageReporter,
        coverageBackfillFiles,
        getCoverageBackfillRequire,
      })
      applySkippedCoverageToJestCoverageMap(coverageMap, rootDir)
    }
    lastCoverageMap = coverageMap
    lastCoverageMapRootDir = rootDir
    const result = await onRunComplete.call(this, coverageContexts, results)
    if (shouldFinishBailTestSession(this._globalConfig, results)) {
      await finishBailTestSession(results, rootDir)
    }
    return result
  })
}

function reportersWrapper (reportersPackage, _version, _isIitm, hookMeta) {
  wrapCoverageReporter(reportersPackage.CoverageReporter, hookMeta)
  return reportersPackage
}

function coverageReporterWrapper (coverageReporterPackage, _version, _isIitm, hookMeta) {
  wrapCoverageReporter(coverageReporterPackage.default ?? coverageReporterPackage, hookMeta)
  return coverageReporterPackage
}

addHook({
  name: 'jest-environment-node',
  versions: [MINIMUM_JEST_VERSION],
}, getTestEnvironment)

addHook({
  name: 'jest-environment-node',
  file: 'build/index.js',
  versions: [MINIMUM_JEST_VERSION],
}, getTestEnvironment)

addHook({
  name: 'jest-environment-jsdom',
  versions: [MINIMUM_JEST_VERSION],
}, getTestEnvironment)

addHook({
  name: 'jest-environment-jsdom',
  file: 'build/index.js',
  versions: [MINIMUM_JEST_VERSION],
}, getTestEnvironment)

addHook({
  name: '@happy-dom/jest-environment',
  versions: ['>=10.0.0'],
}, getTestEnvironment)

function getWrappedScheduleTests (scheduleTests, frameworkVersion) {
  // `scheduleTests` is an async function
  return function (tests) {
    if (!isSuitesSkippingEnabled || hasFilteredSkippableSuites) {
      return scheduleTests.apply(this, arguments)
    }
    const [test] = tests
    const rootDir = test?.context?.config?.rootDir

    arguments[0] = applySuiteSkipping(tests, rootDir, frameworkVersion)

    return scheduleTests.apply(this, arguments)
  }
}

function searchSourceWrapper (searchSourcePackage, frameworkVersion) {
  const SearchSource = searchSourcePackage.default ?? searchSourcePackage

  shimmer.wrap(SearchSource.prototype, 'getTestPaths', getTestPaths => async function () {
    const testPaths = await getTestPaths.apply(this, arguments)
    const [{ rootDir, shard }] = arguments

    if (isKnownTestsEnabled) {
      const projectSuites = testPaths.tests.map(test => {
        return getTestSuitePath(test.path, getRepositoryRootFromTest(test, test.context.config.rootDir))
      })

      // If the `jest` key does not exist in the known tests response, we consider the Early Flake detection faulty.
      const isFaulty = !knownTests?.jest ||
        getIsFaultyEarlyFlakeDetection(projectSuites, knownTests.jest, earlyFlakeDetectionFaultyThreshold)

      if (isFaulty) {
        log.warn(knownTests?.jest
          ? 'Early flake detection is disabled because the number of new suites is too high.'
          : 'Early flake detection is disabled because the known tests response does not contain Jest tests.')
        isEarlyFlakeDetectionEnabled = false
        isKnownTestsEnabled = false
        const testEnvironmentOptions = testPaths.tests[0]?.context?.config?.testEnvironmentOptions
        // Project config is shared among all tests, so we can modify it here
        if (testEnvironmentOptions) {
          testEnvironmentOptions._ddIsEarlyFlakeDetectionEnabled = false
          testEnvironmentOptions._ddIsKnownTestsEnabled = false
        }
        isEarlyFlakeDetectionFaulty = true
      }
    }

    // When Jest sharding is enabled, filter after Jest picks this process's shard. Different shards usually run in
    // different CI jobs, so their skippable requests can happen at different times and receive different responses.
    // Filtering before Jest shards would make each job shard a different base test list, which can cause duplicate
    // suite execution across shards.
    if (shard?.shardCount > 1 || !isSuitesSkippingEnabled || !skippableSuites.length) {
      return testPaths
    }
    const { tests } = testPaths

    const suitesToRun = applySuiteSkipping(tests, rootDir, frameworkVersion)
    return { ...testPaths, tests: suitesToRun }
  })

  return searchSourcePackage
}

function getCliWrapper (isNewJestVersion) {
  return function cliWrapper (cli, jestVersion) {
    warnDeprecatedJestVersion(jestVersion)
    isJestCoverageBackfillSupported = !!jestVersion &&
      satisfies(jestVersion, MINIMUM_JEST_COVERAGE_BACKFILL_VERSION)

    if (isNewJestVersion) {
      cli = shimmer.wrap(
        cli,
        'SearchSource',
        searchSource => searchSourceWrapper(searchSource, jestVersion),
        { replaceGetter: true }
      )
    }
    return shimmer.wrap(cli, 'runCLI', runCLI => async function () {
      if (!libraryConfigurationCh.hasSubscribers) {
        return runCLI.apply(this, arguments)
      }

      resetSuiteSkippingRunState()
      hasFinishedTestSession = false

      let shouldResetLibraryConfiguration = true
      try {
        const { err, libraryConfig } = await getChannelPromise(libraryConfigurationCh, {
          frameworkVersion: jestVersion,
        })
        if (!err) {
          shouldResetLibraryConfiguration = false
          isCodeCoverageEnabled = libraryConfig.isCodeCoverageEnabled
          isCoverageReportUploadEnabled = libraryConfig.isCoverageReportUploadEnabled
          isItrEnabled = libraryConfig.isItrEnabled
          isSuitesSkippingEnabled = isItrEnabled && libraryConfig.isSuitesSkippingEnabled
          isEarlyFlakeDetectionEnabled = libraryConfig.isEarlyFlakeDetectionEnabled
          earlyFlakeDetectionFaultyThreshold = libraryConfig.earlyFlakeDetectionFaultyThreshold
          isKnownTestsEnabled = libraryConfig.isKnownTestsEnabled
          isTestManagementTestsEnabled = libraryConfig.isTestManagementEnabled
          testManagementAttemptToFixRetries = libraryConfig.testManagementAttemptToFixRetries
          isImpactedTestsEnabled = libraryConfig.isImpactedTestsEnabled
        }
      } catch (err) {
        log.error('Jest library configuration error', err)
      } finally {
        if (shouldResetLibraryConfiguration) {
          resetLibraryConfiguration()
        }
      }

      const {
        knownTestsResponse,
        testManagementTestsResponse,
        skippableSuitesResponse,
      } = await getTestOptimizationRequestResults({
        isKnownTestsEnabled,
        isTestManagementTestsEnabled,
        isSuitesSkippingEnabled,
        getKnownTests: () => getChannelPromise(knownTestsCh),
        getTestManagementTests: () => getChannelPromise(testManagementTestsCh),
        getSkippableSuites: () => getChannelPromise(skippableSuitesCh),
      })

      if (isKnownTestsEnabled) {
        try {
          const { err, knownTests: receivedKnownTests } = knownTestsResponse || await getChannelPromise(knownTestsCh)
          if (err) {
            // We disable EFD if there has been an error in the known tests request
            isEarlyFlakeDetectionEnabled = false
            isKnownTestsEnabled = false
          } else {
            knownTests = receivedKnownTests
          }
        } catch (err) {
          log.error('Jest known tests error', err)
        }
      }

      if (isSuitesSkippingEnabled) {
        try {
          const {
            err,
            skippableSuites: receivedSkippableSuites,
            skippableSuitesCoverage: receivedSkippableSuitesCoverage,
          } = skippableSuitesResponse || await getChannelPromise(skippableSuitesCh)
          if (err) {
            skippableSuitesCoverage = undefined
          } else {
            skippableSuites = receivedSkippableSuites
            skippableSuitesCoverage = receivedSkippableSuitesCoverage
          }
          skippedSuitesCoverage = {}
        } catch (err) {
          log.error('Jest test-suite skippable error', err)
        }
      }

      if (isTestManagementTestsEnabled) {
        try {
          const { err, testManagementTests: receivedTestManagementTests } =
            testManagementTestsResponse || await getChannelPromise(testManagementTestsCh)
          if (err) {
            isTestManagementTestsEnabled = false
            testManagementTests = {}
          } else {
            testManagementTests = receivedTestManagementTests || {}
          }
        } catch (err) {
          log.error('Jest test management tests error', err)
          isTestManagementTestsEnabled = false
        }
      }

      if (isImpactedTestsEnabled) {
        try {
          const { err, modifiedFiles: receivedModifiedFiles } = await getChannelPromise(modifiedFilesCh)
          if (!err) {
            modifiedFiles = receivedModifiedFiles
          }
        } catch (err) {
          log.error('Jest impacted tests error', err)
        }
      }

      const processArgv = process.argv.slice(2).join(' ')
      testSessionStartCh.publish({
        command: `jest ${processArgv}`,
        frameworkVersion: jestVersion,
      })

      let result
      try {
        result = await runCLI.apply(this, arguments)
      } catch (error) {
        try {
          await waitForTestSessionFinish(getTestSessionFinishPayload('fail', error))
        } catch (finalizationError) {
          log.error('Jest test session finalization error: %s', finalizationError)
        }
        throw error
      }

      const {
        results: {
          numFailedTests,
          numPassedTests,
          numRuntimeErrorTestSuites = 0,
          numTotalTests,
          numTotalTestSuites,
          runExecError,
          wasInterrupted,
        },
      } = result

      const hasSuiteLevelFailures = numRuntimeErrorTestSuites > 0
      const hasRunLevelFailure = runExecError != null || wasInterrupted === true
      const mustNotFlipSuccess = hasSuiteLevelFailures || hasRunLevelFailure

      /**
       * If Early Flake Detection (EFD) is enabled the logic is as follows:
       * - If all attempts for a test are failing, the test has failed and we will let the test process fail.
       * - If just a single attempt passes, we will prevent the test process from failing.
       * The rationale behind is the following: you may still be able to block your CI pipeline by gating
       * on flakiness (the test will be considered flaky), but you may choose to unblock the pipeline too.
       */
      let numEfdFailedTestsToIgnore = 0
      const efdIgnoredNames = []
      const quarantineIgnoredNames = []

      // Build fullName -> suite map from results (for EFD display)
      const fullNameToSuite = new Map()
      for (const { testResults, testFilePath } of result.results.testResults) {
        const suite = getTestSuitePath(testFilePath, result.globalConfig.rootDir)
        for (const { fullName } of testResults) {
          const name = removeSeedSuffixFromTestName(fullName)
          fullNameToSuite.set(name, suite)
        }
      }

      /**
       * @type {{
       *   efdNames: string[],
       *   quarantineNames: string[],
       *   totalCount: number,
       *   efdFailureCount: number
       * } | undefined}
       */
      let ignoredFailuresSummary
      if (isEarlyFlakeDetectionEnabled) {
        for (const [testName, testStatuses] of efdTestStatuses) {
          const { pass, fail } = getTestStats(testStatuses)
          if (pass > 0) { // as long as one passes, we'll consider the test passed
            numEfdFailedTestsToIgnore += fail
            if (fail > 0) {
              const suite = fullNameToSuite.get(testName)
              efdIgnoredNames.push(suite ? `${suite} › ${testName}` : testName)
            }
          }
        }
        // If every test that failed was an EFD retry, we'll consider the suite passed
        if (
          !mustNotFlipSuccess &&
          numEfdFailedTestsToIgnore !== 0 &&
          result.results.numFailedTests === numEfdFailedTestsToIgnore
        ) {
          result.results.success = true
          ignoredFailuresSummary = {
            efdNames: efdIgnoredNames,
            quarantineNames: [],
            totalCount: numEfdFailedTestsToIgnore,
            efdFailureCount: numEfdFailedTestsToIgnore,
          }
        }
      }

      let numFailedQuarantinedTests = 0
      let numSuppressedQuarantinedTests = 0
      if (isTestManagementTestsEnabled) {
        const failedTests = result
          .results
          .testResults.flatMap(({ testResults, testFilePath: testSuiteAbsolutePath }) => (
            testResults.map(({ fullName: testName, status, _ddTestAnnotations }) => (
              {
                // Strip seed suffix so the name matches what was reported via TEST_NAME.
                testName: removeSeedSuffixFromTestName(testName),
                testSuiteAbsolutePath,
                status,
                _ddTestAnnotations,
              }
            ))
          ))
          .filter(({ status }) => status === 'failed')

        for (const { testName, testSuiteAbsolutePath, _ddTestAnnotations } of failedTests) {
          const testSuite = getTestSuitePath(testSuiteAbsolutePath, result.globalConfig.rootDir)
          const testManagementTest = getEffectiveManagementProperties(testSuite, testName, _ddTestAnnotations)
          if (testManagementTest?.quarantined && !testManagementTest?.attempt_to_fix) {
            numFailedQuarantinedTests++
            quarantineIgnoredNames.push(`${testSuite} › ${testName}`)
          }
        }

        // Include quarantined tests whose errors were suppressed at test_done time.
        // These tests don't appear as failed in Jest's results because their errors were cleared
        // to prevent --bail from stopping the run, but they should still be counted for the summary.
        for (const name of quarantinedFailingTests) {
          if (!quarantineIgnoredNames.includes(name)) {
            numSuppressedQuarantinedTests++
            quarantineIgnoredNames.push(name)
          }
        }
        quarantinedFailingTests.clear()

        // If every test that failed was quarantined, we'll consider the suite passed
        // Attempt-to-fix tests ignore quarantine/disabled suppression and keep their framework result.
        // Skip if EFD block already flipped (to avoid logging twice)
        // Only use visible failures (from Jest results) for the flip check.
        // Suppressed quarantine failures are not in numFailedTests.
        const visibleQuarantineFailures = numFailedQuarantinedTests
        if (
          !result.results.success &&
          !mustNotFlipSuccess &&
          visibleQuarantineFailures !== 0 &&
          result.results.numFailedTests === visibleQuarantineFailures
        ) {
          result.results.success = true
        }

        const totalQuarantineFailures = visibleQuarantineFailures + numSuppressedQuarantinedTests
        if (totalQuarantineFailures > 0) {
          if (ignoredFailuresSummary) {
            ignoredFailuresSummary.quarantineNames = quarantineIgnoredNames
            ignoredFailuresSummary.totalCount += totalQuarantineFailures
          } else {
            ignoredFailuresSummary = {
              efdNames: [],
              quarantineNames: quarantineIgnoredNames,
              totalCount: totalQuarantineFailures,
              efdFailureCount: 0,
            }
          }
        }
      }

      // Combined check: if all failed tests are accounted for by EFD (flaky retries) and/or quarantine,
      // we should consider the suite passed even when neither check alone covers all failures.
      // Only visible failures (in Jest results) are compared — suppressed quarantine failures
      // are already removed from numFailedTests at test_done time.
      if (
        !result.results.success &&
        !mustNotFlipSuccess &&
        (isEarlyFlakeDetectionEnabled || isTestManagementTestsEnabled)
      ) {
        const visibleIgnoredFailures =
          numEfdFailedTestsToIgnore + numFailedQuarantinedTests
        if (
          visibleIgnoredFailures !== 0 &&
          result.results.numFailedTests === visibleIgnoredFailures
        ) {
          result.results.success = true
          ignoredFailuresSummary = {
            efdNames: efdIgnoredNames,
            quarantineNames: quarantineIgnoredNames,
            totalCount: visibleIgnoredFailures + numSuppressedQuarantinedTests,
            efdFailureCount: numEfdFailedTestsToIgnore,
          }
        }
      }

      // Determine session status after EFD and quarantine checks have potentially modified success
      let status, error
      const hasExecutedTests = numPassedTests > 0 || numFailedTests > 0 || numSuppressedQuarantinedTests > 0
      const testSessionEmptyReason = result.results.success && !hasExecutedTests
        ? (numTotalTests > 0 || isSuitesSkipped ? 'all_tests_skipped' : 'zero_tests')
        : undefined
      if (result.results.success) {
        status = testSessionEmptyReason ? 'skip' : 'pass'
      } else {
        status = 'fail'
        error = getSessionError(result.results)
      }

      await waitForTestSessionFinish(getTestSessionFinishPayload(status, error, {
        testSessionEmptyReason,
        ...getTestSessionCoveragePayload(result.results, result.globalConfig?.rootDir),
      }))

      if (codeCoverageReportCh.hasSubscribers) {
        const rootDir = result.globalConfig?.rootDir || process.cwd()
        await getChannelPromise(codeCoverageReportCh, { rootDir })
      }

      recordTestManagementExecutionsFromJestResults(result, quarantineIgnoredNames)
      const allTestsSkipped = isSuitesSkipped && numTotalTests === 0 && numTotalTestSuites === 0
      logSessionSummary(
        ignoredFailuresSummary,
        getAttemptToFixExecutionsFromJestResults(result),
        allTestsSkipped
      )

      resetSuiteSkippingRunState()

      return result
    }, {
      replaceGetter: true,
    })
  }
}

function shouldWaitForTestSuiteFinish (environment) {
  return isJestWorker && environment.globalConfig?.workerIdleMemoryLimit !== undefined
}

/**
 * @param {string} testSuiteAbsolutePath
 */
function finishTestSuiteAfterRun (testSuiteAbsolutePath) {
  const clearActiveTestSuite = () => {
    realSetTimeout(() => {
      if (activeTestSuiteAbsolutePath === testSuiteAbsolutePath) {
        activeTestSuiteAbsolutePath = undefined
      }
    }, 0)
  }
  const payload = deferredTestSuiteFinishes.get(testSuiteAbsolutePath)
  deferredTestSuiteFinishes.delete(testSuiteAbsolutePath)
  if (payload) {
    return getChannelPromise(testSuiteFinishCh, { ...payload, waitForFinish: true })
      .finally(clearActiveTestSuite)
  }
  return clearActiveTestSuite()
}

tracingChannel('orchestrion:jest-runner:runTestInternal').end.subscribe((message) => {
  const ctx = /** @type {{ arguments: [string, ...unknown[]], result: Promise<unknown> }} */ (message)
  const [testSuiteAbsolutePath] = ctx.arguments
  // Jest's runner awaits the complete custom teardown before this promise settles.
  ctx.result = ctx.result.finally(() => finishTestSuiteAfterRun(testSuiteAbsolutePath))
})

for (const hook of getHooks('jest-runner').values()) addHook(hook, moduleExports => moduleExports)

/**
 * @param {Record<string, unknown>} payload
 * @param {InstanceType<ReturnType<typeof getWrappedEnvironment>>} environment
 */
function publishTestSuiteFinish (payload, environment) {
  if (!testSuiteFinishCh.hasSubscribers) return

  if (shouldWaitForTestSuiteFinish(environment)) {
    deferredTestSuiteFinishes.set(environment.testSuiteAbsolutePath, payload)
    return
  }

  testSuiteFinishCh.publish(payload)
}

function cleanupTestSuiteState (testSuiteAbsolutePath) {
  testSuiteMockedFiles.delete(testSuiteAbsolutePath)
  testSuiteJestObjects.delete(testSuiteAbsolutePath)
}

/**
 * Rechecks custom handlers after Jest has finished constructing the environment.
 *
 * @param {object} environment
 */
function wrapEnvironmentCustomHandleTestEvent (environment) {
  const datadogHandleTestEvent = environment[DD_JEST_HANDLE_TEST_EVENT_DATADOG]
  if (typeof environment.wrapCustomHandleTestEvent === 'function' && datadogHandleTestEvent) {
    environment.wrapCustomHandleTestEvent(datadogHandleTestEvent)
  }
}

addHook({
  name: '@jest/core',
  file: 'build/TestScheduler.js',
  versions: [MINIMUM_JEST_TEST_SCHEDULER_VERSION],
}, (testSchedulerPackage, frameworkVersion) => {
  const oldCreateTestScheduler = testSchedulerPackage.createTestScheduler
  const newCreateTestScheduler = async function () {
    if (!isSuitesSkippingEnabled || hasFilteredSkippableSuites) {
      return oldCreateTestScheduler.apply(this, arguments)
    }
    // If suite skipping is enabled and has not filtered skippable suites yet, we'll attempt to do it
    const scheduler = await oldCreateTestScheduler.apply(this, arguments)
    shimmer.wrap(scheduler, 'scheduleTests', scheduleTests => getWrappedScheduleTests(scheduleTests, frameworkVersion))
    return scheduler
  }
  testSchedulerPackage.createTestScheduler = newCreateTestScheduler
  return testSchedulerPackage
})

if (DD_MAJOR < 6) {
  addHook({
    name: '@jest/core',
    file: 'build/TestScheduler.js',
    versions: ['>=24.8.0 <27.0.0'],
  }, (testSchedulerPackage, frameworkVersion) => {
    shimmer.wrap(
      testSchedulerPackage.default.prototype,
      'scheduleTests', scheduleTests => getWrappedScheduleTests(scheduleTests, frameworkVersion)
    )
    return testSchedulerPackage
  })
}

function testSequencerWrapper (sequencerPackage, frameworkVersion) {
  shimmer.wrap(sequencerPackage.default.prototype, 'shard', shard => function (...args) {
    const shardedTests = shard.apply(this, args)

    if (!shardedTests.length || !isSuitesSkippingEnabled || !skippableSuites.length) {
      return shardedTests
    }
    const [test] = shardedTests
    const rootDir = test?.context?.config?.rootDir

    return applySuiteSkipping(shardedTests, rootDir, frameworkVersion)
  })
  return sequencerPackage
}

addHook({
  name: '@jest/test-sequencer',
  versions: ['>=28'],
}, testSequencerWrapper)

addHook({
  name: '@jest/test-sequencer',
  file: 'build/index.js',
  versions: ['>=28'],
}, testSequencerWrapper)

addHook({
  name: '@jest/core',
  file: 'build/cli/index.js',
  versions: [MINIMUM_JEST_VERSION_BEFORE_30],
}, getCliWrapper(false))

addHook({
  name: '@jest/core',
  versions: ['>=30.0.0'],
}, getCliWrapper(true))

addHook({
  name: '@jest/core',
  file: 'build/ReporterDispatcher.js',
  versions: [MINIMUM_JEST_VERSION],
}, reporterDispatcherWrapper)

if (DD_MAJOR < 6) {
  addHook({
    name: '@jest/reporters',
    file: 'build/coverage_reporter.js',
    versions: ['>=24.8.0 <26.6.2'],
  }, coverageReporterWrapper)
}

addHook({
  name: '@jest/reporters',
  versions: ['>=30.0.0'],
}, reportersWrapper)

addHook({
  name: '@jest/reporters',
  file: 'build/CoverageReporter.js',
  versions: [DD_MAJOR >= 6 ? '>=28.0.0' : '>=26.6.2'],
}, coverageReporterWrapper)

function jestAdapterWrapper (jestAdapter, jestVersion, isIitm, hookMeta) {
  const adapter = jestAdapter.default ?? jestAdapter
  const newAdapter = shimmer.wrapFunction(adapter, adapter => function (...args) {
    const environment = args[2]
    if (!environment || !environment.testEnvironmentOptions) {
      return adapter.apply(this, args)
    }

    wrapEnvironmentCustomHandleTestEvent(environment)

    if (environment.isFlakyTestRetriesEnabled) {
      // Register at run_start, after Circus installs its per-test reporter and snapshot handlers.
      retryResultHandlerRegistrations.set(environment, () => {
        if (satisfies(jestVersion, '>=30.0.0')) {
          environment.global[Symbol.for('EVENT_HANDLERS')].push(suppressTerminalRetryErrors)
        } else {
          const circusState = args[3].requireInternalModule(path.join(hookMeta.moduleBaseDir, 'build/state.js'))
          circusState.addEventHandler(suppressTerminalRetryErrors)
        }
      })
    }

    testSuiteStartCh.publish({
      testSuite: environment.testSuite,
      testEnvironmentOptions: environment.testEnvironmentOptions,
      testSourceFile: environment.testSourceFile,
      displayName: environment.displayName,
      frameworkVersion: jestVersion,
      testSuiteAbsolutePath: environment.testSuiteAbsolutePath,
    })
    return adapter.apply(this, args).then(suiteResults => {
      for (const [index, result] of suiteResults.testResults.entries()) {
        result._ddTestAnnotations = environment.testResultAnnotations?.[index]
      }
      const { numFailingTests, skipped, failureMessage: errorMessage } = suiteResults
      let status = 'pass'
      if (skipped) {
        status = 'skipped'
      } else if (numFailingTests !== 0) {
        status = 'fail'
      }

      /**
       * Child processes do not each request ITR configuration, so the jest's parent process
       * needs to pass them the configuration. This is done via _ddTestCodeCoverageEnabled, which
       * controls whether coverage is reported.
       */
      if (environment.testEnvironmentOptions?._ddTestCodeCoverageEnabled) {
        const root = environment.repositoryRoot || environment.rootDir

        const coverageFiles = getCoveredFilesFromCoverage(environment.global.__coverage__)
          .map(file => ({
            ...file,
            filename: getTestSuitePath(file.filename, root),
          }))
        const mockedFiles = getMockedFiles(environment.testSuiteAbsolutePath)
          .map(file => getTestSuitePath(file, root))

        testSuiteCodeCoverageCh.publish({
          coverageFiles,
          testSuite: environment.testSourceFile,
          mockedFiles,
          testSuiteAbsolutePath: environment.testSuiteAbsolutePath,
        })
      }
      const finishPayload = {
        status,
        errorMessage,
        testSuiteAbsolutePath: environment.testSuiteAbsolutePath,
      }
      publishTestSuiteFinish(finishPayload, environment)

      // Cleanup per-suite state to avoid memory leaks
      cleanupTestSuiteState(environment.testSuiteAbsolutePath)

      return suiteResults
    }).catch(error => {
      const finishPayload = {
        status: 'fail',
        error,
        testSuiteAbsolutePath: environment.testSuiteAbsolutePath,
      }
      publishTestSuiteFinish(finishPayload, environment)

      // Cleanup per-suite state to avoid memory leaks
      cleanupTestSuiteState(environment.testSuiteAbsolutePath)

      throw error
    })
  })
  if (jestAdapter.default) {
    jestAdapter.default = newAdapter
  } else {
    jestAdapter = newAdapter
  }

  return jestAdapter
}

addHook({
  name: 'jest-circus',
  file: 'build/runner.js',
  versions: ['>=30.0.0'],
}, jestAdapterWrapper)

addHook({
  name: 'jest-circus',
  file: 'build/legacy-code-todo-rewrite/jestAdapter.js',
  versions: [MINIMUM_JEST_VERSION],
}, jestAdapterWrapper)

function configureTestEnvironment (readConfigsResult) {
  warnIfUnsupportedJestTestRunner(readConfigsResult.configs)
  repositoryRoot = getJestRepositoryRoot(readConfigsResult)
  isUserCodeCoverageEnabled = !!readConfigsResult.globalConfig.collectCoverage
  const isCodeCoverageEnabledBecauseOfUs = shouldCollectJestCoverageForTia() && !isUserCodeCoverageEnabled

  if (isCodeCoverageEnabledBecauseOfUs) {
    readConfigsResult.globalConfig = {
      ...readConfigsResult.globalConfig,
      collectCoverage: true,
      coverageReporters: ['none'],
    }
    readConfigsResult.configs = readConfigsResult.configs.map(config => ({
      ...config,
      coverageReporters: ['none'],
    }))
  }

  // We can't directly use the parent process flags when reporting suite coverage in `jestAdapterWrapper`
  // because `jestAdapterWrapper` runs in a different process. We have to go through `testEnvironmentOptions`.
  const configs = readConfigsResult.configs.map(config => {
    const testEnvironmentOptions = config.testEnvironmentOptions || {}
    testEnvironmentOptions._ddRepositoryRoot = repositoryRoot
    testEnvironmentOptions._ddTestCodeCoverageEnabled = shouldReportJestSuiteCoverageForTia()
    testEnvironmentOptions._ddLineCoverageEnabled = shouldCollectLineCoverage()
    if (testEnvironmentOptions._ddLineCoverageEnabled && typeof config.cacheDirectory === 'string') {
      // A run loads each test file in one process, so the instrumented code of test files serves later runs only:
      // it is cached when the cache already holds code from an earlier run, as a cache kept between runs does.
      // Decided here, before the test workers start, so that every worker of the run decides alike.
      testEnvironmentOptions._ddLineCoverageCachesTestFiles = getLineCoverage().hasCachedCode(config.cacheDirectory)
    }

    return {
      ...config,
      testEnvironmentOptions,
    }
  })
  readConfigsResult.configs = configs
  testSessionConfigurationCh.publish(readConfigsResult.configs.map(config => config.testEnvironmentOptions))
  repositoryRoot = getJestRepositoryRoot(readConfigsResult)
  planLineCoverageRequests(readConfigsResult.globalConfig, configs)

  if (readConfigsResult.globalConfig.forceExit) {
    log.warn("Jest's '--forceExit' flag has been passed. This may cause loss of data.")
  }

  readConfigsResult.globalConfig = addDatadogBailReporter(readConfigsResult.globalConfig)

  if (isSuitesSkippingEnabled) {
    // If suite skipping is enabled, we pass `passWithNoTests` in case every test gets skipped.
    const globalConfig = {
      ...readConfigsResult.globalConfig,
      passWithNoTests: true,
    }
    readConfigsResult.globalConfig = globalConfig
  }

  return readConfigsResult
}

function jestConfigAsyncWrapper (jestConfig) {
  return shimmer.wrap(jestConfig, 'readConfigs', readConfigs => async function () {
    const readConfigsResult = await readConfigs.apply(this, arguments)
    configureTestEnvironment(readConfigsResult)
    return readConfigsResult
  })
}

function jestConfigSyncWrapper (jestConfig) {
  return shimmer.wrap(jestConfig, 'readConfigs', readConfigs => function (...args) {
    const readConfigsResult = readConfigs.apply(this, args)
    configureTestEnvironment(readConfigsResult)
    return readConfigsResult
  })
}

const DD_TEST_ENVIRONMENT_OPTION_KEYS = [
  '_ddTestModuleId',
  '_ddTestSessionId',
  '_ddTestCommand',
  '_ddTestSessionName',
  '_ddForcedToRun',
  '_ddUnskippable',
  '_ddItrCorrelationId',
  '_ddKnownTests',
  '_ddIsEarlyFlakeDetectionEnabled',
  '_ddEarlyFlakeDetectionRetryPolicy',
  '_ddRepositoryRoot',
  '_ddTestCodeCoverageEnabled',
  '_ddLineCoverageEnabled',
  '_ddLineCoverageCachesTestFiles',
  '_ddIsFlakyTestRetriesEnabled',
  '_ddFlakyTestRetriesCount',
  '_ddIsDynamicAtrEnabled',
  '_ddDynamicAtrBuckets',
  '_ddItrSkippingEnabledTags',
  '_ddIsDiEnabled',
  '_ddIsKnownTestsEnabled',
  '_ddIsTestManagementTestsEnabled',
  '_ddTestManagementTests',
  '_ddTestManagementAttemptToFixRetries',
  '_ddModifiedFiles',
]

function removeDatadogTestEnvironmentOptions (testEnvironmentOptions) {
  const removedEntries = []

  for (const key of DD_TEST_ENVIRONMENT_OPTION_KEYS) {
    if (!Object.hasOwn(testEnvironmentOptions, key)) {
      continue
    }

    removedEntries.push([key, testEnvironmentOptions[key]])
    delete testEnvironmentOptions[key]
  }

  return function restoreDatadogTestEnvironmentOptions () {
    for (const [key, value] of removedEntries) {
      testEnvironmentOptions[key] = value
    }
  }
}

/**
 * @param {object | Promise<object>} created what `createScriptTransformer` returned
 * @returns {object | Promise<object>}
 */
function instrumentCreatedScriptTransformer (created) {
  if (!isLineCoverageRequested) return created
  return created?.then ? created.then(instrumentScriptTransformer) : instrumentScriptTransformer(created)
}

/**
 * Wrap `createScriptTransformer` to temporarily hide Datadog-specific
 * `testEnvironmentOptions` keys while Jest builds its transform config.
 *
 * @param {Function} createScriptTransformer
 * @returns {Function}
 */
function wrapCreateScriptTransformer (createScriptTransformer) {
  return function (config) {
    const testEnvironmentOptions = config?.testEnvironmentOptions

    if (!testEnvironmentOptions) {
      return instrumentCreatedScriptTransformer(createScriptTransformer.apply(this, arguments))
    }

    const restoreTestEnvironmentOptions = removeDatadogTestEnvironmentOptions(testEnvironmentOptions)

    try {
      const result = instrumentCreatedScriptTransformer(createScriptTransformer.apply(this, arguments))

      if (result?.then) {
        return result.finally(restoreTestEnvironmentOptions)
      }

      restoreTestEnvironmentOptions()
      return result
    } catch (e) {
      restoreTestEnvironmentOptions()
      throw e
    }
  }
}

addHook({
  name: '@jest/transform',
  versions: [MINIMUM_JEST_VERSION_BEFORE_30],
  file: 'build/ScriptTransformer.js',
}, transformPackage => {
  transformPackage.createScriptTransformer = wrapCreateScriptTransformer(transformPackage.createScriptTransformer)

  return transformPackage
})

addHook({
  name: '@jest/transform',
  versions: ['>=30.0.0'],
}, transformPackage => {
  return shimmer.wrap(transformPackage, 'createScriptTransformer', wrapCreateScriptTransformer, { replaceGetter: true })
})

/**
 * Hook to remove the test paths (test suite) that are part of `skippableSuites`
 */
addHook({
  name: '@jest/core',
  versions: [MINIMUM_JEST_VERSION_BEFORE_30],
  file: 'build/SearchSource.js',
}, searchSourceWrapper)

addHook({
  name: 'jest-each',
  versions: [MINIMUM_JEST_VERSION],
}, jestEach => {
  cacheJestEachBind(jestEach)
  return jestEach
})

// from 25.1.0 on, readConfigs becomes async
addHook({
  name: 'jest-config',
  versions: [MINIMUM_JEST_CONFIG_ASYNC_VERSION],
}, jestConfigAsyncWrapper)

if (DD_MAJOR < 6) {
  addHook({
    name: 'jest-config',
    versions: ['24.8.0 - 24.9.0'],
  }, jestConfigSyncWrapper)
}

const JEST_LOGGING_LIBRARIES = new Set([
  'bunyan',
  'pino',
  'winston',
])
const disabledJestInstrumentations = new Set(
  getValueFromEnvSources('DD_TRACE_DISABLED_INSTRUMENTATIONS')?.split(',')
)

addHook({
  name: '@jest/console',
  versions: [MINIMUM_JEST_VERSION],
}, jestConsole => {
  const isConsoleDisabled = disabledJestInstrumentations.has('console') ||
    disabledJestInstrumentations.has('node:console')
  if (!isConsoleDisabled && consoleLogSubmissionCh.hasSubscribers) {
    require('./console').wrapJestConsole(jestConsole)
  }
  return jestConsole
})

const LIBRARIES_BYPASSING_JEST_REQUIRE_ENGINE = new Set([
  'selenium-webdriver',
  'selenium-webdriver/chrome',
  'selenium-webdriver/edge',
  'selenium-webdriver/safari',
  'selenium-webdriver/firefox',
  'selenium-webdriver/ie',
  'selenium-webdriver/chromium',
])

function recordMockedFile (suiteFilePath, moduleName, from = suiteFilePath) {
  if (!suiteFilePath || typeof moduleName !== 'string') return

  const existingMockedFiles = testSuiteMockedFiles.get(suiteFilePath) || []
  const mockPath = path.resolve(path.dirname(from), moduleName)
  existingMockedFiles.push(mockPath)
  testSuiteMockedFiles.set(suiteFilePath, existingMockedFiles)
}

const JEST_STATIC_MOCK_CALL_RE = /\bjest\.(?:mock|doMock|unstable_mockModule)\(\s*(['"`])([^'"`]+)\1/g

function getStaticMockedFiles (suiteFilePath) {
  if (!suiteFilePath) return []

  const mockedFiles = []
  try {
    const source = readFileSync(suiteFilePath, 'utf8')
    let match
    JEST_STATIC_MOCK_CALL_RE.lastIndex = 0
    while ((match = JEST_STATIC_MOCK_CALL_RE.exec(source)) !== null) {
      mockedFiles.push(path.resolve(path.dirname(suiteFilePath), match[2]))
    }
  } catch {
    // ignore errors
  }

  return mockedFiles
}

function getMockedFiles (suiteFilePath) {
  const mockedFiles = testSuiteMockedFiles.get(suiteFilePath)
  const staticMockedFiles = getStaticMockedFiles(suiteFilePath)

  if (mockedFiles?.length) {
    return [...new Set([...mockedFiles, ...staticMockedFiles])]
  }
  return staticMockedFiles
}

function wrapJestObject (jestObject, suiteFilePath, from = suiteFilePath) {
  if (!jestObject || !suiteFilePath || wrappedJestObjects.has(jestObject)) return

  testSuiteJestObjects.set(suiteFilePath, jestObject)
  wrappedJestObjects.add(jestObject)

  // retryTimes is created per runtime, so wrap the returned public API object.
  shimmer.wrap(jestObject, 'retryTimes', retryTimes => function () {
    const environment = testSuiteDatadogEnvironments.get(suiteFilePath)
    const setsDescribeRetries = arguments[1]?.entireDescribe &&
      typeof environment?.global[RETRY_TIMES_SETTER] === 'function'
    // Older Jest versions ignore entireDescribe and still replace the global budget.
    if (environment && !setsDescribeRetries) {
      environment.hasExplicitRetries = true
      environment.hasAutomaticRetries = false
    }
    return retryTimes.apply(this, arguments)
  })

  shimmer.wrap(jestObject, 'mock', mock => function (moduleName) {
    recordMockedFile(suiteFilePath, moduleName, from)
    return mock.apply(this, arguments)
  })
}

function wrapJestGlobalsForRuntime (runtime) {
  const jestGlobals = runtime?.jestGlobals
  if (!jestGlobals || wrappedJestGlobals.has(jestGlobals) || typeof jestGlobals.jestObjectFor !== 'function') {
    return
  }

  wrappedJestGlobals.add(jestGlobals)
  shimmer.wrap(jestGlobals, 'jestObjectFor', jestObjectFor => function (from) {
    const jestObject = jestObjectFor.apply(this, arguments)
    wrapJestObject(jestObject, runtime._testPath || from, from)
    return jestObject
  })
}

function wrapConcurrentJestGlobalsForRuntime (runtime, jestGlobals) {
  const environment = testSuiteDatadogEnvironments.get(runtime?._testPath)
  environment?.bindTestEachGlobals(jestGlobals?.test)
  environment?.wrapConcurrentTestGlobals(jestGlobals?.test, environment.concurrentTestState)
}

function cacheJestEachBind (jestEach) {
  if (typeof jestEach?.bind === 'function') {
    jestEachBind = jestEach.bind
  }
}

function getLastLoggedReferenceError (runtime) {
  const loggedReferenceErrors = runtime?.loggedReferenceErrors
  if (!loggedReferenceErrors?.size) return
  return [...loggedReferenceErrors].pop()
}

function publishRuntimeReferenceError (runtime, errorMessage) {
  if (!errorMessage || !runtime?._testPath) return

  let publishedErrors = publishedRuntimeReferenceErrors.get(runtime)
  if (!publishedErrors) {
    publishedErrors = new Set()
    publishedRuntimeReferenceErrors.set(runtime, publishedErrors)
  }
  if (publishedErrors.has(errorMessage)) return

  publishedErrors.add(errorMessage)
  testSuiteErrorCh.publish({
    errorMessage,
    testSuiteAbsolutePath: runtime._testPath,
  })
}

function isBetweenTestsReferenceError (error) {
  return error?.name === 'ReferenceError' &&
    typeof error.message === 'string' &&
    error.message.includes('outside of the scope of the test code')
}

function reportBetweenTestsReferenceError (runtime, moduleName, originalErrorMessage) {
  if (typeof moduleName !== 'string') return false

  const fallbackErrorMessage = moduleName.startsWith('node:') || builtinModules.includes(moduleName)
    ? 'You are trying to access a Node.js module outside of the scope of the test code.'
    : 'You are trying to `require` a file after the Jest environment has been torn down.'
  const errorMessage = originalErrorMessage || fallbackErrorMessage

  if (typeof runtime._logFormattedReferenceError === 'function') {
    runtime._logFormattedReferenceError(errorMessage)
  }
  publishRuntimeReferenceError(runtime, getLastLoggedReferenceError(runtime) || errorMessage)
  process.exitCode = 1
  return true
}

function requireOutsideJestRequireEngine (runtime, moduleName) {
  if (typeof runtime._requireCoreModule === 'function') {
    return runtime._requireCoreModule(moduleName)
  }
  return require(moduleName)
}

/**
 * @param {object} runtime
 * @param {string} from
 * @param {string} moduleName
 */
function recordJestEsmLoggingModulePath (runtime, from, moduleName) {
  if (
    typeof from !== 'string' ||
    !JEST_LOGGING_LIBRARIES.has(moduleName) ||
    disabledJestInstrumentations.has(moduleName)
  ) return

  let pathsByParent = jestEsmLoggingModulePathsByRuntime.get(runtime)
  if (!pathsByParent) {
    pathsByParent = new Map()
    jestEsmLoggingModulePathsByRuntime.set(runtime, pathsByParent)
  }

  let modulePaths = pathsByParent.get(from)
  if (!modulePaths) {
    modulePaths = new Map()
    pathsByParent.set(from, modulePaths)
  }
  if (modulePaths.has(moduleName)) return

  try {
    modulePaths.set(moduleName, createRequire(from).resolve(moduleName))
  } catch {
    modulePaths.set(moduleName, undefined)
  }
}

/**
 * @param {object} runtime
 * @param {string} from
 * @param {string} modulePath
 * @returns {string | undefined}
 */
function getJestEsmLoggingModuleName (runtime, from, modulePath) {
  const modulePaths = jestEsmLoggingModulePathsByRuntime.get(runtime)?.get(from)
  if (!modulePaths) return

  for (const [moduleName, resolvedPath] of modulePaths) {
    if (resolvedPath === modulePath) return moduleName
  }
}

/**
 * @param {object} runtime
 */
function wrapJestEsmLoader (runtime) {
  const esmLoader = runtime?.esmLoader
  if (!esmLoader || wrappedJestEsmLoaders.has(esmLoader)) return

  wrappedJestEsmLoaders.add(esmLoader)
  if (typeof esmLoader.resolveModule === 'function') {
    shimmer.wrap(esmLoader, 'resolveModule', resolveModule => function (moduleName, from) {
      recordJestEsmLoggingModulePath(runtime, from, moduleName)
      return resolveModule.apply(this, arguments)
    })
  }
  if (typeof esmLoader.resolveSpecifierForSyncGraph === 'function') {
    shimmer.wrap(
      esmLoader,
      'resolveSpecifierForSyncGraph',
      resolveSpecifier => function (from, moduleName) {
        recordJestEsmLoggingModulePath(runtime, from, moduleName)
        return resolveSpecifier.apply(this, arguments)
      }
    )
  }
}

/**
 * @param {object} runtime
 * @param {string} from
 * @param {string} moduleName
 * @returns {string | undefined}
 */
function getJestBypassModulePath (runtime, from, moduleName) {
  if (typeof from !== 'string' || typeof moduleName !== 'string') return

  if (!LIBRARIES_BYPASSING_JEST_REQUIRE_ENGINE.has(moduleName)) {
    // Keep the native fallback for logging packages that cannot be instrumented in Jest's realm, such as a
    // package-name-preserving symlink whose target is a user wrapper rather than the package itself.
    if (path.isAbsolute(moduleName) && getJestEsmLoggingModuleName(runtime, from, moduleName)) return moduleName
    if (!JEST_LOGGING_LIBRARIES.has(moduleName) || disabledJestInstrumentations.has(moduleName)) return
  }

  try {
    let jestModulePath
    if (typeof runtime._resolveCjsModule === 'function') {
      jestModulePath = runtime._resolveCjsModule(from, moduleName)
    } else if (typeof runtime.cjsLoader?.resolution?.resolveCjs === 'function') {
      jestModulePath = runtime.cjsLoader.resolution.resolveCjs(from, moduleName)
    } else {
      // Jest 24-27 uses this name for its synchronous CommonJS resolver.
      jestModulePath = runtime._resolveModule(from, moduleName)
    }
    if (jestModulePath === createRequire(from).resolve(moduleName)) return jestModulePath
  } catch {
    // Let Jest produce its own resolution error or load a resolver-only module.
  }
}

/**
 * @param {object} runtime
 * @param {string} from
 * @param {string} moduleName
 */
function resolveJestModulePath (runtime, from, moduleName) {
  if (path.isAbsolute(moduleName)) return moduleName

  if (typeof runtime._resolveCjsModule === 'function') {
    return runtime._resolveCjsModule(from, moduleName)
  } else if (typeof runtime.cjsLoader?.resolution?.resolveCjs === 'function') {
    return runtime.cjsLoader.resolution.resolveCjs(from, moduleName)
  }
  return runtime._resolveModule(from, moduleName)
}

/**
 * @param {object} runtime
 * @param {string} from
 * @param {string} moduleName
 * @returns {{ name: string, path: string, version: string } | undefined}
 */
function getJestLoggingPackage (runtime, from, moduleName) {
  if (typeof from !== 'string' || typeof moduleName !== 'string') return

  const directModuleName = JEST_LOGGING_LIBRARIES.has(moduleName) && !disabledJestInstrumentations.has(moduleName)
    ? moduleName
    : getJestEsmLoggingModuleName(runtime, from, moduleName)
  const packages = jestLoggingPackagesByRuntime.get(runtime)
  let containingPackage
  if (!directModuleName) {
    if (!packages) return

    const normalizedFrom = from.replaceAll(path.sep, '/')
    for (const [packageRoot, loggingPackage] of packages) {
      if (normalizedFrom.startsWith(`${packageRoot}/`)) {
        containingPackage = { packageRoot, ...loggingPackage }
        break
      }
    }
    if (!containingPackage) return
  }

  try {
    const modulePath = resolveJestModulePath(runtime, from, moduleName)
    const normalizedModulePath = modulePath.replaceAll(path.sep, '/')

    if (directModuleName) {
      if (modulePath !== createRequire(from).resolve(directModuleName)) return

      const nodeModulesPath = `/node_modules/${directModuleName}/`
      const packagePathIndex = normalizedModulePath.lastIndexOf(nodeModulesPath)
      if (packagePathIndex === -1) return

      const packageRoot = normalizedModulePath.slice(0, packagePathIndex + nodeModulesPath.length - 1)
      const { version } = JSON.parse(readFileSync(`${packageRoot}/package.json`, 'utf8'))
      if (typeof version !== 'string') return

      let runtimePackages = packages
      if (!runtimePackages) {
        runtimePackages = new Map()
        jestLoggingPackagesByRuntime.set(runtime, runtimePackages)
      }
      runtimePackages.set(packageRoot, { name: directModuleName, version })
      return { name: directModuleName, path: directModuleName, version }
    }

    const { packageRoot, name, version } = containingPackage
    if (!normalizedModulePath.startsWith(`${packageRoot}/`)) return

    const modulePathWithinPackage = normalizedModulePath.slice(packageRoot.length + 1)
    return { name, path: `${name}/${modulePathWithinPackage}`, version }
  } catch {
    // Let Jest load unresolved, resolver-only, or virtual modules without instrumentation.
  }
}

/**
 * @param {unknown} moduleExports
 * @param {{ name: string, path: string, version: string } | undefined} loggingPackage
 * @returns {unknown}
 */
function instrumentJestLoggingModule (moduleExports, loggingPackage) {
  if (!loggingPackage || (typeof moduleExports !== 'object' && typeof moduleExports !== 'function')) {
    return moduleExports
  }
  if (moduleExports === null) return moduleExports

  const instrumentedModule = instrumentedJestLoggingModules.get(moduleExports)
  if (instrumentedModule) return instrumentedModule

  const payload = {
    module: moduleExports,
    package: loggingPackage.name,
    path: loggingPackage.path,
    version: loggingPackage.version,
  }
  // Apply the regular instrumentation after Jest has evaluated the module so its built-ins stay in Jest's realm.
  bundlerLoadCh.publish(payload)
  instrumentedJestLoggingModules.set(moduleExports, payload.module)
  if (payload.module && (typeof payload.module === 'object' || typeof payload.module === 'function')) {
    instrumentedJestLoggingModules.set(payload.module, payload.module)
  }
  return payload.module
}

function formatDefaultStackTrace (error, structuredStackTrace) {
  const errorString = Error.prototype.toString.call(error)
  if (structuredStackTrace.length === 0) return errorString

  return `${errorString}\n    at ${structuredStackTrace.join('\n    at ')}`
}

addHook({
  name: 'jest-runtime',
  versions: [MINIMUM_JEST_VERSION],
}, (runtimePackage) => {
  const Runtime = runtimePackage.default ?? runtimePackage

  // Older Jest versions build the ESM @jest/globals module from this runtime getter.
  if (typeof Runtime.prototype.getGlobalsFromEnvironment === 'function') {
    shimmer.wrap(Runtime.prototype, 'getGlobalsFromEnvironment', getGlobals => function () {
      const globals = getGlobals.apply(this, arguments)
      wrapConcurrentJestGlobalsForRuntime(this, globals)
      return globals
    })
  }

  if (typeof Runtime.prototype._createJestObjectFor === 'function') {
    shimmer.wrap(Runtime.prototype, '_createJestObjectFor', _createJestObjectFor => function (from) {
      const result = _createJestObjectFor.apply(this, arguments)
      const suiteFilePath = this._testPath || this._environment?.testSuiteAbsolutePath || from

      wrapJestObject(result, suiteFilePath, from)
      return result
    })
  }

  // Jest 28 through 30.3 keeps ESM dependency resolution on Runtime itself.
  if (typeof Runtime.prototype.resolveModule === 'function') {
    shimmer.wrap(Runtime.prototype, 'resolveModule', resolveModule => function (moduleName, from) {
      recordJestEsmLoggingModulePath(this, from, moduleName)
      return resolveModule.apply(this, arguments)
    })
  }

  if (typeof Runtime.prototype.unstable_importModule === 'function') {
    shimmer.wrap(Runtime.prototype, 'unstable_importModule', importModule => function () {
      wrapJestEsmLoader(this)
      return importModule.apply(this, arguments)
    })
  }

  shimmer.wrap(Runtime.prototype, 'requireModule', requireModule => function (from, moduleName) {
    wrapJestGlobalsForRuntime(this)
    try {
      const loggingPackage = getJestLoggingPackage(this, from, moduleName)
      // Jest calls requireModule only after deciding that the module should not be mocked.
      const bypassModulePath = loggingPackage ? undefined : getJestBypassModulePath(this, from, moduleName)
      let returnedValue = bypassModulePath
        ? requireOutsideJestRequireEngine(this, bypassModulePath)
        : requireModule.apply(this, arguments)
      returnedValue = instrumentJestLoggingModule(returnedValue, loggingPackage)
      if (moduleName === '@jest/globals') {
        wrapConcurrentJestGlobalsForRuntime(this, returnedValue)
      }
      return returnedValue
    } catch (error) {
      if (isBetweenTestsReferenceError(error)) {
        reportBetweenTestsReferenceError(this, moduleName, error.message)
      }
      throw error
    }
  })

  shimmer.wrap(Runtime.prototype, 'requireModuleOrMock', requireModuleOrMock => function (from, moduleName) {
    wrapJestGlobalsForRuntime(this)
    // `requireModuleOrMock` may log errors to the console. If we don't remove ourselves
    // from the stack trace, the user might see a useless stack trace rather than the error
    // that `jest` tries to show.
    const originalPrepareStackTrace = Error.prepareStackTrace
    Error.prepareStackTrace = function (error, structuredStackTrace) {
      const filteredStackTrace = structuredStackTrace
        .filter(callSite => !callSite.getFileName()?.includes('datadog-instrumentations/src/jest.js'))

      if (typeof originalPrepareStackTrace === 'function') {
        return originalPrepareStackTrace(error, filteredStackTrace)
      }
      return formatDefaultStackTrace(error, filteredStackTrace)
    }
    try {
      let returnedValue
      try {
        returnedValue = requireModuleOrMock.apply(this, arguments)
        if (moduleName === '@jest/globals') {
          wrapConcurrentJestGlobalsForRuntime(this, returnedValue)
        }
      } catch (error) {
        if (isBetweenTestsReferenceError(error)) {
          reportBetweenTestsReferenceError(this, moduleName, error.message)
        }
        throw error
      }
      if (process.exitCode === 1) {
        publishRuntimeReferenceError(
          this,
          getLastLoggedReferenceError(this) || 'An error occurred while importing a module'
        )
      }
      return returnedValue
    } finally {
      // Restore original prepareStackTrace
      Error.prepareStackTrace = originalPrepareStackTrace
    }
  })

  if (Runtime.prototype._logFormattedReferenceError) {
    shimmer.wrap(Runtime.prototype, '_logFormattedReferenceError', logFormattedReferenceError => function () {
      // eslint-disable-next-line no-console
      const originalConsoleError = console.error
      let loggedReferenceError
      // eslint-disable-next-line no-console
      console.error = function () {
        loggedReferenceError = arguments[0]
        return originalConsoleError.apply(this, arguments)
      }
      try {
        const result = logFormattedReferenceError.apply(this, arguments)
        publishRuntimeReferenceError(this, getLastLoggedReferenceError(this) || loggedReferenceError)
        return result
      } finally {
        // eslint-disable-next-line no-console
        console.error = originalConsoleError
      }
    })
  }

  return runtimePackage
})

function onMessageWrapper (onMessage) {
  return function (...args) {
    const response = args[0]
    if (!Array.isArray(response)) {
      return onMessage.apply(this, args)
    }

    const [code, data] = response
    if (code === JEST_WORKER_TRACE_PAYLOAD_CODE) { // datadog trace payload
      collectTestOptimizationSummariesFromTraces(data, { newTestsWithDynamicNames })
      workerReportTraceCh.publish(data)
      return
    }
    if (code === JEST_WORKER_COVERAGE_PAYLOAD_CODE) { // datadog coverage payload
      workerReportCoverageCh.publish(data)
      return
    }
    if (code === JEST_WORKER_LOGS_PAYLOAD_CODE) { // datadog logs payload
      workerReportLogsCh.publish(data)
      return
    }
    if (code === JEST_WORKER_TELEMETRY_PAYLOAD_CODE) { // datadog telemetry payload
      workerReportTelemetryCh.publish(data)
      return
    }
    if (code === JEST_WORKER_QUARANTINE_PAYLOAD_CODE) { // quarantined test failures suppressed in worker
      for (const name of JSON.parse(data)) {
        quarantinedFailingTests.add(name)
      }
      return
    }
    return onMessage.apply(this, args)
  }
}

function sendWrapper (send) {
  return function (request) {
    // The workers start while the first test file is sent, and ask for code once it runs.
    if (lineCoverageRequests !== undefined) serveLineCoverageRequests()
    if (!isKnownTestsEnabled && !isTestManagementTestsEnabled && !isImpactedTestsEnabled) {
      return send.apply(this, arguments)
    }
    const [type] = request

    // https://github.com/jestjs/jest/blob/1d682f21c7a35da4d3ab3a1436a357b980ebd0fa/packages/jest-worker/src/workers/ChildProcessWorker.ts#L424
    if (type === CHILD_MESSAGE_CALL) {
      // This is the message that the main process sends to the worker to run a test suite (=test file).
      // In here we modify the `config.testEnvironmentOptions` to include the known tests for the suite.
      // This way the suite only knows about the tests that are part of it.
      const args = request.at(-1)
      if (args.length > 1 || !args[0]?.config) {
        return send.apply(this, arguments)
      }
      const [{ globalConfig, config, path: testSuiteAbsolutePath }] = args
      const testSuite = getTestSuitePath(testSuiteAbsolutePath, globalConfig.rootDir || process.cwd())
      const suiteKnownTests = knownTests?.jest?.[testSuite] || []

      const suiteTestManagementTests = testManagementTests?.jest?.suites?.[testSuite]?.tests || {}

      args[0].config = {
        ...config,
        testEnvironmentOptions: {
          ...config.testEnvironmentOptions,
          _ddKnownTests: suiteKnownTests,
          _ddTestManagementTests: suiteTestManagementTests,
          // TODO: figure out if we can reduce the size of the modified files object
          // Can we use `testSuite` (it'd have to be relative to repository root though)
          _ddModifiedFiles: modifiedFiles,
        },
      }
    }
    return send.apply(this, arguments)
  }
}

function wrapWorkerChannel (worker) {
  const workerChannel = worker._child || worker._worker
  if (!workerChannel) return

  shimmer.wrap(workerChannel, worker._child ? 'send' : 'postMessage', sendWrapper)
}

function wrapWorkerInitializer (worker) {
  if (wrappedWorkerInitializers.has(worker) || typeof worker.initialize !== 'function') return

  wrappedWorkerInitializers.add(worker)
  shimmer.wrap(worker, 'initialize', initialize => function () {
    const result = initialize.apply(this, arguments)
    wrapWorkerChannel(this)
    return result
  })
}

function wrapWorker (worker) {
  // ChildProcessWorker uses _child (child_process), ExperimentalWorker uses _worker (worker_threads)
  const workerChannel = worker._child || worker._worker
  if (!workerChannel) return

  wrapWorkerInitializer(worker)
  wrapWorkerChannel(worker)
  shimmer.wrap(worker, '_onMessage', onMessageWrapper)
  workerChannel.removeAllListeners('message')
  workerChannel.on('message', worker._onMessage.bind(worker))
}

function enqueueWrapper (enqueue) {
  return function (...args) {
    shimmer.wrap(args[0], 'onStart', onStart => function (worker) {
      if (worker) {
        const currentChannel = worker._child || worker._worker
        const previousChannel = wrappedWorkerChannels.get(worker)
        if (currentChannel !== previousChannel) {
          if (previousChannel) {
            // Worker restarted — only re-wrap the new child's send/postMessage
            wrapWorkerChannel(worker)
          } else {
            // First time seeing this worker — full setup
            wrapWorker(worker)
          }
          wrappedWorkerChannels.set(worker, currentChannel)
        }
      }
      return onStart.apply(this, arguments)
    })
    return enqueue.apply(this, args)
  }
}

/*
* This hook does three things:
* - Pass known tests to the workers.
* - Pass test management tests to the workers.
* - Receive trace, coverage and logs payloads from the workers.
*/
addHook({
  name: 'jest-worker',
  versions: [MINIMUM_JEST_WORKER_VERSION_BEFORE_30],
  file: 'build/workers/ChildProcessWorker.js',
}, (childProcessWorker) => {
  const ChildProcessWorker = childProcessWorker.default
  shimmer.wrap(ChildProcessWorker.prototype, 'send', sendWrapper)
  if (ChildProcessWorker.prototype._onMessage) {
    shimmer.wrap(ChildProcessWorker.prototype, '_onMessage', onMessageWrapper)
  } else if (ChildProcessWorker.prototype.onMessage) {
    shimmer.wrap(ChildProcessWorker.prototype, 'onMessage', onMessageWrapper)
  }
  return childProcessWorker
})

addHook({
  name: 'jest-worker',
  versions: [MINIMUM_JEST_WORKER_VERSION_BEFORE_30],
  file: 'build/workers/NodeThreadsWorker.js',
}, (nodeThreadsWorker) => {
  const ExperimentalWorker = nodeThreadsWorker.default
  shimmer.wrap(ExperimentalWorker.prototype, 'send', sendWrapper)
  if (ExperimentalWorker.prototype._onMessage) {
    shimmer.wrap(ExperimentalWorker.prototype, '_onMessage', onMessageWrapper)
  } else if (ExperimentalWorker.prototype.onMessage) {
    shimmer.wrap(ExperimentalWorker.prototype, 'onMessage', onMessageWrapper)
  }
  return nodeThreadsWorker
})

addHook({
  name: 'jest-worker',
  versions: ['>=30.0.0'],
}, (jestWorkerPackage) => {
  shimmer.wrap(jestWorkerPackage.FifoQueue.prototype, 'enqueue', enqueueWrapper)
  shimmer.wrap(jestWorkerPackage.PriorityQueue.prototype, 'enqueue', enqueueWrapper)
  return jestWorkerPackage
})
