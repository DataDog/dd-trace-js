'use strict'

// Capture real timers at module load time, before any test can install fake timers.
const realSetTimeout = setTimeout
const realClearTimeout = clearTimeout

const fs = require('node:fs')
const path = require('node:path')
const { threadId } = require('node:worker_threads')

const { storage } = require('../../../datadog-core')
const { COMPONENT } = require('../constants')
const log = require('../log')
const { discoverCoverageReports } = require('../ci-visibility/coverage-report-discovery')
const {
  incrementCountMetric,
  distributionMetric,
  TELEMETRY_EVENT_CREATED,
  TELEMETRY_ITR_SKIPPED,
} = require('../ci-visibility/telemetry')
const getDiClient = require('../ci-visibility/dynamic-instrumentation')
const { DD_MAJOR } = require('../../../../version')
const { version: tracerVersion } = require('../../../../package.json')
const id = require('../id')
const { OS_VERSION, OS_PLATFORM, OS_ARCHITECTURE, RUNTIME_NAME, RUNTIME_VERSION } = require('./util/env')
const {
  CI_PROVIDER_NAME,
  CI_JOB_ID,
  CI_JOB_URL,
  GIT_REPOSITORY_URL,
  GIT_CHECKOUT_ROOT,
  GIT_CHECKOUT_IS_CUSTOM,
  GIT_COMMIT_SHA,
  GIT_BRANCH,
  CI_WORKSPACE_PATH,
  CI_GIT_MERGE_COMMIT_SHA,
  GIT_COMMIT_MESSAGE,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_NAME,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_TAG,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_COMMIT_HEAD_SHA,
  GIT_COMMIT_HEAD_MESSAGE,
} = require('./util/tags')
const REPOSITORY_METADATA_KEYS = [
  GIT_REPOSITORY_URL, GIT_COMMIT_SHA, GIT_BRANCH, GIT_TAG, GIT_COMMIT_MESSAGE,
  GIT_COMMIT_AUTHOR_DATE, GIT_COMMIT_AUTHOR_NAME, GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_COMMITTER_DATE, GIT_COMMIT_COMMITTER_NAME, GIT_COMMIT_COMMITTER_EMAIL,
  GIT_CHECKOUT_ROOT, GIT_CHECKOUT_IS_CUSTOM, CI_WORKSPACE_PATH, CI_GIT_MERGE_COMMIT_SHA,
]

const Plugin = require('./plugin')
const {
  getLocalCheckoutIdentity,
  getRecordedCheckoutIdentity,
  getRepositoryRoot,
} = require('./util/git')
const { getUserProviderGitMetadata, validateGitCommitSha } = require('./util/user-provided-git')
const {
  getTestEnvironmentMetadata,
  getTestLevelsMetadataTags,
  getTestSessionName,
  getCodeOwnersFileEntries,
  getTestParentSpan,
  assignTestCommonTags,
  getCodeOwnersForFilename,
  TEST_CODE_OWNERS,
  CI_APP_ORIGIN,
  getTestSessionCommonTags,
  getTestModuleCommonTags,
  TEST_FRAMEWORK,
  TEST_FRAMEWORK_ADAPTER,
  TEST_FRAMEWORK_VERSION,
  TEST_SUITE_ID,
  TEST_MODULE_ID,
  TEST_SESSION_ID,
  TEST_COMMAND,
  TEST_LEVELS_METADATA,
  TEST_MODULE,
  TEST_TYPE,
  TEST_SESSION_NAME,
  getTestSuiteCommonTags,
  TEST_STATUS,
  TEST_SKIPPED_BY_ITR,
  TEST_ITR_SKIPPING_ENABLED,
  ITR_CORRELATION_ID,
  TEST_SOURCE_FILE,
  TEST_SUITE,
  TEST_SUITE_EXECUTION_ID,
  getTestSuiteExecutionKey,
  getFileAndLineNumberFromError,
  getNonDependencyStackFramesFromError,
  DI_ERROR_DEBUG_INFO_CAPTURED,
  DI_DEBUG_ERROR_PREFIX,
  DI_DEBUG_ERROR_SNAPSHOT_ID_SUFFIX,
  DI_DEBUG_ERROR_FILE_SUFFIX,
  DI_DEBUG_ERROR_LINE_SUFFIX,
  getLibraryCapabilitiesTags: getDefaultLibraryCapabilitiesTags,
  getModifiedFilesForCheckout,
  assignSessionRequestErrorTags,
  getSessionRequestErrorTags,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
  DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
  getSessionItrSkippingEnabledTags,
  TEST_IS_TEST_FRAMEWORK_WORKER,
  TEST_IS_NEW,
  TEST_IS_RUM_ACTIVE,
  TEST_BROWSER_DRIVER,
  TEST_MANAGEMENT_IS_QUARANTINED,
  TEST_MANAGEMENT_IS_DISABLED,
  TEST_IS_MODIFIED,
  TEST_IS_RETRY,
  TEST_RETRY_REASON,
  DD_CAPABILITIES_TEST_IMPACT_ANALYSIS,
} = require('./util/test')

const legacyStorage = storage('legacy')
const DI_OPERATION_TIMEOUT_MS = 2000
const DI_STACK_FRAMES_TO_COMPARE = 2
const DI_CALLER_FRAME_LINE_TOLERANCE = 2
const DI_LOGGER_THREAD_ID = threadId === 0 ? `pid:${process.pid}` : `pid:${process.pid};tid:${threadId}`
const DI_LOGGER_THREAD_NAME = threadId === 0 ? 'MainThread' : `WorkerThread:${threadId}`

const DI_SNAPSHOT_DEPENDENCY_FOLDERS = [
  'node_modules',
  'node:',
  '.pnpm',
  '.yarn',
  '.pnp',
]

const FRAMEWORK_TO_TRIMMED_COMMAND = {
  vitest: 'vitest run',
  rstest: 'rstest run',
  mocha: 'mocha',
  cucumber: 'cucumber-js',
  playwright: 'playwright test',
  jest: 'jest',
  webdriverio: 'wdio',
}

const WORKER_EXPORTER_TO_TEST_FRAMEWORK = {
  vitest_worker: 'vitest',
  jest_worker: 'jest',
  cucumber_worker: 'cucumber',
  mocha_worker: 'mocha',
  playwright_worker: 'playwright',
}

const TEST_FRAMEWORKS_TO_SKIP_GIT_METADATA_EXTRACTION = new Set([
  'vitest',
  'jest',
  'mocha',
  'cucumber',
  'playwright',
])

function withTimeout (promise, timeoutMs) {
  return new Promise(resolve => {
    const timeoutId = realSetTimeout(resolve, timeoutMs)

    const done = () => {
      realClearTimeout(timeoutId)
      resolve()
    }
    promise.then(done, done)
  })
}

function sameCheckoutPath (a, b) {
  if (!a || !b) return false
  let resolvedA = path.resolve(a)
  let resolvedB = path.resolve(b)
  if (resolvedA === resolvedB) return true
  try {
    resolvedA = fs.realpathSync.native(resolvedA)
    resolvedB = fs.realpathSync.native(resolvedB)
    return resolvedA === resolvedB
  } catch {
    return false
  }
}

function setItrSkippingEnabledTagFromLibraryConfig (
  plugin,
  frameworkVersion,
  libraryConfig = plugin.libraryConfig,
  testSessionSpan = plugin.testSessionSpan,
  testModuleSpan = plugin.testModuleSpan
) {
  const testFramework = plugin.testFramework || plugin.constructor.id
  const libraryCapabilitiesTags = getDefaultLibraryCapabilitiesTags(testFramework, frameworkVersion)

  if (!libraryCapabilitiesTags[DD_CAPABILITIES_TEST_IMPACT_ANALYSIS] ||
    !libraryConfig ||
    !testSessionSpan ||
    !testModuleSpan) {
    return
  }

  const skippingEnabled = libraryConfig.isSuitesSkippingEnabled ? 'true' : 'false'
  testSessionSpan.setTag(TEST_ITR_SKIPPING_ENABLED, skippingEnabled)
  testModuleSpan.setTag(TEST_ITR_SKIPPING_ENABLED, skippingEnabled)
}

/**
 * Keeps non-TIA settings while disabling suite skipping and per-suite coverage collection.
 *
 * @param {object} libraryConfig
 * @returns {object}
 */
function disableTestImpactAnalysis (libraryConfig) {
  return Object.freeze({
    ...libraryConfig,
    isCodeCoverageEnabled: false,
    isItrEnabled: false,
    isSuitesSkippingEnabled: false,
  })
}

function normalizeSnapshotFileName (fileName) {
  return fileName.startsWith('file://') ? fileName.slice('file://'.length) : fileName
}

function getNonDependencySnapshotStackFrames (snapshot, repositoryRoot) {
  if (!snapshot.stack) {
    return []
  }

  const frames = []
  for (const frame of snapshot.stack) {
    if (!frame || typeof frame.fileName !== 'string' || !Number.isInteger(frame.lineNumber)) {
      continue
    }

    const file = normalizeSnapshotFileName(frame.fileName)
    if (!file.includes(repositoryRoot) || DI_SNAPSHOT_DEPENDENCY_FOLDERS.some(pattern => file.includes(pattern))) {
      continue
    }

    frames.push({ file, line: frame.lineNumber })
  }

  return frames
}

module.exports = class CiPlugin extends Plugin {
  #telemetryCache
  #cachedPluginId
  #pluginSpanPrefix
  #testSpanName
  #testSuiteSpanName

  constructor (...args) {
    super(...args)

    this.fileLineToProbeId = new Map()
    this.diBreakpointHitPromise = undefined
    this.diBreakpointHitResolvers = []
    this.diBreakpointHitSpans = []
    this.testErrorStackFrames = []
    this.rootDir = process.cwd() // fallback in case :session:start events are not emitted
    this._testSuiteSpansByTestSuite = new Map()
    this._pendingWorkerTracesByTestSuite = new Map()
    this._workerTraceExecutionIds = new WeakMap()
    this._pendingRequestErrorTags = []

    this.addSub(`ci:${this.constructor.id}:library-configuration`, (ctx) => {
      const {
        basicReportingOnly,
        disableTestImpactAnalysis: shouldDisableTestImpactAnalysis,
        onDone,
        frameworkVersion,
        checkoutContext,
        testSessionSpan,
        testModuleSpan,
      } = ctx
      ctx.currentStore = legacyStorage.getStore()

      if (!this.tracer._exporter || !this.tracer._exporter.getLibraryConfiguration) {
        return onDone({ err: new Error('Test optimization was not initialized correctly') })
      }
      const targetSessionSpan = testSessionSpan || this.testSessionSpan
      const targetModuleSpan = testModuleSpan || this.testModuleSpan
      const testConfiguration = checkoutContext?.testConfiguration || this.testConfiguration
      const repositoryRoot = checkoutContext?.repositoryRoot || this.repositoryRoot
      const codeOwnersEntries = checkoutContext ? checkoutContext.codeOwnersEntries : this.codeOwnersEntries

      this.tracer._exporter.getLibraryConfiguration(testConfiguration, (err, libraryConfig) => {
        let effectiveLibraryConfig
        if (!err) {
          if (basicReportingOnly) {
            effectiveLibraryConfig = {}
          } else if (shouldDisableTestImpactAnalysis) {
            effectiveLibraryConfig = disableTestImpactAnalysis(libraryConfig)
          } else {
            effectiveLibraryConfig = libraryConfig
          }
        }
        if (err) {
          if (!testSessionSpan || testSessionSpan === this.testSessionSpan) {
            this.libraryConfig = undefined
            this.itrCorrelationId = undefined
            this.skippableSuitesCoverage = undefined
          }
          log.error('Library configuration could not be fetched', err)
          this._addRequestErrorTag(
            DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS,
            err,
            targetSessionSpan,
            targetModuleSpan
          )
        } else {
          if (!testSessionSpan || testSessionSpan === this.testSessionSpan) {
            this.libraryConfig = effectiveLibraryConfig
          }
          setItrSkippingEnabledTagFromLibraryConfig(
            this,
            frameworkVersion,
            effectiveLibraryConfig,
            targetSessionSpan,
            targetModuleSpan
          )
        }

        const libraryCapabilitiesTags = this.getLibraryCapabilitiesTags(frameworkVersion, ctx)
        const metadataTags = {
          test: {
            ...libraryCapabilitiesTags,
          },
        }
        const sessionId = targetSessionSpan?.context?.()?.toTraceId?.()
        this.tracer._exporter.addMetadataTags(metadataTags, sessionId)
        onDone({
          codeOwnersEntries,
          err,
          isTestDynamicInstrumentationEnabled: this.config.isTestDynamicInstrumentationEnabled,
          libraryConfig: effectiveLibraryConfig,
          repositoryRoot,
          requestErrorTags: this._getCurrentRequestErrorTags(targetSessionSpan),
        })
      })
    })

    this.addBind(`ci:${this.constructor.id}:test-suite:skippable`, (ctx) => {
      return ctx.currentStore
    })

    this.addSub(`ci:${this.constructor.id}:test-suite:skippable`, ({
      onDone,
      checkoutContext,
      libraryConfig,
      testSessionSpan,
      testModuleSpan,
    }) => {
      if (!this.tracer._exporter?.getSkippableSuites) {
        return onDone({ err: new Error('Test optimization was not initialized correctly') })
      }
      const targetSessionSpan = testSessionSpan || this.testSessionSpan
      const targetModuleSpan = testModuleSpan || this.testModuleSpan
      const testConfiguration = checkoutContext?.testConfiguration || this.testConfiguration
      const effectiveLibraryConfig = libraryConfig || this.libraryConfig
      this.tracer._exporter.getSkippableSuites(
        {
          ...testConfiguration,
          isCoverageReportUploadEnabled: effectiveLibraryConfig?.isCoverageReportUploadEnabled,
          isLineCoverageSupported: this.constructor.id !== 'vitest' && this.constructor.id !== 'rstest',
        },
        (err, skippableSuites, itrCorrelationId, skippableSuitesCoverage) => {
          if (err) {
            log.error('Skippable suites could not be fetched', err)
            this._addRequestErrorTag(
              DD_CI_LIBRARY_CONFIGURATION_ERROR_SKIPPABLE_TESTS,
              err,
              targetSessionSpan,
              targetModuleSpan
            )
          } else if (!testSessionSpan || testSessionSpan === this.testSessionSpan) {
            this.itrCorrelationId = itrCorrelationId
            this.skippableSuitesCoverage = skippableSuitesCoverage
          }
          onDone({ err, skippableSuites, itrCorrelationId, skippableSuitesCoverage })
        }
      )
    })

    this.addSub(`ci:${this.constructor.id}:session:start`, (ctx) => {
      const {
        command,
        frameworkVersion,
        rootDir,
        checkoutDir,
        deferLibraryConfig,
        testFramework,
        testFrameworkAdapter,
      } = ctx
      const checkoutContext = checkoutDir ? this._resolveCheckoutContext(checkoutDir) : null
      const testEnvironmentMetadata = checkoutContext?.testEnvironmentMetadata || this.testEnvironmentMetadata
      const effectiveTestFramework = testFramework || this.constructor.id
      const childOf = getTestParentSpan(this.tracer)
      const testSessionSpanMetadata = getTestSessionCommonTags(command, frameworkVersion, effectiveTestFramework)
      const testModuleSpanMetadata = getTestModuleCommonTags(command, frameworkVersion, effectiveTestFramework)

      this.command = command
      this.frameworkVersion = frameworkVersion
      this.testFramework = effectiveTestFramework
      this.testFrameworkAdapter = testFrameworkAdapter
      // only for playwright
      this.rootDir = rootDir

      const testSessionName = getTestSessionName(
        this.config,
        DD_MAJOR < 6 ? command : FRAMEWORK_TO_TRIMMED_COMMAND[effectiveTestFramework],
        testEnvironmentMetadata
      )

      const metadataTags = {
        [TEST_LEVELS_METADATA]: {
          [TEST_COMMAND]: command,
          [TEST_SESSION_NAME]: testSessionName,
          ...getTestLevelsMetadataTags(testEnvironmentMetadata),
        },
      }

      const testSessionSpan = this.tracer.startSpan(`${this.constructor.id}.test_session`, {
        childOf,
        tags: {
          [COMPONENT]: this.constructor.id,
          ...testEnvironmentMetadata,
          ...testSessionSpanMetadata,
          ...(checkoutContext ? { [TEST_SESSION_NAME]: testSessionName } : undefined),
        },
        integrationName: this.constructor.id,
      })
      // tracer might not be initialized correctly
      if (this.tracer._exporter.addMetadataTags) {
        const sessionId = testSessionSpan?.context?.()?.toTraceId?.()
        this.tracer._exporter.addMetadataTags(metadataTags, sessionId)
      }
      for (const { tag, value } of this._pendingRequestErrorTags) {
        testSessionSpan.setTag(tag, value)
      }
      this._pendingRequestErrorTags = []
      // TODO: add telemetry tag when we can add `is_agentless_log_submission_enabled` for agentless log submission
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'session')

      const testModuleSpan = this.tracer.startSpan(`${this.constructor.id}.test_module`, {
        childOf: testSessionSpan,
        tags: {
          [COMPONENT]: this.constructor.id,
          ...testEnvironmentMetadata,
          ...testModuleSpanMetadata,
          ...(checkoutContext ? { [TEST_SESSION_NAME]: testSessionName } : undefined),
          ...getSessionRequestErrorTags(testSessionSpan),
        },
        integrationName: this.constructor.id,
      })
      this.testSessionSpan = testSessionSpan
      this.testModuleSpan = testModuleSpan
      ctx.testSessionSpan = testSessionSpan
      ctx.testModuleSpan = testModuleSpan
      if (checkoutContext) {
        ctx.checkoutContext = checkoutContext
      }
      if (!deferLibraryConfig) {
        setItrSkippingEnabledTagFromLibraryConfig(
          this,
          frameworkVersion,
          this.libraryConfig,
          testSessionSpan,
          testModuleSpan
        )
      }
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'module')
    })

    this.addSub(`ci:${this.constructor.id}:itr:skipped-suites`, ({
      skippedSuites,
      frameworkVersion,
      testCommand: eventTestCommand,
      itrCorrelationId: eventItrCorrelationId,
      testSessionSpan: eventSessionSpan,
      testModuleSpan: eventModuleSpan,
      checkoutContext,
    }) => {
      const testCommand = eventTestCommand || this.command
      const targetSessionSpan = eventSessionSpan || this.testSessionSpan
      const targetModuleSpan = eventModuleSpan || this.testModuleSpan
      const itrCorrelationId = eventItrCorrelationId === undefined ? this.itrCorrelationId : eventItrCorrelationId
      const testEnvironmentMetadata = checkoutContext?.testEnvironmentMetadata || this.testEnvironmentMetadata
      const sessionNameTag = checkoutContext ? targetSessionSpan?.context()?.getTag?.(TEST_SESSION_NAME) : undefined
      for (const testSuite of skippedSuites) {
        const testSuiteMetadata = {
          ...getTestSuiteCommonTags(testCommand, frameworkVersion, testSuite, this.testFramework),
          ...getSessionRequestErrorTags(targetSessionSpan),
          ...getSessionItrSkippingEnabledTags(targetSessionSpan),
          ...(sessionNameTag === undefined ? undefined : { [TEST_SESSION_NAME]: sessionNameTag }),
        }
        if (itrCorrelationId) {
          testSuiteMetadata[ITR_CORRELATION_ID] = itrCorrelationId
        }

        this.tracer.startSpan(`${this.constructor.id}.test_suite`, {
          childOf: targetModuleSpan,
          tags: {
            [COMPONENT]: this.constructor.id,
            ...testEnvironmentMetadata,
            ...testSuiteMetadata,
            [TEST_STATUS]: 'skip',
            [TEST_SKIPPED_BY_ITR]: 'true',
          },
          integrationName: this.constructor.id,
        }).finish()
      }
      this.telemetry.count(TELEMETRY_ITR_SKIPPED, { testLevel: 'suite' }, skippedSuites.length)
    })

    this.addBind(`ci:${this.constructor.id}:known-tests`, (ctx) => {
      return ctx.currentStore
    })

    this.addSub(`ci:${this.constructor.id}:known-tests`, ({
      onDone,
      checkoutContext,
      testSessionSpan,
      testModuleSpan,
    }) => {
      if (!this.tracer._exporter?.getKnownTests) {
        return onDone({ err: new Error('Test optimization was not initialized correctly') })
      }
      const targetSessionSpan = testSessionSpan || this.testSessionSpan
      const targetModuleSpan = testModuleSpan || this.testModuleSpan
      const testConfiguration = checkoutContext?.testConfiguration || this.testConfiguration
      this.tracer._exporter.getKnownTests(testConfiguration, (err, knownTests) => {
        if (err) {
          log.error('Known tests could not be fetched', err)
          this._addRequestErrorTag(
            DD_CI_LIBRARY_CONFIGURATION_ERROR_KNOWN_TESTS,
            err,
            targetSessionSpan,
            targetModuleSpan
          )
          if (this.libraryConfig && (!testSessionSpan || testSessionSpan === this.testSessionSpan)) {
            this.libraryConfig = Object.freeze({
              ...this.libraryConfig,
              isEarlyFlakeDetectionEnabled: false,
              isKnownTestsEnabled: false,
            })
          }
        }
        onDone({ err, knownTests, requestErrorTags: this._getCurrentRequestErrorTags(targetSessionSpan) })
      })
    })

    this.addBind(`ci:${this.constructor.id}:test-management-tests`, (ctx) => {
      return ctx.currentStore
    })

    this.addSub(`ci:${this.constructor.id}:test-management-tests`, ({
      onDone,
      testManagementModule = this.constructor.testManagementModule,
      checkoutContext,
      testSessionSpan,
      testModuleSpan,
    }) => {
      if (!this.tracer._exporter?.getTestManagementTests) {
        return onDone({ err: new Error('Test optimization was not initialized correctly') })
      }
      const targetSessionSpan = testSessionSpan || this.testSessionSpan
      const targetModuleSpan = testModuleSpan || this.testModuleSpan
      const baseConfiguration = checkoutContext?.testConfiguration || this.testConfiguration
      const testConfiguration = {
        ...baseConfiguration,
        testManagementModule,
      }
      this.tracer._exporter.getTestManagementTests(testConfiguration, (err, testManagementTests) => {
        if (err) {
          log.error('Test management tests could not be fetched', err)
          this._addRequestErrorTag(
            DD_CI_LIBRARY_CONFIGURATION_ERROR_TEST_MANAGEMENT_TESTS,
            err,
            targetSessionSpan,
            targetModuleSpan
          )
          if (this.libraryConfig && (!testSessionSpan || testSessionSpan === this.testSessionSpan)) {
            this.libraryConfig = Object.freeze({
              ...this.libraryConfig,
              isTestManagementEnabled: false,
            })
          }
        }
        onDone({ err, testManagementTests, requestErrorTags: this._getCurrentRequestErrorTags(targetSessionSpan) })
      })
    })

    this.addBind(`ci:${this.constructor.id}:modified-files`, (ctx) => {
      return ctx.currentStore
    })

    this.addSub(`ci:${this.constructor.id}:modified-files`, ({ onDone, candidateFiles, checkoutContext }) => {
      const checkoutConfig = checkoutContext?.testConfiguration || this.testConfiguration
      getModifiedFilesForCheckout({
        testEnvironmentMetadata: checkoutContext?.testEnvironmentMetadata || this.testEnvironmentMetadata,
        gitRoot: checkoutContext?.repositoryRoot || this.repositoryRoot,
        testFramework: this.constructor.id,
        candidateFiles,
        waitForGitHistoryRecovery: this.tracer?._exporter?.waitForGitHistoryRecovery
          ? () => this.tracer._exporter.waitForGitHistoryRecovery(checkoutConfig)
          : undefined,
        getUserProvidedGitMetadata: getUserProviderGitMetadata,
      }).then(
        modifiedFiles => onDone({ err: null, modifiedFiles }),
        err => onDone({ err })
      )
    })

    this.addSub(`ci:${this.constructor.id}:worker-report:trace`, payload => {
      const { traces, [TEST_SUITE_EXECUTION_ID]: testSuiteExecutionId } = payload
      if (!Array.isArray(traces)) return

      for (const trace of traces) {
        if (testSuiteExecutionId) {
          this._workerTraceExecutionIds.set(trace, testSuiteExecutionId)
        }
        this._prepareWorkerTrace(trace)
        this._exportWorkerTraceOrBuffer(trace)
      }
    })

    this.addSub(`ci:${this.constructor.id}:worker-report:logs`, logMessages => {
      if (!Array.isArray(logMessages)) return

      for (const logMessage of logMessages) {
        this.tracer._exporter.exportDiLogs(this.testEnvironmentMetadata, logMessage)
      }
    })

    this.addSub(`ci:${this.constructor.id}:worker-report:telemetry`, telemetryEvents => {
      if (!Array.isArray(telemetryEvents)) return

      for (const event of telemetryEvents) {
        if (event.type === 'ciVisEvent') {
          this.telemetry.ciVisEvent(event.name, event.testLevel, {
            ...event.tags,
            testFramework: event.testFramework,
            isUnsupportedCIProvider: event.isUnsupportedCIProvider,
          })
        } else if (event.type === 'count') {
          this.telemetry.count(event.name, event.tags, event.value)
        } else if (event.type === 'distribution') {
          this.telemetry.distribution(event.name, event.tags, event.measure)
        }
      }
    })
  }

  #ensureSpanNames () {
    const pluginId = this.constructor.id
    if (this.#cachedPluginId !== pluginId) {
      this.#cachedPluginId = pluginId
      this.#pluginSpanPrefix = `${pluginId}.`
      this.#testSpanName = `${pluginId}.test`
      this.#testSuiteSpanName = `${pluginId}.test_suite`
    }
  }

  get telemetry () {
    const testFramework = this.testFramework || this.constructor.id
    const exporter = this.tracer?._exporter
    const workerExporter = exporter && typeof exporter.exportTelemetry === 'function' ? exporter : undefined
    const isUnsupportedCIProvider = !this.ciProviderName

    const cache = this.#telemetryCache
    if (
      cache &&
      cache.testFramework === testFramework &&
      cache.workerExporter === workerExporter &&
      cache.isUnsupportedCIProvider === isUnsupportedCIProvider
    ) {
      return cache.facade
    }

    let facade
    if (workerExporter) {
      // In supported worker: send telemetry events to main process
      facade = {
        ciVisEvent (name, testLevel, tags = {}) {
          workerExporter.exportTelemetry({
            type: 'ciVisEvent',
            name,
            testLevel,
            testFramework,
            isUnsupportedCIProvider,
            tags,
          })
        },
        count (name, tags, value = 1) {
          workerExporter.exportTelemetry({
            type: 'count',
            name,
            tags,
            value,
          })
        },
        distribution (name, tags, measure) {
          workerExporter.exportTelemetry({
            type: 'distribution',
            name,
            tags,
            measure,
          })
        },
      }
    } else {
      // In main process or unsupported worker: execute telemetry directly
      facade = {
        ciVisEvent (name, testLevel, tags = {}) {
          incrementCountMetric(name, {
            testLevel,
            testFramework,
            isUnsupportedCIProvider,
            ...tags,
          })
        },
        count (name, tags, value = 1) {
          incrementCountMetric(name, tags, value)
        },
        distribution (name, tags, measure) {
          distributionMetric(name, tags, measure)
        },
      }
    }

    this.#telemetryCache = {
      facade,
      testFramework,
      workerExporter,
      isUnsupportedCIProvider,
    }
    return facade
  }

  /**
   * Returns library capability metadata tags for this test framework.
   * @param {string} frameworkVersion - The test framework version.
   * @param {object} [ctx] - Diagnostic channel context.
   * @param {boolean} [ctx.basicReportingOnly] - Whether advanced capabilities must be omitted.
   * @param {string} [ctx.testFramework] - Effective framework when one framework is hosted by another.
   * @returns {Record<string, string|undefined>}
   */
  getLibraryCapabilitiesTags (frameworkVersion, ctx = {}) {
    if (ctx.basicReportingOnly) {
      return {}
    }
    return getDefaultLibraryCapabilitiesTags(
      ctx.testFramework || this.testFramework || this.constructor.id,
      frameworkVersion
    )
  }

  /**
   * Adds a hidden _dd tag to the test session span when a test-optimization request fails.
   * If the session span does not exist yet (e.g. library-configuration failed before session:start),
   * the tag is queued and applied when the span is created.
   * @param {string} tag - Tag name (e.g. DD_CI_LIBRARY_CONFIGURATION_ERROR_SETTINGS)
   * @param {Error} err - Request error
   * @param {object} [testSessionSpan]
   * @param {object} [testModuleSpan]
   */
  _addRequestErrorTag (
    tag,
    err,
    testSessionSpan = this.testSessionSpan,
    testModuleSpan = this.testModuleSpan
  ) {
    const value = 'true'
    if (testSessionSpan) {
      testSessionSpan.setTag(tag, value)
      if (testModuleSpan) {
        testModuleSpan.setTag(tag, value)
      }
    } else {
      this._pendingRequestErrorTags.push({ tag, value })
    }
  }

  /**
   * Returns the current request error tags, including tags queued before session creation.
   *
   * @param {object} [testSessionSpan]
   * @returns {Record<string, string>}
   */
  _getCurrentRequestErrorTags (testSessionSpan = this.testSessionSpan) {
    if (testSessionSpan) {
      return getSessionRequestErrorTags(testSessionSpan)
    }
    return Object.fromEntries(this._pendingRequestErrorTags.map(({ tag, value }) => [tag, value]))
  }

  /**
   * Updates repository-root-dependent state when a worker receives the root from
   * the coordinator process after plugin configuration.
   *
   * @param {string|undefined} repositoryRoot - Repository root discovered by the coordinator process.
   * @param {Array<{ pattern: string, owners: string[] }>|null|undefined} codeOwnersEntries
   * Parsed CODEOWNERS entries discovered by the coordinator process.
   */
  _setRepositoryRoot (repositoryRoot, codeOwnersEntries) {
    if (codeOwnersEntries !== undefined) {
      this.codeOwnersEntries = codeOwnersEntries
    }

    if (!repositoryRoot || repositoryRoot === this.repositoryRoot) return

    this.repositoryRoot = repositoryRoot
    if (this.testConfiguration) this.testConfiguration.gitRoot = repositoryRoot
    if (codeOwnersEntries === undefined) {
      this.codeOwnersEntries = getCodeOwnersFileEntries(this.repositoryRoot)
    }
  }

  /**
   * Returns request error tags from the test session span for propagation to module, suite and test spans.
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

  /**
   * Replaces worker repository and CI checkout metadata with the coordinator's values.
   *
   * @param {Record<string, unknown>} meta - Encoded worker span meta map.
   * @param {string[]} [envMetadataKeys] - Precomputed keys of `this.testEnvironmentMetadata`.
   */
  _applyCoordinatorRepositoryMetadata (meta, envMetadataKeys) {
    const envMetadata = this.testEnvironmentMetadata
    // Replace worker repository metadata, including fields omitted by the coordinator,
    // without unconditionally deleting keys (which forces `meta` into V8 dictionary mode).
    for (let i = 0; i < REPOSITORY_METADATA_KEYS.length; i++) {
      const key = REPOSITORY_METADATA_KEYS[i]
      if (Object.hasOwn(meta, key) && !Object.hasOwn(envMetadata, key)) {
        delete meta[key]
      }
    }
    const keys = envMetadataKeys ?? Object.keys(envMetadata)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      // CAREFUL: this bypasses the metadata/metrics distinction
      // Be careful not to pass numbers in `meta`
      if (
        key.startsWith('git.') ||
        key === CI_WORKSPACE_PATH ||
        key === CI_GIT_MERGE_COMMIT_SHA ||
        key === CI_JOB_ID ||
        key === CI_JOB_URL
      ) {
        meta[key] = envMetadata[key]
      }
    }
  }

  /**
   * Normalizes worker trace identifiers and adds process-level metadata before exporting or buffering.
   *
   * @param {object[]} trace - Worker trace spans decoded from the worker payload.
   */
  _prepareWorkerTrace (trace) {
    this.#ensureSpanNames()
    const pluginPrefix = this.#pluginSpanPrefix
    const testSpanName = this.#testSpanName
    const testSuiteSpanName = this.#testSuiteSpanName
    const sessionTags = this.testSessionSpan?.context()?.getTags?.()
    const hasSessionTags = Boolean(sessionTags && typeof sessionTags === 'object')
    const itrSkippingEnabled = hasSessionTags ? sessionTags[TEST_ITR_SKIPPING_ENABLED] : undefined
    const envMetadata = this.testEnvironmentMetadata
    let envMetadataKeys

    for (let i = 0; i < trace.length; i++) {
      const span = trace[i]
      span.span_id = id(span.span_id)
      span.trace_id = id(span.trace_id)
      span.parent_id = id(span.parent_id)

      const spanName = span.name
      const meta = span.meta

      if (spanName?.startsWith(pluginPrefix)) {
        meta[TEST_IS_TEST_FRAMEWORK_WORKER] = 'true'
        if (itrSkippingEnabled !== undefined && (spanName === testSpanName || spanName === testSuiteSpanName)) {
          meta[TEST_ITR_SKIPPING_ENABLED] = itrSkippingEnabled
        }
        envMetadataKeys ??= Object.keys(envMetadata)
        this._applyCoordinatorRepositoryMetadata(meta, envMetadataKeys)
      }

      // Jest and Vitest worker test spans are serialized in the worker and may not include
      // request error tags; add them from the session span in the main process.
      if (
        hasSessionTags &&
        (spanName === 'jest.test' || spanName === 'vitest.test' || spanName === 'vitest.test_suite')
      ) {
        assignSessionRequestErrorTags(meta, sessionTags)
      }
    }
  }

  /**
   * Adds suite-level CI Visibility tags to worker test spans when their suite span is available.
   *
   * @param {object[]} trace - Worker trace spans.
   * @returns {string|undefined} Missing test suite name, if the trace cannot be exported yet.
   */
  _addSuiteTagsToWorkerTrace (trace) {
    let sessionTags
    let hasLoadedSessionTags = false

    for (let i = 0; i < trace.length; i++) {
      const span = trace[i]
      // Only test hooks run in Cucumber and Mocha workers, so the test events do not have the
      // test session, test module and test suite ids. We have to update them in the main process.
      if (span.name !== 'cucumber.test' && span.name !== 'mocha.test') continue

      const testFramework = this.testFramework || this.constructor.id
      const meta = span.meta
      meta[TEST_FRAMEWORK] = testFramework
      meta[TEST_MODULE] = testFramework
      const testType = this.testSessionSpan?.context().getTag(TEST_TYPE)
      if (testType) {
        meta[TEST_TYPE] = testType
      }
      if (this.frameworkVersion) {
        meta[TEST_FRAMEWORK_VERSION] = this.frameworkVersion
      }
      if (this.testFrameworkAdapter) {
        meta[TEST_FRAMEWORK_ADAPTER] = this.testFrameworkAdapter
      }

      const testSuite = meta[TEST_SUITE]
      const testSuiteExecutionId = this._workerTraceExecutionIds.get(trace)
      const testSuiteKey = getTestSuiteExecutionKey(testSuite, testSuiteExecutionId)
      const testSuiteSpan = this._testSuiteSpansByTestSuite.get(testSuiteKey)
      if (!testSuiteSpan) return testSuiteKey

      const testSuiteSpanContext = testSuiteSpan.context()
      meta[TEST_SUITE_ID] = testSuiteSpanContext.toSpanId()
      meta[TEST_SESSION_ID] = testSuiteSpanContext.toTraceId()
      if (testSuiteSpanContext._parentId) {
        meta[TEST_MODULE_ID] = testSuiteSpanContext._parentId.toString(10)
      }
      if (!hasLoadedSessionTags) {
        sessionTags = this.testSessionSpan?.context()?.getTags?.()
        hasLoadedSessionTags = true
      }
      assignSessionRequestErrorTags(meta, sessionTags)
    }
    this._workerTraceExecutionIds.delete(trace)
  }

  /**
   * Stores a worker trace until the matching test suite span exists in the main process.
   *
   * @param {string} testSuite - Test suite path used as the pending trace key.
   * @param {object[]} trace - Worker trace spans.
   */
  _bufferWorkerTrace (testSuite, trace) {
    let pendingTraces = this._pendingWorkerTracesByTestSuite.get(testSuite)
    if (!pendingTraces) {
      pendingTraces = []
      this._pendingWorkerTracesByTestSuite.set(testSuite, pendingTraces)
    }
    pendingTraces.push(trace)
  }

  /**
   * Exports a worker trace immediately, or buffers it if suite-level tags cannot be added yet.
   *
   * @param {object[]} trace - Worker trace spans.
   */
  _exportWorkerTraceOrBuffer (trace) {
    const missingTestSuite = this._addSuiteTagsToWorkerTrace(trace)
    if (missingTestSuite) {
      this._bufferWorkerTrace(missingTestSuite, trace)
      return
    }
    this.tracer._exporter.export(trace)
  }

  /**
   * Exports buffered worker traces for a suite after its suite span has been created.
   *
   * @param {string} testSuite - Test suite path that may now have pending worker traces.
   */
  _exportPendingWorkerTracesForTestSuite (testSuite) {
    const pendingTraces = this._pendingWorkerTracesByTestSuite.get(testSuite)
    if (!pendingTraces) return

    this._pendingWorkerTracesByTestSuite.delete(testSuite)
    for (const trace of pendingTraces) {
      this._exportWorkerTraceOrBuffer(trace)
    }
  }

  /**
   * Drains all buffered worker traces, falling back to the previous unaugmented export behavior
   * if a matching suite span never appears.
   */
  _exportPendingWorkerTraces () {
    if (!this._pendingWorkerTracesByTestSuite.size) return

    const pendingTraces = new Set()
    for (const traces of this._pendingWorkerTracesByTestSuite.values()) {
      for (const trace of traces) {
        pendingTraces.add(trace)
      }
    }
    this._pendingWorkerTracesByTestSuite.clear()

    for (const trace of pendingTraces) {
      const missingTestSuite = this._addSuiteTagsToWorkerTrace(trace)
      if (missingTestSuite) {
        log.warn('Test suite span not found for test span with test suite %s', missingTestSuite)
      }
      this.tracer._exporter.export(trace)
    }
  }

  /**
   * @param {import('../config/config-base')} config - Tracer configuration
   * @param {boolean} shouldGetEnvironmentData - Whether to get environment data
   */
  configure (config, shouldGetEnvironmentData = true) {
    super.configure(config)

    if (!shouldGetEnvironmentData) {
      return
    }

    if (config.isTestDynamicInstrumentationEnabled && !this.di) {
      this.di = getDiClient()
    }

    if (this.testConfiguration) { // no need to recalculate as it's constant
      return
    }

    const exporter = this.config.tracing.DD_TRACE_EXPERIMENTAL_EXPORTER
    const workerTestFramework = WORKER_EXPORTER_TO_TEST_FRAMEWORK[exporter]
    this.shouldSkipGitMetadataExtraction = workerTestFramework &&
      TEST_FRAMEWORKS_TO_SKIP_GIT_METADATA_EXTRACTION.has(workerTestFramework)
    const shouldDeferCodeOwnersEntries = Boolean(workerTestFramework)
    const shouldDeferRepositoryRoot = Boolean(workerTestFramework)

    this.testEnvironmentMetadata = getTestEnvironmentMetadata(
      this.constructor.id,
      this.config,
      this.shouldSkipGitMetadataExtraction
    )

    const {
      [CI_PROVIDER_NAME]: ciProviderName,
      [GIT_CHECKOUT_ROOT]: gitRoot,
    } = this.testEnvironmentMetadata

    this.repositoryRoot = gitRoot ||
      (shouldDeferRepositoryRoot ? process.cwd() : getRepositoryRoot() || process.cwd())

    this.codeOwnersEntries = shouldDeferCodeOwnersEntries ? null : getCodeOwnersFileEntries(this.repositoryRoot)

    this.ciProviderName = ciProviderName

    const checkoutContext = this._buildCheckoutContext(
      this.testEnvironmentMetadata,
      this.repositoryRoot,
      this.codeOwnersEntries
    )
    this.testConfiguration = checkoutContext.testConfiguration
  }

  /**
   * Builds repository/checkout metadata and backend request configuration for a checkout root.
   *
   * @param {Record<string, unknown>} testEnvironmentMetadata
   * @param {string} repositoryRoot
   * @param {Array<{ pattern: string, owners: string[] }>|null} codeOwnersEntries
   * @param {{ isAlternateCheckout?: boolean }} [options]
   */
  _buildCheckoutContext (
    testEnvironmentMetadata,
    repositoryRoot,
    codeOwnersEntries,
    { isAlternateCheckout = false } = {}
  ) {
    const {
      [GIT_REPOSITORY_URL]: repositoryUrl,
      [GIT_COMMIT_SHA]: sha,
      [OS_VERSION]: osVersion,
      [OS_PLATFORM]: osPlatform,
      [OS_ARCHITECTURE]: osArchitecture,
      [RUNTIME_NAME]: runtimeName,
      [RUNTIME_VERSION]: runtimeVersion,
      [GIT_BRANCH]: branch,
      [GIT_CHECKOUT_IS_CUSTOM]: isCustomCheckout,
      [GIT_COMMIT_MESSAGE]: commitMessage,
      [GIT_TAG]: tag,
      [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: pullRequestBaseSha,
      [GIT_COMMIT_HEAD_SHA]: commitHeadSha,
      [GIT_COMMIT_HEAD_MESSAGE]: commitHeadMessage,
    } = testEnvironmentMetadata
    const isCustomOrAlternate = isCustomCheckout === 'true' || isAlternateCheckout

    return {
      testEnvironmentMetadata,
      repositoryRoot,
      codeOwnersEntries,
      testConfiguration: {
        repositoryUrl,
        // The `git.commit.sha` tag reports malformed values as provided, but they must not select backend data.
        sha: validateGitCommitSha(sha) ? sha : undefined,
        gitRoot: repositoryRoot,
        osVersion,
        osPlatform,
        osArchitecture,
        runtimeName,
        runtimeVersion,
        branch,
        testLevel: 'suite',
        commitMessage,
        tag,
        pullRequestBaseSha,
        // Only an explicit PR head can override the selected commit in a custom or alternate checkout.
        commitHeadSha: isCustomOrAlternate
          ? getUserProviderGitMetadata()[GIT_COMMIT_HEAD_SHA]
          : commitHeadSha,
        commitHeadMessage: isCustomOrAlternate ? undefined : commitHeadMessage,
      },
    }
  }

  /**
   * Resolves checkout-specific Git metadata, repository root, CODEOWNERS, and backend
   * configuration when a programmatic run targets a different checkout from `process.cwd()`.
   *
   * @param {string|undefined} checkoutDir
   */
  _resolveCheckoutContext (checkoutDir) {
    const defaultContext = {
      testEnvironmentMetadata: this.testEnvironmentMetadata,
      repositoryRoot: this.repositoryRoot,
      codeOwnersEntries: this.codeOwnersEntries,
      testConfiguration: this.testConfiguration,
    }
    if (!checkoutDir || this.shouldSkipGitMetadataExtraction || !this.testConfiguration) {
      return defaultContext
    }

    const hostGitRoot = this.testEnvironmentMetadata?.[GIT_CHECKOUT_ROOT]
    const targetGitRoot = getRepositoryRoot(checkoutDir)
    if (!hostGitRoot && !targetGitRoot && sameCheckoutPath(this.repositoryRoot, checkoutDir)) {
      return defaultContext
    }

    if (hostGitRoot && targetGitRoot && sameCheckoutPath(hostGitRoot, targetGitRoot)) {
      const currentIdentity = getLocalCheckoutIdentity?.(targetGitRoot)
      const hostIdentity = getRecordedCheckoutIdentity?.(this.testEnvironmentMetadata) || {
        sha: this.testEnvironmentMetadata[GIT_COMMIT_SHA] || '',
        branch: this.testEnvironmentMetadata[GIT_BRANCH] || '',
      }
      if (
        (currentIdentity &&
          currentIdentity.sha === hostIdentity.sha &&
          currentIdentity.branch === hostIdentity.branch) ||
        (!currentIdentity && !hostIdentity.sha && !hostIdentity.branch)
      ) {
        return defaultContext
      }
    }

    const testEnvironmentMetadata = getTestEnvironmentMetadata(
      this.constructor.id,
      this.config,
      false,
      checkoutDir
    )
    const repositoryRoot = testEnvironmentMetadata[GIT_CHECKOUT_ROOT] || targetGitRoot || path.resolve(checkoutDir)
    const codeOwnersEntries = getCodeOwnersFileEntries(repositoryRoot, { fallbackToCwd: false })
    const checkoutContext = this._buildCheckoutContext(
      testEnvironmentMetadata,
      repositoryRoot,
      codeOwnersEntries,
      { isAlternateCheckout: true }
    )
    return {
      ...checkoutContext,
      isAlternateCheckout: true,
      testConfiguration: {
        ...checkoutContext.testConfiguration,
        isAlternateCheckout: true,
      },
    }
  }

  getCodeOwners (tags, codeOwnersEntries = this.codeOwnersEntries) {
    const {
      [TEST_SOURCE_FILE]: testSourceFile,
      [TEST_SUITE]: testSuite,
    } = tags
    // We'll try with the test source file if available (it could be different from the test suite)
    let codeOwners = getCodeOwnersForFilename(testSourceFile, codeOwnersEntries)
    if (!codeOwners) {
      codeOwners = getCodeOwnersForFilename(testSuite, codeOwnersEntries)
    }
    return codeOwners
  }

  startTestSpan (
    testName,
    testSuite,
    testSuiteSpan,
    extraTags,
    testExecutionId,
    startTime,
    {
      skipCreatedTelemetry = false,
      testEnvironmentMetadata = this.testEnvironmentMetadata,
      codeOwnersEntries = this.codeOwnersEntries,
      testSessionSpan = this.testSessionSpan,
      frameworkVersion = this.frameworkVersion,
    } = {}
  ) {
    this.#ensureSpanNames()
    const childOf = getTestParentSpan(this.tracer, testExecutionId)
    const pluginId = this.constructor.id
    const testFramework = this.testFramework || pluginId

    const tags = { ...testEnvironmentMetadata }
    assignTestCommonTags(tags, testName, testSuite, frameworkVersion, testFramework)
    tags[COMPONENT] = pluginId
    if (extraTags) {
      Object.assign(tags, extraTags)
    }
    if (this.testFrameworkAdapter) {
      tags[TEST_FRAMEWORK_ADAPTER] = this.testFrameworkAdapter
    }

    const codeOwners = this.getCodeOwners(tags, codeOwnersEntries)
    if (codeOwners) {
      tags[TEST_CODE_OWNERS] = codeOwners
    }

    const sessionTags = testSessionSpan?.context()?.getTags?.()
    if (testSuiteSpan) {
      const suiteContext = testSuiteSpan.context()
      // This is a hack to get good time resolution on test events, while keeping
      // the test event as the root span of its trace.
      childOf._trace.startTime = suiteContext._trace.startTime
      childOf._trace.ticks = suiteContext._trace.ticks

      tags[TEST_SUITE_ID] = suiteContext.toSpanId()
      tags[TEST_SESSION_ID] = suiteContext.toTraceId()
      tags[TEST_COMMAND] = suiteContext.getTag(TEST_COMMAND)
      tags[TEST_MODULE] = testFramework
      assignSessionRequestErrorTags(tags, sessionTags)
      if (suiteContext._parentId) {
        tags[TEST_MODULE_ID] = suiteContext._parentId.toString(10)
      }
    }

    if (sessionTags && typeof sessionTags === 'object') {
      if (sessionTags[TEST_ITR_SKIPPING_ENABLED] !== undefined) {
        tags[TEST_ITR_SKIPPING_ENABLED] = sessionTags[TEST_ITR_SKIPPING_ENABLED]
      }
      if (sessionTags[TEST_SESSION_NAME] !== undefined) {
        tags[TEST_SESSION_NAME] = sessionTags[TEST_SESSION_NAME]
      }
    }

    if (!skipCreatedTelemetry) {
      this.telemetry.ciVisEvent(TELEMETRY_EVENT_CREATED, 'test', { hasCodeOwners: !!codeOwners })
    }

    const testSpan = this.tracer
      .startSpan(this.#testSpanName, {
        childOf,
        startTime,
        tags,
        integrationName: pluginId,
      })

    testSpan.context()._trace.origin = CI_APP_ORIGIN

    return testSpan
  }

  onDiBreakpointHit ({ snapshot }) {
    if (this.filterDiBreakpointHitByStack && !this.#isExpectedDiBreakpointHit(snapshot)) {
      log.debug('Ignoring Dynamic Instrumentation snapshot because it does not match the failed test stack')
      return
    }

    for (const resolve of this.diBreakpointHitResolvers) {
      resolve()
    }
    this.diBreakpointHitResolvers.length = 0

    while (this.diBreakpointHitSpans[0]?.context()._isFinished) {
      this.diBreakpointHitSpans.shift()
    }
    const testSpan = this.diBreakpointHitSpans.shift() || this.activeTestSpan

    if (!testSpan || testSpan.context()._isFinished) {
      // This is unexpected and is caused by a race condition.
      log.warn('Breakpoint snapshot could not be attached to the active test span')
      return
    }

    const stackIndex = this.testErrorStackIndex
    const activeTestSpanContext = testSpan.context()

    testSpan.setTag(DI_ERROR_DEBUG_INFO_CAPTURED, 'true')
    testSpan.setTag(
      `${DI_DEBUG_ERROR_PREFIX}.${stackIndex}.${DI_DEBUG_ERROR_SNAPSHOT_ID_SUFFIX}`,
      snapshot.id
    )
    testSpan.setTag(
      `${DI_DEBUG_ERROR_PREFIX}.${stackIndex}.${DI_DEBUG_ERROR_FILE_SUFFIX}`,
      snapshot.probe.location.file
    )
    testSpan.setTag(
      `${DI_DEBUG_ERROR_PREFIX}.${stackIndex}.${DI_DEBUG_ERROR_LINE_SUFFIX}`,
      Number(snapshot.probe.location.lines[0])
    )

    const topStackFrame = snapshot.stack?.[0]

    this.tracer._exporter.exportDiLogs(this.testEnvironmentMetadata, {
      message: '',
      logger: {
        name: snapshot.probe.location.file,
        method: topStackFrame?.function || '',
        version: tracerVersion,
        thread_id: DI_LOGGER_THREAD_ID,
        thread_name: DI_LOGGER_THREAD_NAME,
      },
      debugger: { snapshot },
      dd: {
        trace_id: activeTestSpanContext.toTraceId(),
        span_id: activeTestSpanContext.toSpanId(),
      },
    })
  }

  #isExpectedDiBreakpointHit (snapshot) {
    const failureFrames = this.testErrorStackFrames
    if (failureFrames.length < DI_STACK_FRAMES_TO_COMPARE) {
      return true
    }

    const snapshotFrames = getNonDependencySnapshotStackFrames(snapshot, this.repositoryRoot)
    if (snapshotFrames.length < DI_STACK_FRAMES_TO_COMPARE) {
      return true
    }

    for (let i = 0; i < DI_STACK_FRAMES_TO_COMPARE; i++) {
      const expectedFrame = failureFrames[i]
      const snapshotFrame = snapshotFrames[i]

      if (expectedFrame.file !== snapshotFrame.file) {
        return false
      }

      if (i === 0 && expectedFrame.line !== snapshotFrame.line) {
        return false
      }

      // Vite can report a slightly shifted caller line in debugger snapshots compared to error stacks.
      // Keep the probe frame exact and only tolerate a small caller-frame offset.
      if (i > 0 && Math.abs(expectedFrame.line - snapshotFrame.line) > DI_CALLER_FRAME_LINE_TOLERANCE) {
        return false
      }
    }

    return true
  }

  /**
   * Wait for a Dynamic Instrumentation operation without blocking test framework progress forever.
   *
   * @param {Promise<void>} promise - Dynamic Instrumentation operation promise.
   * @returns {Promise<void>}
   */
  waitForDiOperation (promise) {
    return withTimeout(promise, DI_OPERATION_TIMEOUT_MS)
  }

  /**
   * Resolve any prepared breakpoint-hit wait when no caller still needs it.
   */
  cancelDiBreakpointHitWait () {
    for (const resolve of this.diBreakpointHitResolvers) {
      resolve()
    }
    this.diBreakpointHitResolvers.length = 0
    this.diBreakpointHitSpans.length = 0
  }

  /**
   * Queue the test span expected to receive the next Dynamic Instrumentation breakpoint hit.
   *
   * @param {import('../../../datadog-core/src/opentracing/span')} span
   */
  queueDiBreakpointHitSpan (span) {
    this.diBreakpointHitSpans.push(span)
  }

  /**
   * Wait for a prepared breakpoint hit before resolving any unused waiters.
   *
   * @returns {Promise<void>}
   */
  waitForPreparedDiBreakpointHit () {
    if (!this.diBreakpointHitPromise) {
      this.cancelDiBreakpointHitWait()
      return Promise.resolve()
    }

    return this.waitForDiOperation(this.diBreakpointHitPromise).then(
      () => this.cancelDiBreakpointHitWait(),
      () => this.cancelDiBreakpointHitWait()
    )
  }

  /**
   * Prepare a wait for the next breakpoint hit before the retried test starts.
   *
   * @returns {Promise<void>}
   */
  prepareDiBreakpointHitWait () {
    if (!this.di) return Promise.resolve()

    let resolveHit
    const hitPromise = new Promise(resolve => {
      resolveHit = resolve
      this.diBreakpointHitResolvers.push(resolve)
    })

    const preparedPromise = hitPromise.finally(() => {
      const resolverIndex = this.diBreakpointHitResolvers.indexOf(resolveHit)
      if (resolverIndex !== -1) {
        this.diBreakpointHitResolvers.splice(resolverIndex, 1)
      }
      if (this.diBreakpointHitPromise === preparedPromise) {
        this.diBreakpointHitPromise = undefined
      }
    })

    this.diBreakpointHitPromise = preparedPromise
    return this.diBreakpointHitPromise
  }

  /**
   * Wait until the DI worker has posted any breakpoint hits it was already processing.
   *
   * @returns {Promise<void>}
   */
  waitForDiBreakpointHits () {
    if (!this.di) return Promise.resolve()
    if (this.diBreakpointHitPromise) return this.waitForDiOperation(this.diBreakpointHitPromise)

    return this.waitForInFlightDiBreakpointHits()
  }

  /**
   * Wait until the DI worker has posted breakpoint hits it was already processing.
   *
   * @returns {Promise<void>}
   */
  waitForInFlightDiBreakpointHits () {
    if (!this.di) return Promise.resolve()

    return this.waitForDiOperation(this.di.waitForInFlightBreakpointHits())
  }

  removeAllDiProbes () {
    if (this.fileLineToProbeId.size === 0) {
      return Promise.resolve()
    }
    log.debug('Removing all Dynamic Instrumentation probes')
    const promises = []
    for (const [activeProbeKey, probeId] of this.fileLineToProbeId) {
      promises.push(this.#removeDiProbe(activeProbeKey, probeId))
    }
    return Promise.all(promises)
  }

  /**
   * @param {{ file: string, line: number }} location
   */
  removeDiProbe ({ file, line }) {
    const activeProbeKey = `${file}:${line}`
    const probeId = this.fileLineToProbeId.get(activeProbeKey)
    return this.#removeDiProbe(activeProbeKey, probeId)
  }

  /**
   * @param {string} activeProbeKey
   * @param {string|undefined} probeId
   */
  #removeDiProbe (activeProbeKey, probeId) {
    log.warn('Removing probe from %s, with id: %s', activeProbeKey, probeId)
    this.fileLineToProbeId.delete(activeProbeKey)
    return this.di.removeProbe(probeId)
  }

  addDiProbe (err) {
    if (!err?.stack) {
      log.warn('Can not add breakpoint if the test error does not have a stack')
      return
    }
    const [file, line, stackIndex] = getFileAndLineNumberFromError(err, this.repositoryRoot)

    if (!file || !Number.isInteger(line)) {
      log.warn('Could not add breakpoint for dynamic instrumentation')
      return
    }
    log.debug('Adding breakpoint for Dynamic Instrumentation')

    this.testErrorStackIndex = stackIndex
    this.testErrorStackFrames = getNonDependencyStackFramesFromError(err, this.repositoryRoot)
    const activeProbeKey = `${file}:${line}`

    if (this.fileLineToProbeId.has(activeProbeKey)) {
      log.warn('Probe already set for this line')
      const oldProbeId = this.fileLineToProbeId.get(activeProbeKey)
      return {
        probeId: oldProbeId,
        setProbePromise: Promise.resolve(),
        stackIndex,
        file,
        line,
      }
    }

    const [probeId, setProbePromise] = this.di.addLineProbe({ file, line }, this.onDiBreakpointHit.bind(this))

    this.fileLineToProbeId.set(activeProbeKey, probeId)

    return {
      probeId,
      setProbePromise,
      stackIndex,
      file,
      line,
    }
  }

  /**
   * Uploads coverage reports if enabled. This is the common logic used by plugins.
   * @param {object} options - Upload options
   * @param {string} options.rootDir - The root directory where coverage reports are located
   * @param {Function} [options.onDone] - Callback to signal completion
   */
  uploadCoverageReports ({ rootDir, onDone }) {
    const done = onDone || (() => {})

    // Check if the exporter supports coverage report upload
    if (!this.tracer._exporter?.uploadCoverageReport) {
      log.debug('Exporter does not support coverage report upload')
      done()
      return
    }

    const coverageReports = discoverCoverageReports(rootDir)
    if (coverageReports.length === 0) {
      log.debug('No coverage reports found to upload')
      done()
      return
    }

    log.debug('Coverage report upload is enabled, found %d report(s) to upload', coverageReports.length)

    // Upload reports sequentially (one file per request)
    let uploadedCount = 0
    let failedCount = 0
    let reportIndex = 0

    const uploadNextReport = () => {
      if (reportIndex >= coverageReports.length) {
        // All reports processed, log summary
        if (failedCount > 0) {
          log.warn('Coverage report upload completed: %d succeeded, %d failed', uploadedCount, failedCount)
        } else {
          log.info('Coverage report upload completed: %d report(s) uploaded', uploadedCount)
        }
        done()
        return
      }

      const { filePath, fileDevice, fileInode, format } = coverageReports[reportIndex]
      reportIndex++

      this.tracer._exporter.uploadCoverageReport(
        { filePath, fileDevice, fileInode, format, testEnvironmentMetadata: this.testEnvironmentMetadata },
        (err) => {
          if (err) {
            failedCount++
            log.error('Failed to upload coverage report %s: %s', filePath, err.message)
          } else {
            uploadedCount++
          }

          // Process next report
          uploadNextReport()
        }
      )
    }

    uploadNextReport()
  }

  getTestTelemetryTags (testSpan) {
    const activeSpanTags = testSpan.context().getTags()
    return {
      hasCodeOwners: !!activeSpanTags[TEST_CODE_OWNERS] || undefined,
      isNew: activeSpanTags[TEST_IS_NEW] === 'true' || undefined,
      isRum: activeSpanTags[TEST_IS_RUM_ACTIVE] === 'true' || undefined,
      browserDriver: activeSpanTags[TEST_BROWSER_DRIVER],
      isQuarantined: activeSpanTags[TEST_MANAGEMENT_IS_QUARANTINED] === 'true' || undefined,
      isDisabled: activeSpanTags[TEST_MANAGEMENT_IS_DISABLED] === 'true' || undefined,
      isModified: activeSpanTags[TEST_IS_MODIFIED] === 'true' || undefined,
      isRetry: activeSpanTags[TEST_IS_RETRY] === 'true' || undefined,
      retryReason: activeSpanTags[TEST_RETRY_REASON],
      isFailedTestReplayEnabled: activeSpanTags[DI_ERROR_DEBUG_INFO_CAPTURED] === 'true' || undefined,
    }
  }
}
