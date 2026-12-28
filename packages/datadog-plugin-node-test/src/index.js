'use strict'

const path = require('node:path')

const { storage } = require('../../datadog-core')
const {
  TELEMETRY_CODE_COVERAGE_EMPTY,
  TELEMETRY_CODE_COVERAGE_FINISHED,
  TELEMETRY_CODE_COVERAGE_NUM_FILES,
  TELEMETRY_CODE_COVERAGE_STARTED,
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_EVENT_FINISHED,
  TELEMETRY_ITR_FORCED_TO_RUN,
  TELEMETRY_ITR_SKIPPED,
  TELEMETRY_ITR_UNSKIPPABLE,
  TELEMETRY_TEST_SESSION,
} = require('../../dd-trace/src/ci-visibility/telemetry')
const { COMPONENT } = require('../../dd-trace/src/constants')
const CiPlugin = require('../../dd-trace/src/plugins/ci_plugin')
const {
  ITR_CORRELATION_ID,
  TEST_CODE_OWNERS,
  TEST_EARLY_FLAKE_ABORT_REASON,
  TEST_EARLY_FLAKE_ENABLED,
  TEST_FAILURE_SUPPRESSION_REASON,
  TEST_FINAL_STATUS,
  TEST_HAS_DYNAMIC_NAME,
  TEST_HAS_FAILED_ALL_RETRIES,
  TEST_IS_MODIFIED,
  TEST_IS_NEW,
  TEST_IS_RETRY,
  TEST_ITR_FORCED_RUN,
  TEST_ITR_SKIPPING_COUNT,
  TEST_ITR_UNSKIPPABLE,
  TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED,
  TEST_MANAGEMENT_ENABLED,
  TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_NO_AUTO_RETRY,
  TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION,
  TEST_RETRY_REASON,
  TEST_RETRY_REASON_TYPES,
  TEST_SESSION_EMPTY_REASON,
  TEST_SKIP_REASON,
  TEST_SKIPPED_BY_ITR,
  TEST_SOURCE_FILE,
  TEST_SOURCE_START,
  TEST_STATUS,
  addIntelligentTestRunnerSpanTags,
  finishAllTraceSpans,
  getLibraryCapabilitiesTags: getDefaultLibraryCapabilitiesTags,
  getTestSuiteCommonTags,
  getTestSuitePath,
} = require('../../dd-trace/src/plugins/util/test')

const COVERAGE_LIBRARY = { library: 'v8' }

/**
 * @typedef {{ isInside: (execution: Execution) => boolean }} Execution
 */

class NodeTestPlugin extends CiPlugin {
  static id = 'node-test'
  static testManagementModule = 'node-test'

  #isWorker = false
  /**
   * The test that Failed Test Replay is following. Snapshots do not say which test they belong to, so it only follows a
   * test while no other one runs.
   *
   * @type {{ file: string, line: number, probeId: string, execution: Execution }|undefined}
   */
  #replay
  /** @type {Set<Execution>} */
  #runningTests = new Set()

  constructor (...args) {
    super(...args)

    this.filterDiBreakpointHitByStack = true

    // Workers do not request the configuration, so the coordinator tells them where the repository is.
    this.addSub('ci:node-test:worker:configure', ({ repositoryRoot, codeOwnersEntries, frameworkVersion }) => {
      this._setRepositoryRoot(repositoryRoot, codeOwnersEntries)
      this.frameworkVersion = frameworkVersion
      this.#isWorker = true
    })
    this.addSub('ci:node-test:worker:finish', ({ onDone }) => {
      this.tracer._exporter.flush(onDone)
    })

    this.addBind('ci:node-test:test-suite:start', ctx => this.#startSuite(ctx))
    this.addSub('ci:node-test:test-suite:finish', ctx => this.#finishSuite(ctx))
    this.addSub('ci:node-test:test-suite:coverage', ctx => this.#reportCoverage(ctx))

    this.addBind('ci:node-test:test:start', ctx => this.#startTest(ctx))
    this.addBind('ci:node-test:test:fn', ctx => ctx.currentStore)
    this.addSub('ci:node-test:test:finish', ctx => this.#finishTest(ctx))
    this.addSub('ci:node-test:test:skip', ctx => this.#skipTest(ctx))

    this.addSub('ci:node-test:session:finish', ctx => this.#finishSession(ctx))
    this.addSub('ci:node-test:coverage-report', ({ rootDir, onDone }) => {
      if (!this.libraryConfig?.isCoverageReportUploadEnabled) {
        onDone()
        return
      }
      this.uploadCoverageReports({ rootDir, testEnvironmentMetadata: this.testEnvironmentMetadata, onDone })
    })
  }

  /**
   * @param {string} frameworkVersion
   * @param {{ disableTestImpactAnalysis?: boolean }} [ctx]
   * @returns {Record<string, string|undefined>}
   */
  getLibraryCapabilitiesTags (frameworkVersion, ctx = {}) {
    return getDefaultLibraryCapabilitiesTags(this.constructor.id, frameworkVersion, {
      omitTestImpactAnalysis: ctx.disableTestImpactAnalysis,
    })
  }

  /**
   * @param {object} ctx
   * @param {string} ctx.testSuiteAbsolutePath
   * @param {string} [ctx.itrCorrelationId]
   * @param {boolean} [ctx.isSkippedByItr]
   * @param {boolean} [ctx.isUnskippable]
   * @param {boolean} [ctx.isForcedToRun]
   * @param {boolean} [ctx.isCodeCoverageEnabled]
   * @param {object} [ctx.parentStore]
   * @param {object} [ctx.currentStore]
   */
  #startSuite (ctx) {
    const { itrCorrelationId, isSkippedByItr, isUnskippable, isForcedToRun, isCodeCoverageEnabled } = ctx
    const testSuite = getTestSuitePath(ctx.testSuiteAbsolutePath, this.repositoryRoot)
    const tags = {
      ...getTestSuiteCommonTags(this.command, this.frameworkVersion, testSuite, this.constructor.id),
      ...this.getSessionRequestErrorTags(),
      ...this.getSessionItrSkippingEnabledTags(),
      [TEST_ITR_SKIPPING_COUNT]: isSkippedByItr ? 1 : 0,
      [TEST_SOURCE_FILE]: testSuite,
      [TEST_SOURCE_START]: 1,
    }
    if (itrCorrelationId) tags[ITR_CORRELATION_ID] = itrCorrelationId
    if (isSkippedByItr) {
      tags[TEST_SKIPPED_BY_ITR] = 'true'
      this.telemetry.count(TELEMETRY_ITR_SKIPPED, { testLevel: 'suite' })
    }
    if (isUnskippable) {
      tags[TEST_ITR_UNSKIPPABLE] = 'true'
      this.telemetry.count(TELEMETRY_ITR_UNSKIPPABLE, { testLevel: 'suite' })
    }
    if (isForcedToRun) {
      tags[TEST_ITR_FORCED_RUN] = 'true'
      this.telemetry.count(TELEMETRY_ITR_FORCED_TO_RUN, { testLevel: 'suite' })
    }
    const codeOwners = this.getCodeOwners(tags)
    if (codeOwners) tags[TEST_CODE_OWNERS] = codeOwners

    const testSuiteSpan = this.tracer.startSpan('node-test.test_suite', {
      childOf: this.testModuleSpan,
      tags: {
        [COMPONENT]: this.constructor.id,
        ...this.testEnvironmentMetadata,
        ...tags,
      },
      integrationName: this.constructor.id,
    })
    this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'suite')
    if (isCodeCoverageEnabled && !isSkippedByItr) {
      this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_STARTED, 'suite', COVERAGE_LIBRARY)
    }

    // `_addSuiteTagsToWorkerTrace` looks the suite up when the tests of a worker arrive.
    this._testSuiteSpansByTestSuite.set(testSuite, testSuiteSpan)
    this._exportPendingWorkerTracesForTestSuite(testSuite)

    const store = storage('legacy').getStore()
    ctx.parentStore = store
    ctx.currentStore = { ...store, testSuiteSpan }
    return ctx.currentStore
  }

  /**
   * @param {object} ctx
   * @param {import('../../dd-trace/src/opentracing/span')} [ctx.testSuiteSpan]
   * @param {string} ctx.status
   * @param {Error} [ctx.error]
   * @param {number} [ctx.finishTime]
   */
  #finishSuite ({ testSuiteSpan, status, error, finishTime }) {
    if (!testSuiteSpan) return
    testSuiteSpan.setTag(TEST_STATUS, status)
    if (error) testSuiteSpan.setTag('error', error)
    testSuiteSpan.finish(finishTime)
    this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'suite')
  }

  /**
   * @param {{ testSuiteSpan?: import('../../dd-trace/src/opentracing/span'), files: string[] }} ctx
   */
  #reportCoverage ({ testSuiteSpan, files }) {
    if (!testSuiteSpan) return
    if (files.length === 0) this.telemetry.count(TELEMETRY_CODE_COVERAGE_EMPTY)

    const { _traceId, _spanId } = testSuiteSpan.context()
    const relativeFiles = files.map(file => getTestSuitePath(file, this.repositoryRoot))
    this.tracer._exporter.exportCoverage({ sessionId: _traceId, suiteId: _spanId, files: relativeFiles })
    this.telemetry.ciVisEvent(TELEMETRY_CODE_COVERAGE_FINISHED, 'suite', COVERAGE_LIBRARY)
    this.telemetry.distribution(TELEMETRY_CODE_COVERAGE_NUM_FILES, {}, relativeFiles.length)
  }

  /**
   * A test can be declared in a file other than the one that `node --test` runs.
   *
   * @param {{ testSourceFile?: string, testStartLine?: number, testSuiteAbsolutePath: string }} testInfo
   * @param {string} testSuite
   */
  #getSourceTags ({ testSourceFile, testStartLine, testSuiteAbsolutePath }, testSuite) {
    let sourceFile = testSuite
    if (testSourceFile && testSourceFile !== testSuiteAbsolutePath) {
      sourceFile = getTestSuitePath(testSourceFile, this.repositoryRoot)
      if (path.isAbsolute(sourceFile) || /(^\.\.|(^|\/)node_modules)(\/|$)/.test(sourceFile)) {
        return { [TEST_SOURCE_FILE]: testSuite, [TEST_SOURCE_START]: 1 }
      }
    }
    return { [TEST_SOURCE_FILE]: sourceFile, [TEST_SOURCE_START]: testStartLine || 1 }
  }

  /**
   * @param {object} testInfo
   */
  #getTestTags (testInfo) {
    const testSuite = getTestSuitePath(testInfo.testSuiteAbsolutePath, this.repositoryRoot)
    const tags = this.#getSourceTags(testInfo, testSuite)
    if (testInfo.isNew) tags[TEST_IS_NEW] = 'true'
    if (testInfo.isModified) tags[TEST_IS_MODIFIED] = 'true'
    if (testInfo.hasDynamicName) tags[TEST_HAS_DYNAMIC_NAME] = 'true'
    // These are what the backend assigned, even if the annotations of the test prevent it.
    const { assignedProperties } = testInfo
    if (assignedProperties?.attempt_to_fix) tags[TEST_MANAGEMENT_IS_ATTEMPT_TO_FIX] = 'true'
    if (assignedProperties?.disabled) tags[TEST_MANAGEMENT_IS_DISABLED] = 'true'
    if (assignedProperties?.quarantined) tags[TEST_MANAGEMENT_IS_QUARANTINED] = 'true'
    if (testInfo.annotations.mustFail) tags[TEST_MANAGEMENT_PREVENT_FAILURE_SUPPRESSION] = 'true'
    if (testInfo.annotations.noAutoRetry) tags[TEST_MANAGEMENT_NO_AUTO_RETRY] = 'true'
    if (testInfo.isRetry) {
      tags[TEST_IS_RETRY] = 'true'
      tags[TEST_RETRY_REASON] = TEST_RETRY_REASON_TYPES[testInfo.retryReason]
    }
    return { testSuite, tags }
  }

  /**
   * @param {object} ctx
   */
  #startTest (ctx) {
    const { testSuite, tags } = this.#getTestTags(ctx)
    const store = storage('legacy').getStore()
    const span = this.startTestSpan(ctx.testName, testSuite, ctx.suiteStore?.testSuiteSpan, tags)
    ctx.parentStore = store
    ctx.currentStore = { ...store, span }

    if (this.di) this.#runningTests.add(ctx.execution)
    if (this.#replay && !ctx.execution.isInside(this.#replay.execution)) this.#stopReplay()
    if (ctx.mightHitProbe && this.#replay?.execution === ctx.execution) {
      this.queueDiBreakpointHitSpan(span)
      this.activeTestSpan = span
    }
    return ctx.currentStore
  }

  /**
   * @param {object} ctx
   */
  #finishTest (ctx) {
    const { span, status, error, duration, finalStatus, promises } = ctx
    this.#runningTests.delete(ctx.execution)
    if (!span) return

    span.setTag(TEST_STATUS, status)
    if (error) span.setTag('error', error)
    if (finalStatus) span.setTag(TEST_FINAL_STATUS, finalStatus)
    if (ctx.skipReason) span.setTag(TEST_SKIP_REASON, ctx.skipReason)
    if (ctx.failureSuppressionReason) span.setTag(TEST_FAILURE_SUPPRESSION_REASON, ctx.failureSuppressionReason)
    if (ctx.hasFailedAllRetries) span.setTag(TEST_HAS_FAILED_ALL_RETRIES, 'true')
    if (ctx.attemptToFixPassed) span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'true')
    if (ctx.attemptToFixFailed) span.setTag(TEST_MANAGEMENT_ATTEMPT_TO_FIX_PASSED, 'false')
    if (ctx.earlyFlakeAbortReason) span.setTag(TEST_EARLY_FLAKE_ABORT_REASON, ctx.earlyFlakeAbortReason)
    this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'test', this.getTestTelemetryTags(span))

    // The reports of subtests can arrive later than the subtests finish.
    const finishTime = span._startTime + duration
    const finish = () => {
      span.finish(finishTime)
      finishAllTraceSpans(span)
      this.#flushWorker()
    }

    const replay = this.#replay
    if (ctx.shouldSetProbe && this.di && error?.stack) {
      promises.wait = this.#startReplay(error, ctx.execution)
    } else if (ctx.mightHitProbe && replay?.execution === ctx.execution) {
      // The snapshot has to be in the span before it finishes. A test that passes never reaches the probe.
      const wait = status === 'fail' ? this.waitForDiBreakpointHits() : this.waitForInFlightDiBreakpointHits()
      promises.wait = wait.then(() => {
        finish()
        // If the test was cancelled in the meantime, this might already be following another one.
        if (this.#replay !== replay) return
        if (ctx.willRetry) {
          this.cancelDiBreakpointHitWait()
          this.prepareDiBreakpointHitWait()
        } else {
          this.#stopReplay()
        }
      })
      return
    }
    finish()
  }

  /**
   * @param {Error} error
   * @param {Execution} execution
   * @returns {Promise<void>|undefined}
   */
  #startReplay (error, execution) {
    if (this.#runningTests.size > 0) return
    // The test that it was following was cancelled before it could run again.
    if (this.#replay) this.#stopReplay()

    const probeInformation = this.addDiProbe(error)
    if (!probeInformation) return

    const { file, line, probeId, setProbePromise } = probeInformation
    this.#replay = { file, line, probeId, execution }
    this.prepareDiBreakpointHitWait()
    return this.waitForDiOperation(setProbePromise)
  }

  /**
   * A probe can still report snapshots after it is removed.
   *
   * @param {{ snapshot: { probe: { id: string } } }} breakpoint
   */
  onDiBreakpointHit (breakpoint) {
    if (this.#replay?.probeId === breakpoint.snapshot.probe.id) super.onDiBreakpointHit(breakpoint)
  }

  #stopReplay () {
    this.cancelDiBreakpointHitWait()
    this.removeDiProbe(this.#replay)
    this.#replay = undefined
    // A snapshot that arrives from now on might be from another test.
    this.activeTestSpan = undefined
  }

  /**
   * @param {object} testInfo
   */
  #skipTest (testInfo) {
    const { testSuite, tags } = this.#getTestTags(testInfo)
    tags[TEST_STATUS] = 'skip'
    if (testInfo.finalStatus) tags[TEST_FINAL_STATUS] = testInfo.finalStatus
    if (testInfo.skipReason) tags[TEST_SKIP_REASON] = testInfo.skipReason
    const span = this.startTestSpan(testInfo.testName, testSuite, testInfo.suiteStore?.testSuiteSpan, tags)
    this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'test', this.getTestTelemetryTags(span))
    span.finish()
    finishAllTraceSpans(span)
    this.#flushWorker()
  }

  /** A test can take the process down with it, so nothing that already happened can wait to be sent. */
  #flushWorker () {
    if (this.#isWorker) this.tracer._exporter.flush()
  }

  /**
   * @param {object} ctx
   */
  #finishSession (ctx) {
    const { status, error, onDone } = ctx
    if (!this.testSessionSpan) {
      onDone()
      return
    }

    this._exportPendingWorkerTraces()
    for (const span of [this.testSessionSpan, this.testModuleSpan]) {
      span.setTag(TEST_STATUS, status)
      if (error) span.setTag('error', error)
      if (ctx.isEmpty) {
        span.setTag(TEST_SKIP_REASON, 'No tests were executed')
        span.setTag(TEST_SESSION_EMPTY_REASON, 'zero_tests')
      }
    }
    addIntelligentTestRunnerSpanTags(this.testSessionSpan, this.testModuleSpan, {
      isSuitesSkipped: ctx.isSuitesSkipped,
      isSuitesSkippingEnabled: ctx.isSuitesSkippingEnabled,
      isCodeCoverageEnabled: ctx.isCodeCoverageEnabled,
      testCodeCoverageLinesTotal: ctx.testCodeCoverageLinesTotal,
      skippingType: 'suite',
      skippingCount: ctx.numSkippedSuites,
      hasUnskippableSuites: ctx.hasUnskippableSuites,
      hasForcedToRunSuites: ctx.hasForcedToRunSuites,
    })
    if (ctx.isEarlyFlakeDetectionEnabled) this.testSessionSpan.setTag(TEST_EARLY_FLAKE_ENABLED, 'true')
    if (ctx.isEarlyFlakeDetectionFaulty) this.testSessionSpan.setTag(TEST_EARLY_FLAKE_ABORT_REASON, 'faulty')
    if (ctx.isTestManagementEnabled) this.testSessionSpan.setTag(TEST_MANAGEMENT_ENABLED, 'true')

    this.testModuleSpan.finish()
    this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'module')
    this.testSessionSpan.finish()
    this.telemetry.ciVisEvent(TELEMETRY_EVENT_FINISHED, 'session', {
      hasFailedTestReplay: this.libraryConfig?.isDiEnabled || undefined,
    })
    finishAllTraceSpans(this.testSessionSpan)
    this.telemetry.count(TELEMETRY_TEST_SESSION, {
      provider: this.ciProviderName,
      autoInjected: Boolean(this._tracerConfig.testOptimization.DD_CIVISIBILITY_AUTO_INSTRUMENTATION_PROVIDER),
    })
    this.tracer._exporter.flush(onDone)
  }
}

module.exports = NodeTestPlugin
