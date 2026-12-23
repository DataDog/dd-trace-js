'use strict'

const CiPlugin = require('../../dd-trace/src/plugins/ci_plugin')
const { storage } = require('../../datadog-core')
const { getEnvironmentVariable } = require('../../dd-trace/src/config/helper')

const {
  addIntelligentTestRunnerSpanTags,
  finishAllTraceSpans,
  getRelativeCoverageFiles,
  getTestEndLine,
  getTestSuiteCommonTags,
  getTestSuitePath,
  isModifiedTest,
  CUCUMBER_IS_PARALLEL,
  ITR_CORRELATION_ID,
  TEST_CODE_OWNERS,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_IS_MODIFIED,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_ITR_FORCED_RUN,
  TEST_ITR_UNSKIPPABLE,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_RETRY_REASON_TYPES,
  TEST_RETRY_REASON,
  TEST_SKIP_REASON,
  TEST_SOURCE_END,
  TEST_SOURCE_FILE,
  TEST_SOURCE_START,
  TEST_STATUS,
  TEST_FINAL_STATUS,
  setExpectedEmptyTestSessionTags,
} = require('../../dd-trace/src/plugins/util/test')
const { RESOURCE_NAME } = require('../../../ext/tags')
const { COMPONENT, ERROR_MESSAGE } = require('../../dd-trace/src/constants')
const {
  TELEMETRY_CODE_COVERAGE_EMPTY,
  TELEMETRY_CODE_COVERAGE_FINISHED,
  TELEMETRY_CODE_COVERAGE_NUM_FILES,
  TELEMETRY_CODE_COVERAGE_STARTED,
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_EVENT_FINISHED,
  TELEMETRY_ITR_FORCED_TO_RUN,
  TELEMETRY_ITR_UNSKIPPABLE,
  TELEMETRY_TEST_SESSION,
} = require('../../dd-trace/src/ci-visibility/telemetry')

const isCucumberWorker = !!getEnvironmentVariable('CUCUMBER_WORKER_ID')
const scenariosByFeature = new WeakMap()

/**
 * @typedef {{ location: { line: number } }} Located
 * @typedef {Located & {
 *   steps: (Located & { dataTable?: { rows: Located[] }, docString?: Located & { content: string } })[]
 * }} Steps
 * @typedef {Steps & { id: string, examples?: (Located & { tableHeader?: Located, tableBody: Located[] })[] }} Scenario
 */

/** @param {Steps} node */
function getLastStepLine (node) {
  const lastStep = node.steps.at(-1)
  if (lastStep?.dataTable?.rows.length) return lastStep.dataTable.rows.at(-1).location.line
  if (lastStep?.docString) {
    const { content, location } = lastStep.docString
    return location.line + (content ? content.split('\n').length + 1 : 1)
  }
  return lastStep?.location.line ?? node.location.line
}

/**
 * @param {{ children: { scenario?: Scenario, rule?: { children: { scenario?: Scenario }[] } }[] }} [feature]
 * @param {string} [id]
 * @returns {Scenario | undefined}
 */
function getScenario (feature, id) {
  if (!feature?.children || !id) return
  let scenarios = scenariosByFeature.get(feature)
  if (!scenarios) {
    scenarios = new Map()
    for (const child of feature.children) {
      for (const { scenario } of child.rule?.children ?? [child]) {
        if (scenario) scenarios.set(scenario.id, scenario)
      }
    }
    scenariosByFeature.set(feature, scenarios)
  }
  return scenarios.get(id)
}

class CucumberPlugin extends CiPlugin {
  static id = 'cucumber'
  static testManagementModule = 'cucumber'

  constructor (...args) {
    super(...args)

    this.sourceRoot = process.cwd()

    this.addSub('ci:cucumber:worker:configuration', ({ repositoryRoot, codeOwnersEntries }) => {
      this._setRepositoryRoot(repositoryRoot, codeOwnersEntries)
    })

    this.addSub('ci:cucumber:session:finish', ({
      status,
      isSuitesSkipped,
      numSkippedSuites,
      testCodeCoverageLinesTotal,
      testSessionCoverageFiles,
      hasUnskippableSuites,
      hasForcedToRunSuites,
      isEarlyFlakeDetectionEnabled,
      isEarlyFlakeDetectionFaulty,
      isTestManagementTestsEnabled,
      isParallel,
      testSessionEmptyReason,
      error,
      onDone,
    }) => {
      this._exportPendingWorkerTraces()
      const {
        isSuitesSkippingEnabled,
        isCodeCoverageEnabled,
        isCoverageReportUploadEnabled,
      } = this.libraryConfig || {}
      addIntelligentTestRunnerSpanTags(
        this.testSessionSpan,
        this.testModuleSpan,
        {
          isSuitesSkipped,
          isSuitesSkippingEnabled,
          isCodeCoverageEnabled,
          testCodeCoverageLinesTotal,
          skippingCount: numSkippedSuites,
          skippingType: 'suite',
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
      if (isParallel) {
        this.testSessionSpan.setTag(CUCUMBER_IS_PARALLEL, 'true')
      }
      if (isTestManagementTestsEnabled) {
        this.testSessionSpan.setTag(TEST_MANAGEMENT_ENABLED, 'true')
      }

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
        for (const testSuiteSpan of this._testSuiteSpansByTestSuite.values()) {
          testSuiteSpan.setTag(TEST_STATUS, 'fail')
          testSuiteSpan.setTag('error', error)
        }
        this.testSessionSpan.setTag('error', error)
        this.testModuleSpan.setTag('error', error)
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

      this.libraryConfig = null
      this.tracer._exporter.flush(onDone)
    })

    this.addSub('ci:cucumber:test-suite:start', ({
      testFileAbsolutePath,
      isUnskippable,
      isForcedToRun,
      itrCorrelationId,
    }) => {
      const testSuitePath = getTestSuitePath(testFileAbsolutePath, process.cwd())
      const testSourceFile = getTestSuitePath(testFileAbsolutePath, this.repositoryRoot)

      const testSuiteMetadata = {
        ...getTestSuiteCommonTags(
          this.command,
          this.frameworkVersion,
          testSuitePath,
          'cucumber'
        ),
        ...this.getSessionRequestErrorTags(),
        ...this.getSessionItrSkippingEnabledTags(),
      }
      if (isUnskippable) {
        this.telemetry.count(TELEMETRY_ITR_UNSKIPPABLE, { testLevel: 'suite' })
        testSuiteMetadata[TEST_ITR_UNSKIPPABLE] = 'true'
      }
      if (isForcedToRun) {
        this.telemetry.count(TELEMETRY_ITR_FORCED_TO_RUN, { testLevel: 'suite' })
        testSuiteMetadata[TEST_ITR_FORCED_RUN] = 'true'
      }
      if (itrCorrelationId) {
        testSuiteMetadata[ITR_CORRELATION_ID] = itrCorrelationId
      }
      if (testSourceFile) {
        testSuiteMetadata[TEST_SOURCE_FILE] = testSourceFile
        testSuiteMetadata[TEST_SOURCE_START] = 1
      }

      const codeOwners = this.getCodeOwners(testSuiteMetadata)
      if (codeOwners) {
        testSuiteMetadata[TEST_CODE_OWNERS] = codeOwners
      }

      const testSuiteSpan = this.tracer.startSpan('cucumber.test_suite', {
        childOf: this.testModuleSpan,
        tags: {
          [COMPONENT]: this.constructor.id,
          ...this.testEnvironmentMetadata,
          ...testSuiteMetadata,
        },
        integrationName: this.constructor.id,
      })
      this._testSuiteSpansByTestSuite.set(testSuitePath, testSuiteSpan)
      this._exportPendingWorkerTracesForTestSuite(testSuitePath)

      this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'suite')
      if (this.libraryConfig?.isCodeCoverageEnabled) {
        this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_STARTED, 'suite', { library: 'istanbul' })
      }
    })

    this.addSub('ci:cucumber:test-suite:finish', ({ status, testSuitePath }) => {
      const testSuiteSpan = this._testSuiteSpansByTestSuite.get(testSuitePath)
      if (!testSuiteSpan) {
        return
      }
      testSuiteSpan.setTag(TEST_STATUS, status)
      testSuiteSpan.finish()
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'suite')
    })

    this.addSub('ci:cucumber:test-suite:code-coverage', ({ coverageFiles, suiteFile, testSuitePath }) => {
      if (!this.libraryConfig?.isCodeCoverageEnabled) {
        return
      }
      const testSuiteSpan = this._testSuiteSpansByTestSuite.get(testSuitePath)
      if (!testSuiteSpan) {
        return
      }
      if (!coverageFiles.length) {
        this.telemetry.count(TELEMETRY_CODE_COVERAGE_EMPTY)
      }

      const relativeCoverageFiles = [
        ...getRelativeCoverageFiles(coverageFiles, this.repositoryRoot),
        getTestSuitePath(suiteFile, this.repositoryRoot),
      ]

      this.telemetry.distribution(TELEMETRY_CODE_COVERAGE_NUM_FILES, {}, relativeCoverageFiles.length)

      const formattedCoverage = {
        sessionId: testSuiteSpan.context()._traceId,
        suiteId: testSuiteSpan.context()._spanId,
        files: relativeCoverageFiles,
      }

      this.tracer._exporter.exportCoverage(formattedCoverage)
      this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_FINISHED, 'suite', { library: 'istanbul' })
    })

    this.addBind('ci:cucumber:test:start', (ctx) => {
      const { testName, testFileAbsolutePath, feature, scenarioId, isParallel, promises } = ctx
      const store = storage('legacy').getStore()
      const testSuite = getTestSuitePath(testFileAbsolutePath, this.sourceRoot)
      const testSourceFile = getTestSuitePath(testFileAbsolutePath, this.repositoryRoot)

      const scenario = getScenario(feature, scenarioId)
      const extraTags = {
        [TEST_SOURCE_START]: scenario?.location.line ?? feature?.location?.line,
        [TEST_SOURCE_FILE]: testSourceFile,
      }
      if (scenario) {
        // All rows of an outline share one declaration, including its Examples blocks.
        const examples = scenario.examples?.at(-1)
        extraTags[TEST_SOURCE_END] = examples
          ? (examples.tableBody.at(-1) ?? examples.tableHeader ?? examples).location.line
          : getLastStepLine(scenario)
      }
      if (ctx.testAnnotations?.mustFail) extraTags['test.test_management.prevent_failure_suppression'] = 'true'
      if (ctx.testAnnotations?.noAutoRetry) extraTags['test.test_management.no_auto_retry'] = 'true'
      if (ctx.assignedProperties?.attempt_to_fix) extraTags[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] = 'true'
      if (ctx.assignedProperties?.disabled) extraTags[TEST_MANAGEMENT_IS_DISABLED] = 'true'
      if (ctx.assignedProperties?.quarantined) extraTags[TEST_MANAGEMENT_IS_QUARANTINED] = 'true'
      if (isParallel) {
        extraTags[CUCUMBER_IS_PARALLEL] = 'true'
      }

      const span = this.startTestSpan(testName, testSuite, extraTags)

      ctx.parentStore = store
      ctx.currentStore = { ...store, span }

      this.activeTestSpan = span
      if (promises && this.runningTestProbe) {
        promises.hitBreakpointPromise = this.waitForDiBreakpointHits()
      }

      return ctx.currentStore
    })

    this.addSub('ci:cucumber:test:retry', ({ span, isFirstAttempt, error, isAtrRetry, promises, canWaitForDi }) => {
      if (!isFirstAttempt) {
        span.setTag(TEST_IS_RETRY, 'true')
        if (isAtrRetry) {
          span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.atr)
        } else {
          span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.ext)
        }
      }
      span.setTag('error', error)
      if (canWaitForDi !== false && promises && this.di && error && this.libraryConfig?.isDiEnabled) {
        if (isFirstAttempt) {
          const probeInformation = this.addDiProbe(error)
          if (probeInformation) {
            const { file, line, stackIndex, setProbePromise } = probeInformation
            this.runningTestProbe = { file, line }
            this.testErrorStackIndex = stackIndex
            this.prepareDiBreakpointHitWait()
            promises.setProbePromise = this.waitForDiOperation(setProbePromise)
          }
        } else if (this.runningTestProbe) {
          this.prepareDiBreakpointHitWait()
        }
      }
      span.setTag(TEST_STATUS, 'fail')
      span.finish()
      finishAllTraceSpans(span)
    })

    this.addBind('ci:cucumber:test-step:start', (ctx) => {
      const { resource } = ctx

      const store = storage('legacy').getStore()
      const childOf = store ? store.span : store
      const span = this.tracer.startSpan('cucumber.step', {
        childOf,
        tags: {
          [COMPONENT]: this.constructor.id,
          'cucumber.step': resource,
          [RESOURCE_NAME]: resource,
        },
        integrationName: this.constructor.id,
      })
      ctx.parentStore = store
      ctx.currentStore = { ...store, span }

      return ctx.currentStore
    })

    this.addSub('ci:cucumber:test:finish', ({
      span,
      isStep,
      status,
      skipReason,
      error,
      errorMessage,
      isNew,
      isEfdRetry,
      isFlakyRetry,
      isExternalRetry,
      isAttemptToFix,
      isAttemptToFixRetry,
      hasFailedAllRetries,
      hasPassedAllRetries,
      hasFailedAttemptToFix,
      isDisabled,
      isQuarantined,
      isModified,
      earlyFlakeAbortReason,
      finalStatus,
    }) => {
      const statusTag = isStep ? 'step.status' : TEST_STATUS

      span.setTag(statusTag, status)

      if (finalStatus) {
        span.setTag(TEST_FINAL_STATUS, finalStatus)
      }
      if (earlyFlakeAbortReason) {
        span.setTag(TEST_EARLY_FLAKE_ABORT_REASON, earlyFlakeAbortReason)
      }

      if (isNew) {
        span.setTag(TEST_IS_NEW, 'true')
        if (isEfdRetry) {
          span.setTag(TEST_IS_RETRY, 'true')
          span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.efd)
        }
      }

      if (skipReason) {
        span.setTag(TEST_SKIP_REASON, skipReason)
      }

      if (error) {
        span.setTag('error', error)
      } else if (errorMessage) { // we can't get a full error in cucumber steps
        span.setTag(ERROR_MESSAGE, errorMessage)
      }

      if (isFlakyRetry) {
        span.setTag(TEST_IS_RETRY, 'true')
        span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.atr)
      } else if (isExternalRetry) {
        span.setTag(TEST_IS_RETRY, 'true')
        span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.ext)
      }

      if (hasFailedAllRetries) {
        span.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
      }

      if (isAttemptToFix) {
        span.setTag(TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX, 'true')
      }

      if (isAttemptToFixRetry) {
        span.setTag(TEST_IS_RETRY, 'true')
        span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.atf)
      }

      if (isAttemptToFix) {
        if (hasPassedAllRetries) {
          span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'true')
        } else if (hasFailedAttemptToFix) {
          span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'false')
        }
      }

      if (isDisabled) {
        span.setTag(TEST_MANAGEMENT_IS_DISABLED, 'true')
      }

      if (isQuarantined) {
        span.setTag(TEST_MANAGEMENT_IS_QUARANTINED, 'true')
      }

      if (isModified) {
        span.setTag(TEST_IS_MODIFIED, 'true')
        if (isEfdRetry) {
          span.setTag(TEST_IS_RETRY, 'true')
          span.setTag(TEST_RETRY_REASON, TEST_RETRY_REASON_TYPES.efd)
        }
      }

      const telemetryTags = this.getTestTelemetryTags(span)
      span.finish()
      if (!isStep) {
        this.telemetry.ciVisEvent(
          TELEMETRY_EVENT_FINISHED,
          'test',
          telemetryTags
        )
        finishAllTraceSpans(span)
        // If it's a worker, flushing is cheap, as it's just sending data to the main process
        if (isCucumberWorker) {
          this.tracer._exporter.flush()
        }
        this.activeTestSpan = null
        this.cancelDiBreakpointHitWait()
        if (this.runningTestProbe) {
          this.removeDiProbe(this.runningTestProbe)
          this.runningTestProbe = null
        }
      }
    })

    this.addBind('ci:cucumber:error', (ctx) => {
      const { err } = ctx
      const span = ctx.currentStore?.span
      if (err && span) {
        span.setTag('error', err)

        ctx.parentStore = ctx.currentStore
        ctx.currentStore = { ...ctx.currentStore, span }
      }

      return ctx.currentStore
    })

    this.addBind('ci:cucumber:test:fn', (ctx) => {
      return ctx.currentStore
    })

    this.addSub('ci:cucumber:is-modified-test', ({
      gherkinNodes,
      gherkinScopeRanges,
      testFileAbsolutePath,
      modifiedFiles,
      stepIds,
      stepDefinitions,
      setIsModified,
    }) => {
      const testScenarioPath = getTestSuitePath(testFileAbsolutePath, this.repositoryRoot || process.cwd())
      for (const [startLine, endLine] of gherkinScopeRanges) {
        if (isModifiedTest(testScenarioPath, startLine, endLine, modifiedFiles, 'cucumber')) {
          setIsModified(true)
          return
        }
      }
      for (const gherkinNode of gherkinNodes) {
        const isModified = isModifiedTest(
          testScenarioPath,
          gherkinNode.location.line,
          getLastStepLine(gherkinNode),
          modifiedFiles,
          'cucumber'
        )
        if (isModified) {
          setIsModified(true)
          return
        }
      }
      for (const stepDefinition of stepDefinitions) {
        if (!stepIds?.includes(stepDefinition.id)) {
          continue
        }
        const testStartLineStep = stepDefinition.line
        const testEndLineStep = getTestEndLine(stepDefinition.code, testStartLineStep)
        const isModified = isModifiedTest(
          stepDefinition.uri,
          testStartLineStep,
          testEndLineStep,
          modifiedFiles,
          'cucumber'
        )
        if (isModified) {
          setIsModified(true)
          return
        }
      }
      setIsModified(false)
    })
  }

  startTestSpan (testName, testSuite, extraTags) {
    const testSuiteSpan = this._testSuiteSpansByTestSuite.get(testSuite)
    return super.startTestSpan(
      testName,
      testSuite,
      testSuiteSpan,
      extraTags
    )
  }
}

module.exports = CucumberPlugin
