'use strict'

const { storage } = require('../../datadog-core')
const { writeDatadogParentId, writeDatadogTraceId } = require('../../dd-trace/src/carrier')
const { discoverCoverageReports } = require('../../dd-trace/src/ci-visibility/coverage-report-discovery')
const {
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_EVENT_FINISHED,
  TELEMETRY_TEST_SESSION,
  TELEMETRY_CODE_COVERAGE_STARTED,
  TELEMETRY_CODE_COVERAGE_FINISHED,
  TELEMETRY_CODE_COVERAGE_EMPTY,
  TELEMETRY_CODE_COVERAGE_NUM_FILES,
  TELEMETRY_ITR_UNSKIPPABLE,
  TELEMETRY_ITR_FORCED_TO_RUN,
} = require('../../dd-trace/src/ci-visibility/telemetry')
const { COMPONENT } = require('../../dd-trace/src/constants')
const CiPlugin = require('../../dd-trace/src/plugins/ci_plugin')
const {
  DD_CAPABILITIES_AUTO_TEST_RETRIES,
  DD_CAPABILITIES_EARLY_FLAKE_DETECTION,
  DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX,
  DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE,
  DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_FAILURE_SUPPRESSION_REASON,
  TEST_IS_MODIFIED,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_FINAL_STATUS,
  TEST_SOURCE_FILE,
  TEST_SOURCE_START,
  TEST_TYPE,
  TEST_BROWSER_DRIVER,
  TEST_BROWSER_NAME,
  TEST_PARAMETERS,
  TEST_COMMAND,
  TEST_SESSION_NAME,
  TEST_LEVELS_METADATA,
  TEST_STATUS,
  TEST_SKIP_REASON,
  TEST_CODE_OWNERS,
  TEST_IS_RETRY,
  TEST_RETRY_REASON,
  TEST_RETRY_REASON_TYPES,
  TEST_IS_NEW,
  TEST_HAS_DYNAMIC_NAME,
  ITR_CORRELATION_ID,
  TEST_ITR_UNSKIPPABLE,
  TEST_ITR_FORCED_RUN,
  getLibraryCapabilitiesTags: getDefaultLibraryCapabilitiesTags,
  getTestSuiteCommonTags,
  getTestSessionName,
  getTestLevelsMetadataTags,
  getTestSuitePath,
  finishAllTraceSpans,
  addIntelligentTestRunnerSpanTags,
  setExpectedEmptyTestSessionTags,
} = require('../../dd-trace/src/plugins/util/test')
const { DD_MAJOR } = require('../../../version')

/**
 * Sets browser-mode tags on test and test-suite spans when running in Rstest browser mode.
 *
 * @param {Record<string, unknown>} tags
 * @param {{
 *   browserDriver?: string,
 *   browserName?: string,
 *   browserProjectName?: string,
 *   isBrowserMode?: boolean,
 * }} browserContext
 * @param {boolean} includeParameters
 */
function setBrowserTags (tags, browserContext, includeParameters) {
  if (!browserContext?.isBrowserMode) return

  tags[TEST_TYPE] = 'browser'
  if (browserContext.browserDriver) {
    tags[TEST_BROWSER_DRIVER] = browserContext.browserDriver
  }
  if (browserContext.browserName) {
    tags[TEST_BROWSER_NAME] = browserContext.browserName
  }
  if (includeParameters) {
    const metadata = {}
    if (browserContext.browserName) {
      metadata.browser = browserContext.browserName
    }
    if (browserContext.browserProjectName) {
      metadata.project = browserContext.browserProjectName
    }
    if (metadata.browser || metadata.project) {
      tags[TEST_PARAMETERS] = JSON.stringify({ metadata })
    }
  }
}

class RstestPlugin extends CiPlugin {
  static id = 'rstest'

  constructor (tracer, tracerConfig) {
    super(tracer, tracerConfig)

    this.testFinishTimes = new WeakMap()

    this.addSub('ci:rstest:session:configuration', ({
      testSessionSpan: eventSessionSpan,
      testModuleSpan: eventModuleSpan,
      checkoutContext,
      onDone,
    }) => {
      const testSessionSpan = eventSessionSpan || this.testSessionSpan
      const testModuleSpan = eventModuleSpan || this.testModuleSpan
      const testSessionSpanContext = testSessionSpan?.context()
      const testModuleSpanContext = testModuleSpan?.context()
      onDone({
        testSessionId: testSessionSpanContext?.toTraceId(),
        testModuleId: testModuleSpanContext?.toSpanId(),
        testSessionSpan,
        testModuleSpan,
        testCommand: this.command,
        repositoryRoot: checkoutContext?.repositoryRoot || this.repositoryRoot,
        codeOwnersEntries: checkoutContext ? checkoutContext.codeOwnersEntries : this.codeOwnersEntries,
        checkoutContext,
      })
    })

    this.addBind('ci:rstest:test-suite:start', (ctx) => {
      const {
        codeOwnersEntries,
        repositoryRoot,
        checkoutContext,
        testSessionSpan: eventSessionSpan,
        testModuleSpan: eventModuleSpan,
        requestErrorTags,
        testSuiteAbsolutePath,
        frameworkVersion,
        disableTestImpactAnalysis,
        isBrowserOnlyRun,
        isBrowserMode,
        browserDriver,
        browserName,
        browserProjectName,
        isCodeCoverageEnabled,
        coverageLibrary,
        itrCorrelationId,
        isUnskippable,
        isForcedToRun,
        startTime,
      } = ctx

      const testCommand = ctx.testCommand || this.command || 'rstest run'
      const { testSessionId, testModuleId } = ctx
      const effectiveRepositoryRoot = checkoutContext?.repositoryRoot || repositoryRoot || this.repositoryRoot
      const effectiveCodeOwnersEntries = checkoutContext
        ? checkoutContext.codeOwnersEntries
        : (codeOwnersEntries === undefined ? this.codeOwnersEntries : codeOwnersEntries)
      const effectiveTestEnvMetadata = checkoutContext?.testEnvironmentMetadata || this.testEnvironmentMetadata
      const effectiveFrameworkVersion = frameworkVersion || this.frameworkVersion
      const effectiveSessionSpan = eventSessionSpan || this.testSessionSpan
      const effectiveModuleSpan = eventModuleSpan || this.testModuleSpan

      if (!checkoutContext) {
        this._setRepositoryRoot(repositoryRoot, codeOwnersEntries)
        this.command = testCommand
        this.frameworkVersion = effectiveFrameworkVersion
      }

      let testSessionSpanContext
      if (testSessionId && testModuleId) {
        const carrier = /** @type {Record<string, unknown>} */ ({})
        writeDatadogTraceId(carrier, testSessionId)
        writeDatadogParentId(carrier, testModuleId)
        testSessionSpanContext = this.tracer.extract('text_map', carrier)
      }

      const trimmedCommand = DD_MAJOR < 6 ? testCommand : 'rstest run'
      const testSessionName = getTestSessionName(this.config, trimmedCommand, effectiveTestEnvMetadata)
      if (this.tracer._exporter?.addMetadataTags) {
        const libraryCapabilitiesTags = this.getLibraryCapabilitiesTags(effectiveFrameworkVersion, {
          disableTestImpactAnalysis,
          isBrowserOnlyRun,
        })
        const metadataSessionId = testSessionId || effectiveSessionSpan?.context?.()?.toTraceId?.()
        this.tracer._exporter.addMetadataTags({
          [TEST_LEVELS_METADATA]: {
            [TEST_COMMAND]: testCommand,
            [TEST_SESSION_NAME]: testSessionName,
            ...getTestLevelsMetadataTags(effectiveTestEnvMetadata),
          },
          test: libraryCapabilitiesTags,
        }, metadataSessionId)
      }

      const testSuite = getTestSuitePath(testSuiteAbsolutePath, effectiveRepositoryRoot)
      const testSuiteMetadata = {
        ...getTestSuiteCommonTags(
          testCommand,
          effectiveFrameworkVersion,
          testSuite,
          'rstest'
        ),
        ...requestErrorTags,
        ...(checkoutContext ? { [TEST_SESSION_NAME]: testSessionName } : undefined),
        [TEST_SOURCE_FILE]: testSuite,
        [TEST_SOURCE_START]: 1,
      }
      if (itrCorrelationId) {
        testSuiteMetadata[ITR_CORRELATION_ID] = itrCorrelationId
      }
      if (isUnskippable) {
        testSuiteMetadata[TEST_ITR_UNSKIPPABLE] = 'true'
        this.telemetry.count(TELEMETRY_ITR_UNSKIPPABLE, { testLevel: 'suite' })
      }
      if (isForcedToRun) {
        testSuiteMetadata[TEST_ITR_FORCED_RUN] = 'true'
        this.telemetry.count(TELEMETRY_ITR_FORCED_TO_RUN, { testLevel: 'suite' })
      }
      if (isCodeCoverageEnabled) {
        this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_STARTED, 'suite', { library: coverageLibrary })
      }
      setBrowserTags(testSuiteMetadata, {
        browserDriver,
        browserName,
        browserProjectName,
        isBrowserMode,
      }, false)

      const codeOwners = this.getCodeOwners(testSuiteMetadata, effectiveCodeOwnersEntries)
      if (codeOwners) {
        testSuiteMetadata[TEST_CODE_OWNERS] = codeOwners
      }

      const spanOptions = {
        childOf: testSessionSpanContext || effectiveModuleSpan || effectiveSessionSpan,
        tags: {
          [COMPONENT]: this.constructor.id,
          ...effectiveTestEnvMetadata,
          ...testSuiteMetadata,
        },
      }
      if (startTime !== undefined) {
        spanOptions.startTime = startTime
      }

      const testSuiteSpan = this.tracer.startSpan('rstest.test_suite', spanOptions)
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'suite')
      const store = storage('legacy').getStore()
      ctx.parentStore = store
      ctx.currentStore = {
        ...store,
        testSuiteSpan,
        testSessionSpan: effectiveSessionSpan,
        repositoryRoot: effectiveRepositoryRoot,
        codeOwnersEntries: effectiveCodeOwnersEntries,
        testEnvironmentMetadata: effectiveTestEnvMetadata,
        frameworkVersion: effectiveFrameworkVersion,
      }
      this.testSuiteSpan = testSuiteSpan

      return ctx.currentStore
    })

    this.addBind('ci:rstest:test-suite:error', (ctx) => {
      const { error } = ctx
      const testSuiteSpan = ctx.currentStore?.testSuiteSpan

      if (testSuiteSpan && error) {
        testSuiteSpan.setTag('error', error)
        testSuiteSpan.setTag(TEST_STATUS, 'fail')

        ctx.parentStore = ctx.currentStore
        ctx.currentStore = { ...ctx.currentStore, testSuiteSpan }
      }

      return ctx.currentStore
    })

    this.addSub('ci:rstest:test-suite:finish', ({
      testSuiteSpan,
      status,
      coverageFiles,
      coverageLibrary,
      testSuiteAbsolutePath,
      repositoryRoot,
      finishTime,
      deferFlush,
      onDone,
    }) => {
      if (testSuiteSpan) {
        testSuiteSpan.setTag(TEST_STATUS, status)
        if (coverageFiles) {
          if (!coverageFiles.length) {
            this.telemetry.count(TELEMETRY_CODE_COVERAGE_EMPTY)
          }
          const files = new Set(coverageFiles)
          if (testSuiteAbsolutePath) {
            files.add(testSuiteAbsolutePath)
          }
          const effectiveRepositoryRoot = repositoryRoot || this.repositoryRoot
          const relativeFiles = [...files].map(filename => getTestSuitePath(filename, effectiveRepositoryRoot))
          const { _traceId, _spanId } = testSuiteSpan.context()
          this.tracer._exporter.exportCoverage({
            sessionId: _traceId,
            suiteId: _spanId,
            files: relativeFiles,
          })
          this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_FINISHED, 'suite', { library: coverageLibrary })
          this.telemetry.distribution(TELEMETRY_CODE_COVERAGE_NUM_FILES, {}, relativeFiles.length)
        }
        testSuiteSpan.finish(finishTime)
        finishAllTraceSpans(testSuiteSpan)
      }
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'suite')
      if (deferFlush) {
        if (onDone) onDone()
        return
      }
      this.tracer._exporter.flush(onDone)
    })

    this.addBind('ci:rstest:test:start', (ctx) => {
      const {
        testName,
        testSuiteAbsolutePath,
        isRetry,
        isNew,
        hasDynamicName,
        isAttemptToFix,
        isQuarantined,
        isDisabled,
        annotations,
        isRetryReasonEfd,
        isRetryReasonAttemptToFix,
        isRetryReasonAtr,
        isModified,
        requestErrorTags,
        isBrowserMode,
        browserDriver,
        browserName,
        browserProjectName,
        testStartLine,
        startTime,
      } = ctx

      const store = ctx.currentStore || storage('legacy').getStore()
      const testSuiteSpan = store?.testSuiteSpan || this.testSuiteSpan
      const effectiveRepositoryRoot = store?.repositoryRoot || this.repositoryRoot
      const testSuite = getTestSuitePath(testSuiteAbsolutePath, effectiveRepositoryRoot)

      const extraTags = {
        ...requestErrorTags,
        [TEST_SOURCE_FILE]: testSuite,
        [TEST_SOURCE_START]: testStartLine || 1,
      }
      if (isRetry) {
        extraTags[TEST_IS_RETRY] = 'true'
        if (isRetryReasonAttemptToFix) {
          extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.atf
        } else if (isRetryReasonEfd) {
          extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.efd
        } else if (isRetryReasonAtr) {
          extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.atr
        } else {
          extraTags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES.ext
        }
      }
      if (isNew) {
        extraTags[TEST_IS_NEW] = 'true'
      }
      if (hasDynamicName) {
        extraTags[TEST_HAS_DYNAMIC_NAME] = 'true'
      }
      if (annotations?.mustFail) {
        extraTags[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] = 'true'
      }
      if (annotations?.noAutoRetry) {
        extraTags[TEST_MANAGEMENT_NO_AUTO_RETRY] = 'true'
      }
      if (isAttemptToFix) {
        extraTags[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] = 'true'
      }
      if (isQuarantined) {
        extraTags[TEST_MANAGEMENT_IS_QUARANTINED] = 'true'
      }
      if (isDisabled) {
        extraTags[TEST_MANAGEMENT_IS_DISABLED] = 'true'
      }
      if (isModified) {
        extraTags[TEST_IS_MODIFIED] = 'true'
      }
      setBrowserTags(extraTags, {
        browserDriver,
        browserName,
        browserProjectName,
        isBrowserMode,
      }, true)

      const span = this.startTestSpan(
        testName,
        testSuite,
        testSuiteSpan,
        extraTags,
        undefined,
        startTime,
        {
          testEnvironmentMetadata: store?.testEnvironmentMetadata || this.testEnvironmentMetadata,
          codeOwnersEntries: store && 'codeOwnersEntries' in store ? store.codeOwnersEntries : this.codeOwnersEntries,
          testSessionSpan: store?.testSessionSpan || this.testSessionSpan,
          frameworkVersion: store?.frameworkVersion || this.frameworkVersion,
        }
      )

      ctx.parentStore = store
      ctx.currentStore = { ...store, span }
      return ctx.currentStore
    })

    this.addSub('ci:rstest:test:finish-time', ({ span, finishTime }) => {
      if (span && finishTime !== undefined) {
        this.testFinishTimes.set(span, finishTime)
      }
    })

    this.addSub('ci:rstest:test:pass', ({
      span,
      efdAbortReason,
      attemptToFixPassed,
      finalStatus,
      finishTime,
    }) => {
      if (!span) return
      span.setTag(TEST_STATUS, 'pass')
      if (efdAbortReason) {
        span.setTag(TEST_EARLY_FLAKE_ABORT_REASON, efdAbortReason)
      }
      if (attemptToFixPassed !== undefined) {
        span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, attemptToFixPassed ? 'true' : 'false')
      }
      if (finalStatus) {
        span.setTag(TEST_FINAL_STATUS, finalStatus)
      }
      const effectiveFinishTime = finishTime ?? this.testFinishTimes.get(span)
      span.finish(effectiveFinishTime)
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'test')
    })

    this.addSub('ci:rstest:test:skip', ({
      span,
      skipReason,
      finalStatus,
      finishTime,
    }) => {
      if (!span) return
      span.setTag(TEST_STATUS, 'skip')
      if (skipReason) {
        span.setTag(TEST_SKIP_REASON, skipReason)
      }
      if (finalStatus) {
        span.setTag(TEST_FINAL_STATUS, finalStatus)
      }
      const effectiveFinishTime = finishTime ?? this.testFinishTimes.get(span)
      span.finish(effectiveFinishTime)
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'test')
    })

    this.addSub('ci:rstest:test:error', ({
      span,
      error,
      efdAbortReason,
      hasFailedAllRetries,
      attemptToFixPassed,
      failureSuppressionReason,
      finalStatus,
      finishTime,
    }) => {
      if (!span) return
      span.setTag(TEST_STATUS, 'fail')
      if (error) {
        span.setTag('error', error)
      }
      if (efdAbortReason) {
        span.setTag(TEST_EARLY_FLAKE_ABORT_REASON, efdAbortReason)
      }
      if (hasFailedAllRetries) {
        span.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
      }
      if (attemptToFixPassed !== undefined) {
        span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, attemptToFixPassed ? 'true' : 'false')
      }
      if (failureSuppressionReason) {
        span.setTag(TEST_FAILURE_SUPPRESSION_REASON, failureSuppressionReason)
      }
      if (finalStatus) {
        span.setTag(TEST_FINAL_STATUS, finalStatus)
      }
      const effectiveFinishTime = finishTime ?? this.testFinishTimes.get(span)
      span.finish(effectiveFinishTime)
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'test')
    })

    this.addSub('ci:rstest:session:finish', ({
      testSessionSpan: eventSessionSpan,
      testModuleSpan: eventModuleSpan,
      status,
      error,
      testCodeCoverageLinesTotal,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty,
      isTestManagementTestsEnabled,
      isCodeCoverageEnabled,
      isSuitesSkippingEnabled,
      isSuitesSkipped,
      numSkippedSuites,
      hasUnskippableSuites,
      hasForcedToRunSuites,
      requestErrorTags,
      testSessionEmptyReason,
      onDone,
    }) => {
      const testSessionSpan = eventSessionSpan || this.testSessionSpan
      const testModuleSpan = eventModuleSpan || this.testModuleSpan
      if (requestErrorTags) {
        for (const [tag, value] of Object.entries(requestErrorTags)) {
          testSessionSpan.setTag(tag, value)
          testModuleSpan.setTag(tag, value)
        }
      }
      testSessionSpan.setTag(TEST_STATUS, status)
      testModuleSpan.setTag(TEST_STATUS, status)
      if (testSessionEmptyReason) {
        setExpectedEmptyTestSessionTags(
          testSessionSpan,
          testModuleSpan,
          testSessionEmptyReason
        )
      }
      if (error) {
        testModuleSpan.setTag('error', error)
        testSessionSpan.setTag('error', error)
      }
      addIntelligentTestRunnerSpanTags(
        testSessionSpan,
        testModuleSpan,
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
      if (isEarlyFlakeDetectionEnabled) {
        testSessionSpan.setTag(TEST_EARLY_FLAKE_ENABLED, 'true')
      }
      if (isEarlyFlakeDetectionFaulty) {
        testSessionSpan.setTag(TEST_EARLY_FLAKE_ABORT_REASON, 'faulty')
      }
      if (isTestManagementTestsEnabled) {
        testSessionSpan.setTag(TEST_MANAGEMENT_ENABLED, 'true')
      }
      testModuleSpan.finish()
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'module')
      testSessionSpan.finish()
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'session')
      finishAllTraceSpans(testSessionSpan)
      this.telemetry.count(TELEMETRY_TEST_SESSION, {
        provider: this.ciProviderName,
        autoInjected: !!this._tracerConfig.testOptimization.DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER,
      })
      this.tracer._exporter.flush(onDone)
    })

    this.addSub('ci:rstest:coverage-report', ({
      rootDir,
      generatedFiles,
      isCoverageReportUploadEnabled,
      testEnvironmentMetadata,
      onDone,
    }) => {
      this.handleCoverageReport(
        rootDir,
        onDone,
        generatedFiles,
        isCoverageReportUploadEnabled,
        testEnvironmentMetadata
      )
    })
  }

  /**
   * Returns Rstest library capability metadata tags.
   *
   * @param {string} frameworkVersion - The Rstest version.
   * @param {object} [ctx] - Diagnostic channel context.
   * @param {boolean} [ctx.disableTestImpactAnalysis] - Whether TIA is unsupported for this run.
   * @param {boolean} [ctx.isBrowserOnlyRun] - Whether all active projects run in browser mode.
   * @returns {Record<string, string|undefined>}
   */
  getLibraryCapabilitiesTags (frameworkVersion, ctx = {}) {
    const tags = getDefaultLibraryCapabilitiesTags(this.constructor.id, frameworkVersion, {
      omitFailedTestReplay: true,
      omitTestImpactAnalysis: ctx.disableTestImpactAnalysis || ctx.isBrowserOnlyRun,
    })
    if (ctx.isBrowserOnlyRun) {
      return {
        ...tags,
        [DD_CAPABILITIES_EARLY_FLAKE_DETECTION]: undefined,
        [DD_CAPABILITIES_AUTO_TEST_RETRIES]: undefined,
        [DD_CAPABILITIES_TEST_MANAGEMENT_QUARANTINE]: undefined,
        [DD_CAPABILITIES_TEST_MANAGEMENT_DISABLE]: undefined,
        [DD_CAPABILITIES_TEST_MANAGEMENT_ATTEMPT_TO_FIX]: undefined,
      }
    }
    return tags
  }

  /**
   * Handles the coverage report by discovering and uploading reports generated by the active run.
   *
   * @param {string} rootDir - The root directory where coverage reports are located.
   * @param {Function} [onDone] - Callback to signal completion.
   * @param {string[]} [generatedFiles] - Files written/updated during the active run.
   * @param {boolean} [isCoverageReportUploadEnabled] - Run-scoped coverage upload flag.
   * @param {Record<string, unknown>} [testEnvironmentMetadata] - Run-scoped checkout metadata.
   */
  handleCoverageReport (
    rootDir,
    onDone,
    generatedFiles,
    isCoverageReportUploadEnabled = this.libraryConfig?.isCoverageReportUploadEnabled,
    testEnvironmentMetadata = this.testEnvironmentMetadata
  ) {
    const done = onDone || (() => {})
    if (!isCoverageReportUploadEnabled) {
      done()
      return
    }
    if (!Array.isArray(generatedFiles)) {
      this.uploadCoverageReports({
        rootDir,
        testEnvironmentMetadata,
        onDone: done,
      })
      return
    }
    if (generatedFiles.length === 0 || !this.tracer._exporter?.uploadCoverageReport) {
      done()
      return
    }
    const generatedSet = new Set(generatedFiles)
    const coverageReports = discoverCoverageReports(rootDir).filter(
      report => generatedSet.has(report.filePath)
    )
    if (coverageReports.length === 0) {
      done()
      return
    }

    let reportIndex = 0
    const uploadNext = () => {
      if (reportIndex >= coverageReports.length) {
        done()
        return
      }
      const { filePath, fileDevice, fileInode, format } = coverageReports[reportIndex++]
      this.tracer._exporter.uploadCoverageReport(
        { filePath, fileDevice, fileInode, format, testEnvironmentMetadata },
        () => uploadNext()
      )
    }
    uploadNext()
  }
}

module.exports = RstestPlugin
