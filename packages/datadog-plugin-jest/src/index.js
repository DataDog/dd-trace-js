'use strict'

// Capture real timers at module load time, before any test can install fake timers.
const realSetTimeout = setTimeout

const CiPlugin = require('../../dd-trace/src/plugins/ci_plugin')
const { storage } = require('../../datadog-core')
const { writeDatadogParentId, writeDatadogTraceId } = require('../../dd-trace/src/carrier')
const { getEnvironmentVariable } = require('../../dd-trace/src/config/helper')
const { appClosing: appClosingTelemetry } = require('../../dd-trace/src/telemetry')

const {
  TEST_STATUS,
  TEST_FINAL_STATUS,
  JEST_TEST_RUNNER,
  finishAllTraceSpans,
  getTestSuiteCommonTags,
  addIntelligentTestRunnerSpanTags,
  TEST_PARAMETERS,
  TEST_FRAMEWORK_VERSION,
  TEST_SOURCE_START,
  TEST_ITR_UNSKIPPABLE,
  TEST_ITR_FORCED_RUN,
  TEST_ITR_SKIPPING_ENABLED,
  TEST_CODE_OWNERS,
  ITR_CORRELATION_ID,
  TEST_SOURCE_FILE,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_HAS_DYNAMIC_NAME,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_EARLY_FLAKE_ABORT_REASON,
  JEST_DISPLAY_NAME,
  getFormattedError,
  TEST_RETRY_REASON,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_RETRY_REASON_TYPES,
  TEST_IS_MODIFIED,
  setExpectedEmptyTestSessionTags,
} = require('../../dd-trace/src/plugins/util/test')
const { COMPONENT } = require('../../dd-trace/src/constants')
const id = require('../../dd-trace/src/id')
const {
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_EVENT_FINISHED,
  TELEMETRY_CODE_COVERAGE_STARTED,
  TELEMETRY_CODE_COVERAGE_FINISHED,
  TELEMETRY_ITR_FORCED_TO_RUN,
  TELEMETRY_CODE_COVERAGE_EMPTY,
  TELEMETRY_ITR_UNSKIPPABLE,
  TELEMETRY_CODE_COVERAGE_NUM_FILES,
  TELEMETRY_TEST_SESSION,
} = require('../../dd-trace/src/ci-visibility/telemetry')
const { decodeCoverageFiles } = require('../../dd-trace/src/ci-visibility/exporters/test-worker/coverage-files')
const log = require('../../dd-trace/src/log')

const isJestWorker = !!getEnvironmentVariable('JEST_WORKER_ID')

// https://github.com/facebook/jest/blob/d6ad15b0f88a05816c2fe034dd6900d28315d570/packages/jest-worker/src/types.ts#L38
const CHILD_MESSAGE_END = 2

/**
 * @param {object} [describeBlock] a Jest Circus describe block
 * @yields {object} the block and its ancestors, up to the root describe block
 */
function * enclosingDescribeBlocks (describeBlock) {
  for (; describeBlock; describeBlock = describeBlock.parent) yield describeBlock
}

class JestPlugin extends CiPlugin {
  static id = 'jest'

  /**
   * The line-coverage module, loaded when the first test file runs with per-test line coverage on.
   *
   * @type {typeof import('../../dd-trace/src/ci-visibility/line-coverage') | undefined}
   */
  #lineCoverage

  /** @type {WeakMap<object, { coverage: object, describeBlock: object | undefined, suiteId: object | undefined }>} */
  #lineCoverageTests = new WeakMap()

  /** Tests whose window is open: the ones a finished test file must still close. */
  #openLineCoverageTests = new Set()

  // The lists are the same for every test suite, so we can cache them
  getUnskippableSuites (unskippableSuitesList) {
    if (!this.unskippableSuites) {
      this.unskippableSuites = JSON.parse(unskippableSuitesList)
    }
    return this.unskippableSuites
  }

  getForcedToRunSuites (forcedToRunSuitesList) {
    if (!this.forcedToRunSuites) {
      this.forcedToRunSuites = JSON.parse(forcedToRunSuitesList)
    }
    return this.forcedToRunSuites
  }

  /**
   * Closes the test's coverage window and exports what it covered.
   *
   * @param {import('../../dd-trace/src/opentracing/span')} span the finished test's span
   */
  #exportLineCoverage (span) {
    const test = this.#lineCoverageTests.get(span)
    if (test === undefined) return
    this.#lineCoverageTests.delete(span)
    this.#openLineCoverageTests.delete(test)
    const files = this.#lineCoverage.finishTest(test.coverage, enclosingDescribeBlocks(test.describeBlock))
    if (files.length === 0) return
    const context = span.context()
    this.tracer._exporter.exportCoverage({
      sessionId: context._traceId,
      suiteId: test.suiteId,
      testId: context._spanId,
      parser: this.#lineCoverage.getParserInUse(),
      files,
    })
  }

  /**
   * Exports what ran in this process outside any test since the previous test file.
   *
   * @param {import('../../dd-trace/src/opentracing/span')} testSuiteSpan the finished file's suite span
   */
  #exportSharedLineCoverage (testSuiteSpan) {
    // A test that never finished must not keep the next file's tests from being told apart.
    for (const test of this.#openLineCoverageTests) {
      this.#lineCoverage.finishTest(test.coverage, enclosingDescribeBlocks(test.describeBlock))
    }
    this.#openLineCoverageTests.clear()
    const sessionId = testSuiteSpan.context()._traceId
    const parser = this.#lineCoverage.getParserInUse()
    for (const { shared, files } of this.#lineCoverage.takeShared()) {
      if (files.length > 0) this.tracer._exporter.exportCoverage({ sessionId, shared, parser, files })
    }
  }

  constructor (...args) {
    super(...args)

    if (isJestWorker) {
      // Used to handle the end of a jest worker to be able to flush
      const handler = ([message]) => {
        if (message === CHILD_MESSAGE_END) {
          // testSuiteSpan is not defined for older versions of jest, where jest-jasmine2 is still used
          if (this.testSuiteSpan) {
            this.testSuiteSpan.finish()
            finishAllTraceSpans(this.testSuiteSpan)
          }
          this.tracer._exporter.flush()
          process.removeListener('message', handler)
        }
      }
      process.on('message', handler)
    }
    this.testSuiteSpanPerTestSuiteAbsolutePath = new Map()
    this.pendingTestSuiteFinishes = new Set()

    this.addSub('ci:jest:session:finish', ({
      status,
      isSuitesSkipped,
      isSuitesSkippingEnabled,
      isCodeCoverageEnabled,
      isCoverageReportUploadEnabled,
      testCodeCoverageLinesTotal,
      testSessionCoverageFiles,
      numSkippedSuites,
      hasUnskippableSuites,
      hasForcedToRunSuites,
      error,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty,
      isTestManagementTestsEnabled,
      testSessionEmptyReason,
      onDone,
    }) => {
      const finishSession = () => {
        this.testSessionSpan.setTag(TEST_STATUS, status)
        this.testModuleSpan.setTag(TEST_STATUS, status)

        if (testSessionEmptyReason) {
          setExpectedEmptyTestSessionTags(
            this.testSessionSpan,
            this.testModuleSpan,
            testSessionEmptyReason
          )
        }

        if (error) {
          this.testSessionSpan.setTag('error', error)
          this.testModuleSpan.setTag('error', error)
        }

        addIntelligentTestRunnerSpanTags(
          this.testSessionSpan,
          this.testModuleSpan,
          {
            isSuitesSkipped,
            isSuitesSkippingEnabled,
            isCodeCoverageEnabled,
            testCodeCoverageLinesTotal,
            skippingType: 'suite',
            skippingCount: numSkippedSuites,
            hasUnskippableSuites,
            hasForcedToRunSuites,
          }
        )

        if (testSessionCoverageFiles?.length && isCoverageReportUploadEnabled) {
          this.tracer._exporter.exportCoverage({
            sessionId: this.testSessionSpan.context()._traceId,
            files: testSessionCoverageFiles,
          })
        }

        if (isEarlyFlakeDetectionEnabled) {
          this.testSessionSpan.setTag(TEST_EARLY_FLAKE_ENABLED, 'true')
        }
        if (isEarlyFlakeDetectionFaulty) {
          this.testSessionSpan.setTag(TEST_EARLY_FLAKE_ABORT_REASON, 'faulty')
        }
        if (isTestManagementTestsEnabled) {
          this.testSessionSpan.setTag(TEST_MANAGEMENT_ENABLED, 'true')
        }

        this.testModuleSpan.finish()
        this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'module')
        this.testSessionSpan.finish()
        this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'session', {
          hasFailedTestReplay: this.libraryConfig?.isDiEnabled || undefined,
        })
        finishAllTraceSpans(this.testSessionSpan)

        this.telemetry.count(TELEMETRY_TEST_SESSION, {
          provider: this.ciProviderName,
          autoInjected: !!this._tracerConfig.testOptimization.DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER,
        })

        appClosingTelemetry()
        this.tracer._exporter.flush(() => {
          if (onDone) {
            onDone()
          }
        })
      }

      if (this.pendingTestSuiteFinishes.size > 0) {
        Promise.all(this.pendingTestSuiteFinishes).then(finishSession)
      } else {
        finishSession()
      }
    })

    // Test suites can be run in a different process from jest's main one.
    // This subscriber changes the configuration objects from jest to inject the trace id
    // of the test session to the processes that run the test suites, and other data.
    this.addSub('ci:jest:session:configuration', configs => {
      for (const config of configs) {
        config._ddTestSessionId = this.testSessionSpan.context().toTraceId()
        config._ddTestModuleId = this.testModuleSpan.context().toSpanId()
        config._ddTestCommand = this.command
        config._ddRequestErrorTags = this.getSessionRequestErrorTags()
        config._ddItrCorrelationId = this.itrCorrelationId
        config._ddIsEarlyFlakeDetectionEnabled = !!this.libraryConfig?.isEarlyFlakeDetectionEnabled
        config._ddEarlyFlakeDetectionRetryPolicy = this.libraryConfig?.earlyFlakeDetectionRetryPolicy
        config._ddRepositoryRoot = this.repositoryRoot
        config._ddIsFlakyTestRetriesEnabled = this.libraryConfig?.isFlakyTestRetriesEnabled ?? false
        config._ddIsTestManagementTestsEnabled = this.libraryConfig?.isTestManagementEnabled ?? false
        config._ddTestManagementAttemptToFixRetries = this.libraryConfig?.testManagementAttemptToFixRetries ?? 0
        config._ddFlakyTestRetriesCount = this.libraryConfig?.flakyTestRetriesCount
        config._ddIsDynamicAtrEnabled = this.libraryConfig?.isDynamicAtrEnabled ?? false
        config._ddDynamicAtrBuckets = this.libraryConfig?.dynamicAtrBuckets
        config._ddIsDiEnabled = this.libraryConfig?.isDiEnabled ?? false
        config._ddIsKnownTestsEnabled = this.libraryConfig?.isKnownTestsEnabled ?? false
        config._ddIsImpactedTestsEnabled = this.libraryConfig?.isImpactedTestsEnabled ?? false
        config._ddItrSkippingEnabledTags = this.getSessionItrSkippingEnabledTags()
      }
    })

    this.addSub('ci:jest:test-suite:start', ({
      testSuite,
      testSourceFile,
      testEnvironmentOptions,
      frameworkVersion,
      displayName,
      testSuiteAbsolutePath,
    }) => {
      const {
        _ddTestSessionId: testSessionId,
        _ddTestCommand: testCommand,
        _ddTestModuleId: testModuleId,
        _ddRequestErrorTags: requestErrorTags,
        _ddItrCorrelationId: itrCorrelationId,
        _ddForcedToRun,
        _ddUnskippable,
        _ddTestCodeCoverageEnabled,
        _ddLineCoverageEnabled,
        _ddItrSkippingEnabledTags: itrSkippingEnabledTags,
        _ddRepositoryRoot: repositoryRoot,
      } = testEnvironmentOptions

      // Jest compiles the repository's modules itself: the instrumentation hands each one to the collector.
      if (_ddLineCoverageEnabled) {
        this.#lineCoverage ??= require('../../dd-trace/src/ci-visibility/line-coverage')
        this.#lineCoverage.enable({ root: repositoryRoot || process.cwd(), patchModuleLoader: false })
      }

      const carrier = /** @type {Record<string, unknown>} */ ({})
      writeDatadogTraceId(carrier, testSessionId)
      writeDatadogParentId(carrier, testModuleId)
      const testSessionSpanContext = this.tracer.extract('text_map', carrier)

      const testSuiteMetadata = {
        ...getTestSuiteCommonTags(testCommand, frameworkVersion, testSuite, 'jest'),
        ...requestErrorTags,
        ...itrSkippingEnabledTags,
      }

      if (_ddUnskippable) {
        const unskippableSuites = this.getUnskippableSuites(_ddUnskippable)
        if (unskippableSuites[testSuite]) {
          this.telemetry.count(TELEMETRY_ITR_UNSKIPPABLE, { testLevel: 'suite' })
          testSuiteMetadata[TEST_ITR_UNSKIPPABLE] = 'true'
        }
        if (_ddForcedToRun) {
          const forcedToRunSuites = this.getForcedToRunSuites(_ddForcedToRun)
          if (forcedToRunSuites[testSuite]) {
            this.telemetry.count(TELEMETRY_ITR_FORCED_TO_RUN, { testLevel: 'suite' })
            testSuiteMetadata[TEST_ITR_FORCED_RUN] = 'true'
          }
        }
      }
      if (itrCorrelationId) {
        testSuiteMetadata[ITR_CORRELATION_ID] = itrCorrelationId
      }
      if (displayName) {
        testSuiteMetadata[JEST_DISPLAY_NAME] = displayName
      }
      if (testSourceFile) {
        testSuiteMetadata[TEST_SOURCE_FILE] = testSourceFile
        // Test suite is the whole test file, so we can use the first line as the start
        testSuiteMetadata[TEST_SOURCE_START] = 1
      }

      const codeOwners = this.getCodeOwners(testSuiteMetadata)
      if (codeOwners) {
        testSuiteMetadata[TEST_CODE_OWNERS] = codeOwners
      }

      this.testSuiteSpan = this.tracer.startSpan('jest.test_suite', {
        childOf: testSessionSpanContext,
        tags: {
          [COMPONENT]: this.constructor.id,
          ...this.testEnvironmentMetadata,
          ...testSuiteMetadata,
        },
        integrationName: this.constructor.id,
      })
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'suite')
      if (_ddTestCodeCoverageEnabled) {
        this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_STARTED, 'suite', { library: 'istanbul' })
      }
      this.testSuiteSpanPerTestSuiteAbsolutePath.set(testSuiteAbsolutePath, this.testSuiteSpan)
    })

    this.addSub('ci:jest:worker-report:coverage', data => {
      const formattedCoverages = decodeCoverageFiles(JSON.parse(data)).map(coverage => {
        const formattedCoverage = { sessionId: id(coverage.sessionId), files: coverage.files }
        // Line coverage records have a test id, or none and a `shared` part instead of a suite id.
        if (coverage.suiteId) formattedCoverage.suiteId = id(coverage.suiteId)
        if (coverage.testId) formattedCoverage.testId = id(coverage.testId)
        if (coverage.shared) formattedCoverage.shared = coverage.shared
        if (coverage.parser) formattedCoverage.parser = coverage.parser
        return formattedCoverage
      })
      for (const formattedCoverage of formattedCoverages) {
        this.tracer._exporter.exportCoverage(formattedCoverage)
      }
    })

    this.addSub('ci:jest:test-suite:finish', ({
      status,
      errorMessage,
      error,
      testSuiteAbsolutePath,
      waitForFinish,
      onDone,
    }) => {
      const testSuiteSpan = this.testSuiteSpanPerTestSuiteAbsolutePath.get(testSuiteAbsolutePath)
      if (!testSuiteSpan) {
        log.warn('"ci:jest:test-suite:finish": no span found for test suite absolute path %s', testSuiteAbsolutePath)
        onDone?.()
        return
      }
      // Before the next test file in this process starts: what ran since belongs to that file.
      if (this.#lineCoverage?.isActive()) this.#exportSharedLineCoverage(testSuiteSpan)
      testSuiteSpan.setTag(TEST_STATUS, status)
      if (error) {
        testSuiteSpan.setTag('error', error)
        testSuiteSpan.setTag(TEST_STATUS, 'fail')
      } else if (errorMessage) {
        testSuiteSpan.setTag('error', new Error(errorMessage))
        testSuiteSpan.setTag(TEST_STATUS, 'fail')
      }
      let resolvePendingFinish
      const pendingFinish = new Promise(resolve => {
        resolvePendingFinish = resolve
      })
      this.pendingTestSuiteFinishes.add(pendingFinish)

      const finish = () => {
        testSuiteSpan.finish()
        this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'suite')
        // Suites potentially run in a different process than the session,
        // so calling finishAllTraceSpans on the session span is not enough
        finishAllTraceSpans(testSuiteSpan)
        // Flushing within jest workers is cheap, as it's just interprocess communication
        // We do not want to flush after every suite if jest is running tests serially,
        // as every flush is an HTTP request.
        if (isJestWorker) {
          this.tracer._exporter.flush()
        }
        this.removeAllDiProbes()
        this.testSuiteSpanPerTestSuiteAbsolutePath.delete(testSuiteAbsolutePath)
        this.pendingTestSuiteFinishes.delete(pendingFinish)
        resolvePendingFinish()
        if (onDone) {
          onDone()
        }
      }

      if (waitForFinish) {
        // Give late async work time to run before Jest restarts a worker because of workerIdleMemoryLimit.
        realSetTimeout(finish)
      } else {
        process.nextTick(finish)
      }
    })

    this.addSub('ci:jest:test-suite:error', ({ error, errorMessage, testSuiteAbsolutePath }) => {
      const runningTestSuiteSpan = this.testSuiteSpanPerTestSuiteAbsolutePath.get(testSuiteAbsolutePath)
      if (!runningTestSuiteSpan) {
        log.warn('"ci:jest:test-suite:error": no span found for test suite absolute path %s', testSuiteAbsolutePath)
        return
      }
      if (error) {
        runningTestSuiteSpan.setTag('error', error)
      } else if (errorMessage) {
        runningTestSuiteSpan.setTag('error', new Error(errorMessage))
      }
    })

    /**
     * This can't use `this.libraryConfig` like `ci:mocha:test-suite:code-coverage`
     * because this subscription happens in a different process from the one
     * fetching the ITR config.
     */
    this.addSub('ci:jest:test-suite:code-coverage', ({ coverageFiles, testSuite, mockedFiles }) => {
      if (!coverageFiles.length) {
        this.telemetry.count(TELEMETRY_CODE_COVERAGE_EMPTY)
      }
      const files = [...coverageFiles, ...mockedFiles, testSuite]

      const { _traceId, _spanId } = this.testSuiteSpan.context()
      const formattedCoverage = {
        sessionId: _traceId,
        suiteId: _spanId,
        files,
      }

      this.tracer._exporter.exportCoverage(formattedCoverage)
      this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_FINISHED, 'suite', { library: 'istanbul' })
      this.telemetry.distribution(TELEMETRY_CODE_COVERAGE_NUM_FILES, {}, files.length)
    })

    this.addSub('ci:jest:suite-setup:start', ({ describeBlock }) => {
      if (this.#lineCoverage?.isActive()) this.#lineCoverage.startSuiteSetup(describeBlock)
    })

    this.addSub('ci:jest:suite-setup:finish', () => {
      if (this.#lineCoverage?.isActive()) this.#lineCoverage.finishSuiteSetup()
    })

    this.addBind('ci:jest:test:start', (ctx) => {
      const store = storage('legacy').getStore()
      const span = this.startTestSpan(ctx)
      const test = this.#lineCoverage?.isActive()
        ? {
            coverage: this.#lineCoverage.startTest(span),
            describeBlock: ctx.describeBlock,
            suiteId: this.testSuiteSpanPerTestSuiteAbsolutePath.get(ctx.testSuiteAbsolutePath)?.context()._spanId,
          }
        : undefined
      if (test) {
        this.#lineCoverageTests.set(span, test)
        this.#openLineCoverageTests.add(test)
      }

      ctx.parentStore = store
      ctx.currentStore = { ...store, span }

      this.activeTestSpan = span

      return ctx.currentStore
    })

    this.addBind('ci:jest:test:fn', (ctx) => {
      return ctx.currentStore
    })

    this.addBind('ci:jest:test-suite:hook:fn', (ctx) => {
      const testSuiteSpan = this.testSuiteSpanPerTestSuiteAbsolutePath.get(ctx.testSuiteAbsolutePath)
      const store = { ...storage('legacy').getStore(), span: testSuiteSpan }
      return this.#lineCoverage?.isActive() ? this.#lineCoverage.suiteSetupStore(store) : store
    })

    this.addSub('ci:jest:test:finish', ({
      span,
      status,
      testStartLine,
      attemptToFixPassed,
      failedAllTests,
      attemptToFixFailed,
      isAtrRetry,
      finalStatus,
      deferredFinish,
      earlyFlakeAbortReason,
      promises,
    }) => {
      if (this.#lineCoverage?.isActive()) this.#exportLineCoverage(span)
      span.setTag(TEST_STATUS, status)
      if (finalStatus) {
        span.setTag(TEST_FINAL_STATUS, finalStatus)
      }
      if (testStartLine) {
        span.setTag(TEST_SOURCE_START, testStartLine)
      }
      if (attemptToFixPassed) {
        span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'true')
      } else if (attemptToFixFailed) {
        span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'false')
      }
      if (failedAllTests) {
        span.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
      }
      if (isAtrRetry) {
        span.setTag(TEST_IS_RETRY, 'true')
        span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.atr)
      }
      if (earlyFlakeAbortReason) {
        span.setTag(TEST_EARLY_FLAKE_ABORT_REASON, earlyFlakeAbortReason)
      }

      this.telemetry.ciVisEvent(
        TELEMETRY_EVENT_FINISHED,
        'test',
        this.getTestTelemetryTags(span)
      )

      if (deferredFinish) {
        // Native describe retries can stop after later process errors or hooks.
        // Delay publication, not the execution's monotonic end time or child cleanup.
        const finishTime = span._getTime()
        finishAllTraceSpans(span)
        this.activeTestSpan = null
        deferredFinish.finish = finalStatus => {
          if (finalStatus) span.setTag(TEST_FINAL_STATUS, finalStatus)
          span.finish(finishTime)
          if (finalStatus) this.cancelDiBreakpointHitWait()
        }
        return
      }

      const finish = () => {
        span.finish()
        finishAllTraceSpans(span)
        this.activeTestSpan = null
      }

      if (finalStatus) {
        if (promises?.hitBreakpointPromise) {
          finish()
          this.cancelDiBreakpointHitWait()
          return
        }
        if (promises && this.diBreakpointHitPromise) {
          promises.hitBreakpointPromise = this.waitForPreparedDiBreakpointHit().then(finish)
          return
        }
        finish()
        this.cancelDiBreakpointHitWait()
        return
      }
      finish()
      if (status === 'fail' && promises?.hitBreakpointPromise) {
        this.prepareDiBreakpointHitWait()
      }
    })

    this.addSub('ci:jest:test:err', ({ span, error, shouldSetProbe, shouldWaitForHitProbe, promises }) => {
      if (error && span) {
        span.setTag(TEST_STATUS, 'fail')
        span.setTag('error', getFormattedError(error, this.repositoryRoot))
        if (shouldSetProbe) {
          const probeInformation = this.addDiProbe(error)
          if (probeInformation) {
            const { setProbePromise } = probeInformation
            this.prepareDiBreakpointHitWait()
            promises.isProbeReady = this.waitForDiOperation(setProbePromise)
          }
        } else if (shouldWaitForHitProbe && this.di) {
          promises.hitBreakpointPromise = this.waitForDiBreakpointHits()
        }
      }
    })

    this.addSub('ci:jest:test:skip', ({
      test,
      isDisabled,
    }) => {
      const span = this.startTestSpan(test)
      span.setTag(TEST_STATUS, 'skip')
      span.setTag(TEST_FINAL_STATUS, 'skip')
      if (isDisabled) {
        span.setTag(TEST_MANAGEMENT_IS_DISABLED, 'true')
      }

      this.telemetry.ciVisEvent(
        TELEMETRY_EVENT_FINISHED,
        'test',
        this.getTestTelemetryTags(span)
      )

      span.finish()
    })

    this.addSub('ci:jest:coverage-report', ({ rootDir, onDone }) => {
      if (!this.libraryConfig?.isCoverageReportUploadEnabled) {
        onDone()
        return
      }
      this.uploadCoverageReports({
        rootDir,
        testEnvironmentMetadata: this.testEnvironmentMetadata,
        onDone,
      })
    })
  }

  startTestSpan (test) {
    const {
      suite,
      name,
      displayName,
      testParameters,
      frameworkVersion,
      testStartLine,
      testSourceFile,
      isNew,
      isEfdRetry,
      isAttemptToFix,
      isAttemptToFixRetry,
      isJestRetry,
      isDisabled,
      isQuarantined,
      isModified,
      hasDynamicName,
      mustFail,
      noAutoRetry,
      assignedManagementProperties,
      testSuiteAbsolutePath,
    } = test

    const extraTags = {
      [JEST_TEST_RUNNER]: 'jest-circus',
      [TEST_PARAMETERS]: testParameters,
      [TEST_FRAMEWORK_VERSION]: frameworkVersion,
    }
    if (mustFail) extraTags[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] = 'true'
    if (noAutoRetry) extraTags[TEST_MANAGEMENT_NO_AUTO_RETRY] = 'true'
    if (testStartLine) {
      extraTags[TEST_SOURCE_START] = testStartLine
    }
    // If for whatever we don't have the source file, we'll fall back to the suite name
    extraTags[TEST_SOURCE_FILE] = testSourceFile || suite

    if (displayName) {
      extraTags[JEST_DISPLAY_NAME] = displayName
    }

    if (assignedManagementProperties?.isAttemptToFix ?? isAttemptToFix) {
      extraTags[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] = 'true'
    }

    if (isAttemptToFixRetry) {
      extraTags[TEST_IS_RETRY] = 'true'
      extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.atf
    } else if (isEfdRetry) {
      extraTags[TEST_IS_RETRY] = 'true'
      extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.efd
    } else if (isJestRetry) {
      extraTags[TEST_IS_RETRY] = 'true'
      extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.ext
    }

    if (assignedManagementProperties?.isDisabled ?? isDisabled) {
      extraTags[TEST_MANAGEMENT_IS_DISABLED] = 'true'
    }

    if (assignedManagementProperties?.isQuarantined ?? isQuarantined) {
      extraTags[TEST_MANAGEMENT_IS_QUARANTINED] = 'true'
    }

    if (isModified) {
      extraTags[TEST_IS_MODIFIED] = 'true'
    }

    if (isNew) {
      extraTags[TEST_IS_NEW] = 'true'
    }

    if (hasDynamicName) {
      extraTags[TEST_HAS_DYNAMIC_NAME] = 'true'
    }
    const testSuiteSpan = this.testSuiteSpanPerTestSuiteAbsolutePath.get(testSuiteAbsolutePath) || this.testSuiteSpan
    const skippingEnabled = testSuiteSpan?.context()?.getTag?.(TEST_ITR_SKIPPING_ENABLED)
    if (skippingEnabled !== undefined) {
      extraTags[TEST_ITR_SKIPPING_ENABLED] = skippingEnabled
    }

    return super.startTestSpan(name, suite, testSuiteSpan, extraTags)
  }
}

module.exports = JestPlugin
