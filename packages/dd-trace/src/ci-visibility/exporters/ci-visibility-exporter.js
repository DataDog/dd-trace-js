'use strict'

const { hostname: getHostname } = require('node:os')
const URL = require('url').URL

const { version: tracerVersion } = require('../../../../../package.json')
const getConfig = require('../../config')
const { EMPTY_EFD_RETRY_POLICY, createEfdRetryPolicy } = require('../efd-retry-policy')
const {
  getDynamicAtrBuckets,
  isDynamicAtrEnabled,
} = require('../dynamic-atr-retries')
const { getLibraryConfiguration: getLibraryConfigurationRequest } = require('../requests/get-library-configuration')
const { withCache, writeToCache } = require('../requests/fs-cache')
const {
  buildSkippableSuitesCacheKey,
  getSkippableSuites: getSkippableSuitesRequest,
  logSkippableSuitesResponse,
  readCachedSkippableSuites,
} = require('../intelligent-test-runner/get-skippable-suites')
const { getKnownTests: getKnownTestsRequest } = require('../early-flake-detection/get-known-tests')
const { getTestManagementTests: getTestManagementTestsRequest } =
  require('../test-management/get-test-management-tests')
const { writeSettingsToCache } = require('../test-optimization-cache')
const { CACHE_MISS, TestOptimizationHttpCache } = require('../test-optimization-http-cache')
const { MAX_RETRIES } = require('../test-optimization-http-cache-schema')
const { uploadCoverageReport: uploadCoverageReportRequest } = require('../requests/upload-coverage-report')
const {
  uploadTestScreenshot: uploadTestScreenshotRequest,
  uploadTestSuiteVideo: uploadTestSuiteVideoRequest,
  uploadTestVideo: uploadTestVideoRequest,
} = require('../requests/upload-test-screenshot')
const log = require('../../log')
const telemetry = require('../../telemetry')
const { getSegment } = require('../../util')
const BufferingExporter = require('../../exporters/common/buffering-exporter')
const {
  hasGitRepository,
  isGitAvailable,
  isShallowRepository,
} = require('../../plugins/util/git')
const { GIT_REPOSITORY_URL, GIT_COMMIT_SHA } = require('../../plugins/util/tags')
const {
  createFinalFlushTimeoutError,
  FINAL_FLUSH_FALLBACK_DELAY,
  FINAL_FLUSH_TIMEOUT,
} = require('../final-flush')
const {
  incrementCountMetric,
  recordDynamicAtrRetries,
  TELEMETRY_ENDPOINT_PAYLOAD_DROPPED,
  TELEMETRY_GIT_REQUESTS_SETTINGS_RESPONSE,
} = require('../telemetry')
const { sendGitMetadata: sendGitMetadataRequest } = require('./git/git_metadata')
const buildSettingsCacheKey = require('./settings-cache-key')

const hostname = getHostname()
const EMPTY_SETTINGS = Object.freeze({})
const SETTINGS_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes
const SETTINGS_BOOLEAN_FIELDS = Object.freeze([
  'isCodeCoverageEnabled',
  'isSuitesSkippingEnabled',
  'isItrEnabled',
  'requireGit',
  'isEarlyFlakeDetectionEnabled',
  'isFlakyTestRetriesEnabled',
  'isDiEnabled',
  'isKnownTestsEnabled',
  'isTestManagementEnabled',
  'isImpactedTestsEnabled',
  'isCoverageReportUploadEnabled',
])

/**
 * Test session identity sent with every request. Fields are optional because the CI provider,
 * the git repository or the runtime may not expose them.
 *
 * @typedef {{
 *   repositoryUrl?: string, sha?: string, gitRoot?: string, branch?: string, tag?: string, testLevel?: string,
 *   osVersion?: string, osPlatform?: string, osArchitecture?: string,
 *   runtimeName?: string, runtimeVersion?: string, commitMessage?: string,
 *   pullRequestBaseSha?: string, commitHeadSha?: string, commitHeadMessage?: string,
 * }} TestConfiguration
 */

function getTestConfigurationTags (tags) {
  if (!tags) {
    return {}
  }
  return Object.keys(tags).reduce((acc, key) => {
    if (key.startsWith('test.configuration.')) {
      acc[getSegment(key, 'test.configuration.', 1)] = tags[key]
    }
    return acc
  }, {})
}

function isTestSessionEvent (span) {
  return span.type === 'test_session_end' || span.type === 'test_suite_end' || span.type === 'test_module_end'
}

function getIsTestSessionTrace (trace) {
  return trace.some(isTestSessionEvent)
}

/**
 * Checks whether a value is a non-negative safe integer.
 *
 * @param {unknown} value - Candidate integer.
 * @returns {value is number}
 */
function isNonNegativeSafeInteger (value) {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * Checks whether a value is a retry count accepted by the settings parser.
 *
 * @param {unknown} value - Candidate retry count.
 * @returns {value is number}
 */
function isValidRetryCount (value) {
  return isNonNegativeSafeInteger(value) && value <= MAX_RETRIES
}

/**
 * Checks whether a cached EFD retry policy has the complete parsed shape.
 *
 * @param {unknown} retryPolicy - Candidate retry policy.
 */
function isValidCachedEfdRetryPolicy (retryPolicy) {
  if (
    retryPolicy === null ||
    typeof retryPolicy !== 'object' ||
    Array.isArray(retryPolicy) ||
    !isValidRetryCount(retryPolicy.schedulingRetryCount) ||
    !Array.isArray(retryPolicy.durationRetryCounts) ||
    retryPolicy.durationRetryCounts.length !== EMPTY_EFD_RETRY_POLICY.durationRetryCounts.length
  ) {
    return false
  }

  let schedulingRetryCount = 0
  for (let index = 0; index < EMPTY_EFD_RETRY_POLICY.durationRetryCounts.length; index++) {
    const durationRetryCount = retryPolicy.durationRetryCounts[index]
    if (durationRetryCount === null || typeof durationRetryCount !== 'object' ||
      Array.isArray(durationRetryCount) ||
      durationRetryCount.durationLimitMs !==
        EMPTY_EFD_RETRY_POLICY.durationRetryCounts[index].durationLimitMs ||
      !isValidRetryCount(durationRetryCount.retryCount)) {
      return false
    }
    if (durationRetryCount.retryCount > schedulingRetryCount) {
      schedulingRetryCount = durationRetryCount.retryCount
    }
  }
  return retryPolicy.schedulingRetryCount === schedulingRetryCount
}

/**
 * Checks whether a filesystem cache value has the complete shape produced by
 * parseLibraryConfigurationResponse.
 *
 * @param {unknown} settings - Cached settings value.
 * @returns {settings is Record<string, unknown>}
 */
function isValidCachedSettings (settings) {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return false
  for (const field of SETTINGS_BOOLEAN_FIELDS) {
    if (typeof settings[field] !== 'boolean') return false
  }
  if (settings.isDiEnabled && !settings.isFlakyTestRetriesEnabled) return false
  if (settings.isEarlyFlakeDetectionEnabled && !settings.isKnownTestsEnabled) return false
  if (
    !isValidCachedEfdRetryPolicy(settings.earlyFlakeDetectionRetryPolicy) ||
    !isNonNegativeSafeInteger(settings.earlyFlakeDetectionFaultyThreshold) ||
    settings.earlyFlakeDetectionFaultyThreshold > 100
  ) {
    return false
  }
  return settings.testManagementAttemptToFixRetries === undefined ||
    isValidRetryCount(settings.testManagementAttemptToFixRetries)
}

const GIT_UPLOAD_TIMEOUT = 60_000 // 60 seconds
const CAN_USE_CI_VIS_PROTOCOL_TIMEOUT = GIT_UPLOAD_TIMEOUT
const MAX_COVERAGE_REPORT_FLAGS = 32
// Give a 200 MiB background video five minutes; final flush still caps shutdown at 60 seconds.
const BACKGROUND_VIDEO_UPLOAD_TIMEOUT = 5 * FINAL_FLUSH_TIMEOUT

/**
 * @param {string} tags
 * @param {string} key
 * @param {string | undefined} value
 */
function appendLogTag (tags, key, value) {
  if (value === undefined) return tags

  const tag = `${key}:${value}`
  return tags ? `${tags},${tag}` : tag
}

function getLogTags (logMessage, { env, version }, gitRepositoryUrl, gitCommitSha) {
  let tags = ''
  if (Array.isArray(logMessage.ddtags)) {
    tags = logMessage.ddtags.join(',')
  } else if (logMessage.ddtags) {
    tags = logMessage.ddtags
  }

  tags = appendLogTag(tags, 'env', env)
  tags = appendLogTag(tags, 'version', version)
  tags = appendLogTag(tags, 'debugger_version', tracerVersion)
  tags = appendLogTag(tags, 'host_name', hostname)
  tags = appendLogTag(tags, GIT_COMMIT_SHA, gitCommitSha)
  tags = appendLogTag(tags, GIT_REPOSITORY_URL, gitRepositoryUrl)

  return tags
}

class CiVisibilityExporter extends BufferingExporter {
  #finalFlush
  #deferredTestSessionTraces = []
  #pendingMediaUploads = new Set()
  #mediaFlushWaiters = new Set()
  #deferredTestSuiteSpans = new Map()
  #deferredGitUpload
  #prefetchedFsSkippableSuites = new Map()
  #inFlightSettingsRecovery = new Map()
  #gitUploadTimeoutId
  #gitHistoryReadyPromise
  #resolveGitHistoryReady

  constructor (config) {
    super(config)
    this._timer = undefined
    this._coverageTimer = undefined
    this._logsTimer = undefined
    this._coverageBuffer = []
    const dynamicAtrEnabled = config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_ENABLED
    const dynamicAtrBuckets = config.testOptimization.DD_CIVISIBILITY_DYNAMIC_ATR_BUCKETS
    this._dynamicAtrEnabled = isDynamicAtrEnabled(dynamicAtrEnabled)
    this._dynamicAtrBuckets = this._dynamicAtrEnabled ? getDynamicAtrBuckets(dynamicAtrBuckets) ?? undefined : undefined
    this._hasRecordedDynamicAtrTelemetry = false
    this._testOptimizationHttpCache = new TestOptimizationHttpCache()
    const coverageReportFlags = config.testOptimization.DD_CODE_COVERAGE_FLAGS
    if (coverageReportFlags?.length > MAX_COVERAGE_REPORT_FLAGS) {
      log.warn(
        'Maximum of %d coverage report flags allowed, but %d flags were provided. Omitting coverage report flags.',
        MAX_COVERAGE_REPORT_FLAGS,
        coverageReportFlags.length
      )
    } else if (coverageReportFlags?.length) {
      this._coverageReportFlags = coverageReportFlags
    }
    // The library can use new features like ITR and test suite level visibility
    // AKA CI Vis Protocol
    this._canUseCiVisProtocol = false

    this._isTestFailureScreenshotsEnabled =
      config.testOptimization.DD_TEST_FAILURE_SCREENSHOTS_ENABLED
    this._isTestFailureVideosEnabled =
      config.testOptimization.DD_TEST_FAILURE_VIDEOS_ENABLED

    const canUseCiVisProtocolTimeoutId = setTimeout(() => {
      this._resolveCanUseCiVisProtocol(false)
    }, CAN_USE_CI_VIS_PROTOCOL_TIMEOUT)
    canUseCiVisProtocolTimeoutId.unref?.()

    this.#gitHistoryReadyPromise = new Promise(resolve => {
      this.#resolveGitHistoryReady = () => resolve()
    })

    this._gitUploadPromise = new Promise(resolve => {
      this._resolveGit = (err) => {
        clearTimeout(this.#gitUploadTimeoutId)
        this.#gitUploadTimeoutId = null
        this.#resolveGitHistoryReady()
        resolve(err)
      }
    })

    this._canUseCiVisProtocolPromise = new Promise(resolve => {
      this._resolveCanUseCiVisProtocol = (canUseCiVisProtocol) => {
        clearTimeout(canUseCiVisProtocolTimeoutId)
        this._canUseCiVisProtocol = canUseCiVisProtocol
        resolve(canUseCiVisProtocol)
      }
    })

    // Final upload errors are recorded after telemetry's initial app-closing drain.
    globalThis[Symbol.for('dd-trace')].beforeExitHandlers.add(() => this.flush(() => telemetry.flush()))
  }

  shouldRequestSkippableSuites () {
    return !!(this._config.testOptimization.DD_CIVISIBILITY_ITR_ENABLED &&
      this._canUseCiVisProtocol &&
      this._libraryConfig?.isSuitesSkippingEnabled)
  }

  shouldRequestKnownTests () {
    return !!(
      this._canUseCiVisProtocol &&
      this._libraryConfig?.isKnownTestsEnabled
    )
  }

  shouldRequestTestManagementTests () {
    return !!(
      this._canUseCiVisProtocol &&
      this._config.testOptimization.DD_TEST_MANAGEMENT_ENABLED &&
      this._libraryConfig?.isTestManagementEnabled
    )
  }

  canReportSessionTraces () {
    return this._canUseCiVisProtocol
  }

  canReportCodeCoverage () {
    return this._canUseCiVisProtocol
  }

  getRequestConfiguration (testConfiguration) {
    return {
      url: this._getApiUrl(),
      env: this._config.env,
      service: this._config.service,
      isEvpProxy: !!this._isUsingEvpProxy,
      isGzipCompatible: this._isGzipCompatible,
      evpProxyPrefix: this.evpProxyPrefix,
      custom: getTestConfigurationTags(this._config.tags),
      ...testConfiguration,
    }
  }

  // We can't call the skippable endpoint until git upload has finished,
  // hence the this._gitUploadPromise.then
  getSkippableSuites (testConfiguration, callback) {
    if (!this.shouldRequestSkippableSuites()) {
      return callback(null, [])
    }
    const requestConfiguration = this.getRequestConfiguration(testConfiguration)
    const cachedSkippableSuites = this._testOptimizationHttpCache.readSkippableSuites({
      testLevel: requestConfiguration.testLevel,
      isCoverageReportUploadEnabled: requestConfiguration.isCoverageReportUploadEnabled,
      isLineCoverageSupported: requestConfiguration.isLineCoverageSupported,
    })
    if (cachedSkippableSuites !== CACHE_MISS) {
      const { skippableSuites, correlationId, coverage } = cachedSkippableSuites
      return callback(null, skippableSuites, correlationId, coverage)
    }
    if (!this._libraryConfig?.requireGit) {
      const fsCacheKey = this.#prefetchedFsSkippableSuites.size > 0
        ? buildSkippableSuitesCacheKey(requestConfiguration)
        : undefined
      const prefetchedSkippableSuites = fsCacheKey
        ? this.#prefetchedFsSkippableSuites.get(fsCacheKey)
        : undefined
      if (prefetchedSkippableSuites) {
        this.#prefetchedFsSkippableSuites.delete(fsCacheKey)
      }
      const fsCachedSkippableSuites = prefetchedSkippableSuites || readCachedSkippableSuites(requestConfiguration)
      if (fsCachedSkippableSuites) {
        const testLevel = requestConfiguration.testLevel || 'suite'
        const shouldConsiderLineCoverage = Boolean(
          requestConfiguration.isCoverageReportUploadEnabled &&
          requestConfiguration.isLineCoverageSupported !== false
        )
        logSkippableSuitesResponse(fsCachedSkippableSuites, testLevel, shouldConsiderLineCoverage)
        return callback(
          null,
          fsCachedSkippableSuites.skippableSuites,
          fsCachedSkippableSuites.correlationId,
          fsCachedSkippableSuites.coverage
        )
      }
    }
    if (this.#deferredGitUpload) {
      const deferred = this.#deferredGitUpload
      this.#deferredGitUpload = undefined
      this.sendGitMetadata(deferred.repositoryUrl, deferred.sha, deferred.gitRoot)
    }
    this._gitUploadPromise.then(gitUploadError => {
      const isKnownCommitUnavailable = gitUploadError?.code === 'ERR_GIT_COMMIT_UNAVAILABLE' &&
        this._libraryConfig?.requireGit === false
      if (gitUploadError && !isKnownCommitUnavailable) {
        return callback(gitUploadError, [])
      }
      getSkippableSuitesRequest(requestConfiguration, callback)
    })
  }

  getKnownTests (testConfiguration, callback) {
    if (!this.shouldRequestKnownTests()) {
      return callback(null)
    }
    const cachedKnownTests = this._testOptimizationHttpCache.readKnownTests()
    if (cachedKnownTests !== CACHE_MISS) {
      return callback(null, cachedKnownTests)
    }
    getKnownTestsRequest(this.getRequestConfiguration(testConfiguration), callback)
  }

  getTestManagementTests (testConfiguration, callback) {
    if (!this.shouldRequestTestManagementTests()) {
      return callback(null)
    }
    const cachedTestManagementTests = this._testOptimizationHttpCache.readTestManagementTests()
    if (cachedTestManagementTests !== CACHE_MISS) {
      return callback(null, cachedTestManagementTests)
    }
    getTestManagementTestsRequest(this.getRequestConfiguration(testConfiguration), callback)
  }

  /**
   * We can't request library configuration until we know whether we can use the
   * CI Visibility Protocol, hence the this._canUseCiVisProtocol promise.
   *
   * @param {TestConfiguration} testConfiguration
   * @param {(error: Error | null, libraryConfig?: Readonly<Record<string, unknown>>) => void} callback
   */
  getLibraryConfiguration (testConfiguration, callback) {
    const { repositoryUrl } = testConfiguration
    this._canUseCiVisProtocolPromise.then((canUseCiVisProtocol) => {
      if (!canUseCiVisProtocol) {
        return callback(null, {})
      }
      const configuration = this.getRequestConfiguration(testConfiguration)
      const cachedLibraryConfig = this._testOptimizationHttpCache.readSettings()
      if (cachedLibraryConfig !== CACHE_MISS) {
        log.debug('Test Optimization HTTP cache settings found, skipping settings request')
        return this._applyCachedSettings(cachedLibraryConfig, configuration, repositoryUrl, false, callback)
      }

      // The settings request has a two-phase shape: when the backend returns
      // `require_git`, we upload git metadata and re-request settings. Only the
      // final (post-git-upload) configuration is cached, so the cross-process
      // filesystem cache never serves a pre-git-upload response that would skip
      // the git upload in other processes.
      //
      // The live-fetch and cache-hit paths resolve the git upload promise
      // differently, so they must not share a single apply path:
      //   - Live fetch: `sendGitMetadata` is started in `_fetchLibraryConfigurationFromBackend`
      //     and resolves `_gitUploadPromise` itself (with the upload result). We must NOT call
      //     `_resolveGit()` here, or we would race the in-flight upload and mask its error.
      //   - Filesystem cache hit: no upload was started in this process, so `_applyCachedSettings`
      //     resolves the git promise locally (starting an upload only if the cached config still
      //     requires git and we lack valid cached skippable suites).
      const fsCacheKey = buildSettingsCacheKey(configuration)
      const fetchSettings = (activeCacheKey, done) => {
        this._fetchLibraryConfigurationFromBackend(configuration, repositoryUrl, activeCacheKey, done)
      }
      const applySettings = (err, libraryConfig, liveFetchOwner) => {
        /**
         * **Important**: this._libraryConfig remains empty in testing frameworks
         * where the tests run in a subprocess, like Jest,
         * because `getLibraryConfiguration` is called only once in the main process.
         */
        if (err) {
          if (libraryConfig?.requireGit && liveFetchOwner && liveFetchOwner !== this) {
            return this.#recoverSettingsAfterRemoteGitFailure(fsCacheKey, fetchSettings, applySettings)
          }
          return callback(err, {})
        }
        if (liveFetchOwner === this) {
          // Live fetch (including coalesced calls on this exporter): the git upload was already
          // started and resolves `_gitUploadPromise` itself. Do not call `_resolveGit()`.
          writeSettingsToCache(libraryConfig)
          this._libraryConfig = this.filterConfiguration(libraryConfig)
          this._recordDynamicAtrTelemetry()
          return callback(null, this._libraryConfig)
        }
        // Filesystem cache hit (or coalesced onto another exporter's live fetch):
        // no git upload was started on this exporter yet.
        if (!isValidCachedSettings(libraryConfig)) {
          return fetchSettings(null, applySettings)
        }
        const shouldRecordSettingsTelemetry = liveFetchOwner === undefined
        this._applyCachedSettings(
          libraryConfig,
          configuration,
          repositoryUrl,
          true,
          callback,
          shouldRecordSettingsTelemetry
        )
      }
      if (!configuration.isEvpProxy && getConfig().DD_API_KEY === undefined) {
        return fetchSettings(null, applySettings)
      }
      const existingRecovery = this.#inFlightSettingsRecovery.get(fsCacheKey)
      if (existingRecovery) {
        existingRecovery.push(applySettings)
        return
      }
      withCache(fsCacheKey, fetchSettings, applySettings, SETTINGS_CACHE_TTL_MS, isValidCachedSettings)
    })
  }

  /**
   * Coalesces same-exporter recovery fetches when another exporter's shared `require_git`
   * settings fetch fails at the Git upload step, avoiding duplicate Git uploads on `this`.
   *
   * @param {string} fsCacheKey
   * @param {(cacheKey: string | null, done: Function) => void} fetchSettings
   * @param {Function} applySettings
   */
  #recoverSettingsAfterRemoteGitFailure (fsCacheKey, fetchSettings, applySettings) {
    const existingWaiters = this.#inFlightSettingsRecovery.get(fsCacheKey)
    if (existingWaiters) {
      existingWaiters.push(applySettings)
      return
    }
    const waiters = [applySettings]
    this.#inFlightSettingsRecovery.set(fsCacheKey, waiters)
    let settled = false
    const onRecoveryDone = (err, libraryConfig, liveFetchOwner) => {
      if (settled) return
      settled = true
      this.#inFlightSettingsRecovery.delete(fsCacheKey)
      let firstError
      for (const waiter of waiters) {
        try {
          waiter(err, libraryConfig, liveFetchOwner)
        } catch (waiterErr) {
          if (firstError === undefined) firstError = waiterErr
        }
      }
      if (firstError !== undefined) throw firstError
    }
    try {
      fetchSettings(null, onRecoveryDone)
    } catch (syncErr) {
      if (settled) throw syncErr
      onRecoveryDone(syncErr, undefined, this)
    }
  }

  /**
   * Reads and retains validated filesystem-cached skippable suites for the current configuration
   * so `getSkippableSuites` can consume the same snapshot even if the cache expires in between.
   *
   * @param {object} configuration
   */
  #prefetchFsCachedSkippableSuites (configuration) {
    this.#prefetchedFsSkippableSuites.clear()
    const configs = this._libraryConfig.isCoverageReportUploadEnabled
      ? [
          { ...configuration, isCoverageReportUploadEnabled: true, isLineCoverageSupported: true },
          { ...configuration, isCoverageReportUploadEnabled: true, isLineCoverageSupported: false },
        ]
      : [{ ...configuration, isCoverageReportUploadEnabled: false }]
    for (const cfg of configs) {
      const cached = readCachedSkippableSuites(cfg)
      if (cached) {
        this.#prefetchedFsSkippableSuites.set(buildSkippableSuitesCacheKey(cfg), cached)
      }
    }
    return this.#prefetchedFsSkippableSuites.size > 0
  }

  /**
   * Applies a resolved (cached or freshly fetched) library configuration: writes it to the
   * shared settings cache, filters it through local kill switches, and resolves the git
   * upload promise according to whether git metadata still needs to be uploaded.
   *
   * @param {Record<string, unknown>} settings - Resolved library configuration.
   * @param {object} configuration - Request configuration used to evaluate cached skippable suites.
   * @param {string} repositoryUrl - Repository URL for git metadata upload.
   * @param {boolean} isFilesystemCache - Whether settings came from the cross-process cache.
   * @param {Function} callback - Completion callback.
   * @param {boolean} [shouldRecordSettingsTelemetry] - Whether to record settings-response telemetry.
   */
  _applyCachedSettings (
    settings,
    configuration,
    repositoryUrl,
    isFilesystemCache,
    callback,
    shouldRecordSettingsTelemetry = isFilesystemCache
  ) {
    this.#deferredGitUpload = undefined
    this.#prefetchedFsSkippableSuites.clear()
    if (shouldRecordSettingsTelemetry) {
      try {
        incrementCountMetric(TELEMETRY_GIT_REQUESTS_SETTINGS_RESPONSE, settings)
      } catch (err) {
        log.debug('Failed to record cached settings telemetry: %s', err?.message || err)
      }
    }
    writeSettingsToCache(settings)
    this._libraryConfig = this.filterConfiguration(settings)
    this._recordDynamicAtrTelemetry()
    const gitRoot = configuration.gitRoot || process.cwd()
    const needsShallowHistoryRecovery = Boolean(
      isFilesystemCache &&
      this._libraryConfig.isImpactedTestsEnabled &&
      this._config.testOptimization.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED &&
      this._config.testOptimization.DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED &&
      isGitAvailable() &&
      hasGitRepository(gitRoot) &&
      isShallowRepository(true, gitRoot)
    )
    const hasHttpCachedSkippableSuites = !this.shouldRequestSkippableSuites() ||
      this._testOptimizationHttpCache.hasValidSkippableSuites({
        testLevel: configuration.testLevel,
        isCoverageReportUploadEnabled: configuration.isCoverageReportUploadEnabled,
      })
    const hasFsCachedSkippableSuites = !hasHttpCachedSkippableSuites &&
      isFilesystemCache &&
      !this._libraryConfig.requireGit &&
      !needsShallowHistoryRecovery &&
      this.#prefetchFsCachedSkippableSuites(configuration)

    if (hasFsCachedSkippableSuites) {
      // Defer git metadata upload so cached skippable suites avoid redundant uploads,
      // while preserving the upload gate if getSkippableSuites later needs a live request.
      this.#deferredGitUpload = { repositoryUrl, sha: configuration.sha, gitRoot: configuration.gitRoot }
    } else if (
      (!hasHttpCachedSkippableSuites || needsShallowHistoryRecovery) &&
      (this._libraryConfig.requireGit || isFilesystemCache)
    ) {
      this.sendGitMetadata(repositoryUrl, configuration.sha, configuration.gitRoot)
    } else {
      this._resolveGit()
    }
    callback(null, this._libraryConfig)
  }

  /**
   * Fetches library configuration from the backend, performing the two-phase
   * `require_git` re-request, and writes only the final configuration to the
   * filesystem cache when this process owns the cache lock.
   *
   * @param {object} configuration - Request configuration for the settings endpoint.
   * @param {string} repositoryUrl - Repository URL for git metadata upload.
   * @param {string|null} cacheKey - Filesystem cache key when this process owns the lock, null otherwise.
   * @param {Function} done - Completion callback.
   */
  _fetchLibraryConfigurationFromBackend (configuration, repositoryUrl, cacheKey, done) {
    this.#deferredGitUpload = undefined
    this.#prefetchedFsSkippableSuites.clear()
    this.sendGitMetadata(repositoryUrl, configuration.sha, configuration.gitRoot)
    getLibraryConfigurationRequest(configuration, (err, libraryConfig) => {
      // Mirror the original live path: keep the phase-1 config on `_libraryConfig` even
      // before the git upload resolves, so `shouldRequestSkippableSuites()` and the
      // skippable path's `_gitUploadPromise` await behave identically to the uncached flow.
      this._libraryConfig = this.filterConfiguration(libraryConfig)
      if (err) {
        return done(err, libraryConfig, this)
      }
      if (libraryConfig?.requireGit) {
        // If the backend requires git, wait for the upload to finish and request settings again
        this._gitUploadPromise.then(gitUploadError => {
          if (gitUploadError) {
            return done(gitUploadError, libraryConfig, this)
          }
          getLibraryConfigurationRequest(configuration, (finalErr, finalLibraryConfig) => {
            if (finalErr) {
              // Match the original live path: reset `_libraryConfig` from the final
              // (failed) response so stale phase-1 feature flags don't stay installed.
              // On error `finalLibraryConfig` is undefined, so this resolves to empty settings.
              this._libraryConfig = this.filterConfiguration(finalLibraryConfig)
              return done(finalErr, finalLibraryConfig, this)
            }
            writeToCache(cacheKey, finalLibraryConfig)
            done(null, finalLibraryConfig, this)
          })
        })
      } else {
        writeToCache(cacheKey, libraryConfig)
        done(null, libraryConfig, this)
      }
    })
  }

  // Takes into account potential kill switches
  filterConfiguration (remoteConfiguration = EMPTY_SETTINGS) {
    const { testOptimization } = this._config
    const {
      DD_CIVISIBILITY_EARLY_FLAKE_DETECTION_ENABLED: isEarlyFlakeDetectionAllowed,
      DD_CIVISIBILITY_FLAKY_RETRY_COUNT: flakyTestRetriesCount = 0,
      DD_CIVISIBILITY_FLAKY_RETRY_ENABLED: isFlakyTestRetriesAllowed,
      DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: isImpactedTestsAllowed,
      DD_TEST_EARLY_FLAKE_DETECTION_RETRY_COUNT: earlyFlakeDetectionRetryCount,
      DD_TEST_FAILED_TEST_REPLAY_ENABLED: isFailedTestReplayAllowed,
      DD_TEST_MANAGEMENT_ATTEMPT_TO_FIX_RETRIES: configuredAttemptToFixRetries = 0,
      DD_TEST_MANAGEMENT_ENABLED: isTestManagementAllowed,
    } = testOptimization

    const earlyFlakeDetectionRetryPolicy = earlyFlakeDetectionRetryCount === undefined
      ? remoteConfiguration.earlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY
      : createEfdRetryPolicy({
        '5s': earlyFlakeDetectionRetryCount,
        '10s': earlyFlakeDetectionRetryCount,
        '30s': earlyFlakeDetectionRetryCount,
        '5m': earlyFlakeDetectionRetryCount,
      })
    const testManagementAttemptToFixRetries =
      remoteConfiguration.testManagementAttemptToFixRetries ?? configuredAttemptToFixRetries

    const isFlakyTestRetriesEnabled =
      remoteConfiguration.isFlakyTestRetriesEnabled === true && isFlakyTestRetriesAllowed === true
    // Dynamic ATR only replaces the flat ATR policy when backend ATR is enabled.
    const isDynamicAtrEnabled = isFlakyTestRetriesEnabled && this._dynamicAtrEnabled
    let dynamicAtrBuckets
    if (isDynamicAtrEnabled) {
      // Resolve the backend fallback before local EFD overrides can reach any runner.
      const backendPolicy = remoteConfiguration.earlyFlakeDetectionRetryPolicy ?? EMPTY_EFD_RETRY_POLICY
      dynamicAtrBuckets = this._dynamicAtrBuckets ?? Object.freeze([
        ...backendPolicy.durationRetryCounts.map(({ retryCount }) => Math.max(1, retryCount)),
        1,
      ])
    }

    return Object.freeze({
      isCodeCoverageEnabled: remoteConfiguration.isCodeCoverageEnabled === true,
      isSuitesSkippingEnabled: remoteConfiguration.isSuitesSkippingEnabled === true,
      isItrEnabled: remoteConfiguration.isItrEnabled === true,
      requireGit: remoteConfiguration.requireGit === true,
      isEarlyFlakeDetectionEnabled:
        remoteConfiguration.isEarlyFlakeDetectionEnabled === true && isEarlyFlakeDetectionAllowed === true,
      earlyFlakeDetectionRetryPolicy,
      earlyFlakeDetectionFaultyThreshold: remoteConfiguration.earlyFlakeDetectionFaultyThreshold ?? 30,
      isFlakyTestRetriesEnabled,
      flakyTestRetriesCount,
      isDynamicAtrEnabled,
      dynamicAtrBuckets,
      isDiEnabled: remoteConfiguration.isDiEnabled === true && isFailedTestReplayAllowed === true,
      isKnownTestsEnabled: remoteConfiguration.isKnownTestsEnabled === true,
      isTestManagementEnabled:
        remoteConfiguration.isTestManagementEnabled === true && isTestManagementAllowed === true,
      testManagementAttemptToFixRetries,
      isImpactedTestsEnabled:
        remoteConfiguration.isImpactedTestsEnabled === true && isImpactedTestsAllowed === true,
      isCoverageReportUploadEnabled: remoteConfiguration.isCoverageReportUploadEnabled === true,
    })
  }

  _recordDynamicAtrTelemetry () {
    if (!this._hasRecordedDynamicAtrTelemetry && this._libraryConfig?.isDynamicAtrEnabled) {
      this._hasRecordedDynamicAtrTelemetry = true
      recordDynamicAtrRetries(this._dynamicAtrBuckets !== undefined)
    }
  }

  /**
   * Resolves once any shallow-history recovery during an in-flight git metadata upload has settled,
   * without waiting for subsequent packfile generation or upload.
   * Resolves immediately when no upload was started.
   *
   * @returns {Promise<void>}
   */
  waitForGitHistoryRecovery () {
    if (this.#gitUploadTimeoutId === undefined) {
      return Promise.resolve()
    }
    return this.#gitHistoryReadyPromise
  }

  sendGitMetadata (repositoryUrl, sha, gitRoot = process.cwd()) {
    this.#deferredGitUpload = undefined
    if (!this._config.testOptimization.DD_CIVISIBILITY_GIT_UPLOAD_ENABLED) {
      this._resolveGit()
      return
    }
    if (this.#gitUploadTimeoutId === null) return
    if (this.#gitUploadTimeoutId === undefined) {
      this.#gitUploadTimeoutId = setTimeout(() => {
        this._resolveGit(new Error('Timeout while uploading git metadata'))
      }, GIT_UPLOAD_TIMEOUT)
      this.#gitUploadTimeoutId.unref?.()
    }
    this._canUseCiVisProtocolPromise.then((canUseCiVisProtocol) => {
      if (!canUseCiVisProtocol) {
        this.#resolveGitHistoryReady()
        return
      }
      sendGitMetadataRequest(
        this._getApiUrl(),
        { isEvpProxy: !!this._isUsingEvpProxy, evpProxyPrefix: this.evpProxyPrefix },
        repositoryUrl,
        (err) => {
          if (err) {
            log.error('Error uploading git metadata', err)
          } else {
            log.debug('Successfully uploaded git metadata')
          }
          this._resolveGit(err)
        },
        sha,
        gitRoot,
        () => this.#resolveGitHistoryReady()
      )
    })
  }

  export (trace) {
    this.#resetFinalFlush()
    this.#exportTrace(trace)
  }

  /**
   * Exports spans that are not retained for late updates to session, module, or suite events.
   *
   * @param {Array<object>} trace
   */
  #exportTrace (trace) {
    // Until it's initialized, we just store the traces as is
    if (!this._isInitialized) {
      this._traceBuffer.push(trace)
      return
    }
    const isTestSessionTrace = getIsTestSessionTrace(trace)
    if (!this.canReportSessionTraces() && isTestSessionTrace) {
      const testTrace = []
      for (const span of trace) {
        if (!isTestSessionEvent(span)) testTrace.push(span)
      }
      if (testTrace.length > 0) this._export(testTrace)
      return
    }
    if (this._export(trace, undefined, undefined, isTestSessionTrace) === false && isTestSessionTrace) {
      this.#deferredTestSessionTraces.push(trace)
    }
  }

  /**
   * Retries session, module, and suite traces rejected by writer backpressure within the final deadline.
   *
   * @param {{ deadline?: number }} options final-flush options
   */
  #exportDeferredTestSessionTraces (options) {
    if (!this._writer || !this.canReportSessionTraces()) return

    let retainedCount = 0

    for (const trace of this.#deferredTestSessionTraces) {
      if (this._writer.append(trace, options) === false) {
        this.#deferredTestSessionTraces[retainedCount++] = trace
      }
    }
    this.#deferredTestSessionTraces.length = retainedCount
  }

  exportCoverage (formattedCoverage) {
    this.#resetFinalFlush()

    // Until it's initialized, we just store the coverages as is
    if (!this._isInitialized) {
      this._coverageBuffer.push(formattedCoverage)
      return
    }
    if (!this.canReportCodeCoverage()) {
      return
    }

    this._export(formattedCoverage, this._coverageWriter, '_coverageTimer')
  }

  formatLogMessage (testEnvironmentMetadata, logMessage) {
    const {
      [GIT_REPOSITORY_URL]: gitRepositoryUrl,
      [GIT_COMMIT_SHA]: gitCommitSha,
    } = testEnvironmentMetadata

    const { service, env, version } = this._config

    return {
      ...logMessage,
      ddtags: getLogTags(logMessage, { env, version }, gitRepositoryUrl, gitCommitSha),
      level: 'error',
      service,
      hostname,
      dd: {
        ...logMessage.dd,
        service,
        env,
        version,
      },
      ddsource: 'dd_debugger',
    }
  }

  // DI logs
  exportDiLogs (testEnvironmentMetadata, logMessage) {
    // TODO: could we lose logs if it's not initialized?
    if (!this._config.testOptimization.DD_TEST_FAILED_TEST_REPLAY_ENABLED ||
      !this._isInitialized || !this._canForwardLogs) {
      return
    }

    this.#resetFinalFlush()
    const appended = this._export(
      this.formatLogMessage(testEnvironmentMetadata, logMessage),
      this._logsWriter,
      '_logsTimer'
    )
    if (appended === false) {
      incrementCountMetric(
        TELEMETRY_ENDPOINT_PAYLOAD_DROPPED,
        { endpoint: 'di_logs', statusCode: undefined, errorType: 'encoder_limit' }
      )
    }
  }

  flush (done) {
    const isFinalFlush = typeof done === 'function'
    const onDone = done || (() => {})
    let finalFlush

    if (isFinalFlush && this.#finalFlush) {
      if (this.#finalFlush.completed) onDone(this.#finalFlush.error)
      else this.#finalFlush.callbacks.push(onDone)
      return
    }

    if (isFinalFlush && !this._isInitialized &&
      this._traceBuffer.length === 0 && this._coverageBuffer.length === 0 &&
      this.#deferredTestSuiteSpans.size === 0 && this.#deferredTestSessionTraces.length === 0 &&
      this.#pendingMediaUploads.size === 0) {
      this._initializationRequest?.controller.abort()
      onDone()
      return
    }

    if (isFinalFlush) {
      finalFlush = {
        callbacks: [onDone],
        completed: false,
        error: undefined,
      }
      this.#finalFlush = finalFlush
    }

    const deadline = isFinalFlush ? Date.now() + FINAL_FLUSH_TIMEOUT : undefined
    let hasCompleted = false
    let initializationTimeoutId
    let mediaTimeoutId
    let writersFlushed = false
    let writerFlushError

    const fallbackTimeoutId = isFinalFlush
      ? setTimeout(() => {
        complete(createFinalFlushTimeoutError())
      }, FINAL_FLUSH_TIMEOUT + FINAL_FLUSH_FALLBACK_DELAY)
      : undefined

    const complete = (error) => {
      if (hasCompleted) return
      hasCompleted = true
      clearTimeout(fallbackTimeoutId)
      clearTimeout(initializationTimeoutId)
      clearTimeout(mediaTimeoutId)
      this.#mediaFlushWaiters.delete(completeAfterMedia)
      if (error) log.error('Error flushing Test Optimization data', error)
      if (!isFinalFlush) {
        onDone(error)
        return
      }

      finalFlush.completed = true
      finalFlush.error = error
      const callbacks = finalFlush.callbacks
      finalFlush.callbacks = []
      for (const callback of callbacks) {
        try {
          callback(error)
        } catch (callbackError) {
          log.error('Error completing Test Optimization flush callback', callbackError)
        }
      }
    }

    const completeAfterMedia = () => {
      if (writersFlushed) complete(writerFlushError)
    }

    const onWritersFlushed = (error) => {
      writersFlushed = true
      writerFlushError = error
      if (isFinalFlush && this.#pendingMediaUploads.size !== 0) {
        this.#mediaFlushWaiters.add(completeAfterMedia)
        return
      }
      complete(error)
    }

    const flushWriters = () => {
      const options = deadline === undefined ? undefined : { deadline }
      if (isFinalFlush) {
        this.#exportDeferredTestSessionTraces(options)
      }

      const writers = [
        this._writer,
        this._coverageWriter,
        this._logsWriter,
      ].filter(Boolean)

      let remaining = writers.length
      let flushError

      if (remaining === 0) {
        onWritersFlushed()
        return
      }

      const onFlushComplete = (error) => {
        flushError ||= error
        remaining -= 1
        if (remaining === 0) onWritersFlushed(flushError)
      }

      for (const writer of writers) writer.flush(onFlushComplete, options)
    }

    if (isFinalFlush && this.#pendingMediaUploads.size !== 0) {
      mediaTimeoutId = setTimeout(() => {
        const error = createFinalFlushTimeoutError()
        for (const controller of this.#pendingMediaUploads) controller.abort(error)
      }, Math.max(0, deadline - Date.now()))
      mediaTimeoutId.unref?.()
    }

    if (isFinalFlush && this._initializationRequest) {
      const initializationRequest = this._initializationRequest
      const { controller } = initializationRequest
      initializationRequest.finalFlush = finalFlush
      initializationTimeoutId = setTimeout(() => {
        const error = createFinalFlushTimeoutError()
        if (initializationRequest.finalFlush === finalFlush) controller.abort(error)
        complete(error)
      }, Math.max(0, deadline - Date.now()))
    }

    if (!isFinalFlush) {
      if (this._isInitialized) flushWriters()
      else complete()
      return
    }

    if (this._isInitialized) {
      flushWriters()
      return
    }

    this._canUseCiVisProtocolPromise.then(() => {
      clearTimeout(initializationTimeoutId)
      if (!hasCompleted) flushWriters()
    })
  }

  /**
   * Allows later test activity to establish a new finalization boundary.
   *
   */
  #resetFinalFlush () {
    this.#finalFlush = undefined
  }

  exportUncodedCoverages () {
    for (const oldCoveragePayload of this._coverageBuffer) {
      this.exportCoverage(oldCoveragePayload)
    }
    this._coverageBuffer = []
  }

  _setUrl (url, coverageUrl = url) {
    try {
      url = new URL(url)
      coverageUrl = new URL(coverageUrl)
      this._url = url
      this._coverageUrl = coverageUrl
      this._writer.setUrl(url)
      this._coverageWriter.setUrl(coverageUrl)
    } catch (e) {
      log.error('Error setting CI exporter url', e)
    }
  }

  _getApiUrl () {
    return this._url
  }

  // By the time addMetadataTags is called, the agent info request might not have finished
  addMetadataTags (tags) {
    if (this._writer?.addMetadataTags) {
      this._writer.addMetadataTags(tags)
    } else {
      this._canUseCiVisProtocolPromise.then(() => {
        if (this._writer?.addMetadataTags) {
          this._writer.addMetadataTags(tags)
        }
      })
    }
  }

  /**
   * Uploads a single coverage report to the CI intake.
   * @param {object} options - Upload options
   * @param {string} options.filePath - Path to the coverage report file
   * @param {bigint} options.fileDevice - Device containing the discovered report
   * @param {bigint} options.fileInode - Inode of the discovered report
   * @param {string} options.format - Format of the coverage report
   * @param {object} options.testEnvironmentMetadata - Test environment metadata containing git/CI tags
   * @param {(error: Error|null) => void} callback - Callback function
   */
  uploadCoverageReport ({ filePath, fileDevice, fileInode, format, testEnvironmentMetadata }, callback) {
    if (!this._codeCoverageReportUrl) {
      return callback(new Error('Coverage report upload URL not configured'))
    }

    uploadCoverageReportRequest({
      filePath,
      fileDevice,
      fileInode,
      format,
      flags: this._coverageReportFlags,
      testEnvironmentMetadata,
      url: this._codeCoverageReportUrl,
      isEvpProxy: !!this._isUsingEvpProxy,
      evpProxyPrefix: this.evpProxyPrefix,
    }, callback)
  }

  /**
   * Returns whether the exporter can upload test failure screenshots.
   *
   */
  canUploadTestScreenshots () {
    return Boolean(this._testScreenshotUploadUrl) && this._isTestFailureScreenshotsEnabled
  }

  /**
   * Returns whether the exporter can upload test failure videos.
   *
   */
  canUploadTestVideos () {
    return Boolean(this._testScreenshotUploadUrl) && this._isTestFailureVideosEnabled
  }

  /**
   * Uploads a single test screenshot to the Test Optimization media intake.
   *
   * @param {object} options - Upload options
   * @param {string} [options.filePath] - Path to the screenshot file
   * @param {Buffer} [options.content] - In-memory screenshot content
   * @param {string} options.traceId - Test trace id used as the screenshot key
   * @param {string} options.idempotencyKey - Stable per-artifact key, reused on retry
   * @param {number} options.capturedAtMs - Capture time in epoch milliseconds
   * @param {AbortSignal} [options.signal] - Additional signal used to cancel the upload
   * @param {Function} callback - Callback function (err)
   */
  uploadTestScreenshot ({ filePath, content, traceId, idempotencyKey, capturedAtMs, signal }, callback) {
    if (!this._testScreenshotUploadUrl) {
      return callback(new Error('Test screenshot upload URL not configured'))
    }

    this.#uploadTestMedia(uploadTestScreenshotRequest, {
      filePath,
      content,
      traceId,
      idempotencyKey,
      capturedAtMs,
      signal,
    }, callback)
  }

  /**
   * Uploads a test-scoped failure video to the Test Optimization media intake.
   *
   * @param {object} options - Upload options
   * @param {string} options.filePath - Path to the video file
   * @param {string} options.traceId - Test trace id used as the media key
   * @param {string} options.idempotencyKey - Stable per-artifact key, reused on retry
   * @param {number} options.capturedAtMs - Capture time in epoch milliseconds
   * @param {AbortSignal} [options.signal] - Additional signal used to cancel the upload
   * @param {Function} callback - Callback function (err)
   */
  uploadTestVideo (options, callback) {
    if (!this._testScreenshotUploadUrl) {
      return callback(new Error('Test video upload URL not configured'))
    }

    this.#uploadTestMedia(uploadTestVideoRequest, options, callback, BACKGROUND_VIDEO_UPLOAD_TIMEOUT)
  }

  /**
   * Uploads a suite-scoped failure video to the Test Optimization media intake.
   *
   * @param {object} options - Upload options
   * @param {string} options.filePath - Path to the video file
   * @param {string} options.testSessionId - Test session id used as the media key
   * @param {string} options.testSuiteId - Test suite id used as the media key
   * @param {string} options.idempotencyKey - Stable per-artifact key, reused on retry
   * @param {number} options.capturedAtMs - Capture time in epoch milliseconds
   * @param {AbortSignal} [options.signal] - Additional signal used to cancel the upload
   * @param {Function} callback - Callback function (err)
   */
  uploadTestSuiteVideo (options, callback) {
    if (!this._testScreenshotUploadUrl) {
      return callback(new Error('Test suite video upload URL not configured'))
    }

    this.#uploadTestMedia(uploadTestSuiteVideoRequest, options, callback, BACKGROUND_VIDEO_UPLOAD_TIMEOUT)
  }

  /**
   * Starts and tracks one media upload so final flush waits for it.
   *
   * @param {Function} uploadRequest - Media request function
   * @param {object} uploadOptions - Media request options
   * @param {AbortSignal} [uploadOptions.signal] - Additional signal used to cancel the upload
   * @param {Function} callback - Callback function (err)
   * @param {number} [timeoutMs] - Maximum background upload duration
   */
  #uploadTestMedia (uploadRequest, uploadOptions, callback, timeoutMs = FINAL_FLUSH_TIMEOUT) {
    const { signal } = uploadOptions

    if (signal?.aborted) {
      const error = signal.reason || Object.assign(new Error('Test screenshot upload aborted'), { code: 'ABORT_ERR' })
      callback(error)
      return
    }
    this.#resetFinalFlush()
    const deadline = Date.now() + timeoutMs
    const controller = new AbortController()
    let settled = false
    const complete = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      signal?.removeEventListener('abort', onAbort)

      try {
        callback(error)
      } finally {
        this.#pendingMediaUploads.delete(controller)
        if (this.#pendingMediaUploads.size === 0) {
          const waiters = [...this.#mediaFlushWaiters]
          this.#mediaFlushWaiters.clear()
          for (const waiter of waiters) queueMicrotask(waiter)
        }
      }
    }
    const onAbort = () => {
      const error = signal.reason || Object.assign(new Error('Test screenshot upload aborted'), { code: 'ABORT_ERR' })
      controller.abort(error)
      complete(error)
    }

    const timeoutId = setTimeout(() => {
      const error = createFinalFlushTimeoutError()
      controller.abort(error)
      complete(error)
    }, Math.max(0, deadline - Date.now()))
    timeoutId.unref?.()

    this.#pendingMediaUploads.add(controller)
    signal?.addEventListener('abort', onAbort, { once: true })

    if (signal?.aborted) {
      onAbort()
      return
    }

    uploadRequest({
      ...uploadOptions,
      url: this._testScreenshotUploadUrl,
      isEvpProxy: !!this._isUsingEvpProxy,
      evpProxyPrefix: this.evpProxyPrefix,
      deadline,
      signal: controller.signal,
    }, complete)
  }
}

module.exports = CiVisibilityExporter
