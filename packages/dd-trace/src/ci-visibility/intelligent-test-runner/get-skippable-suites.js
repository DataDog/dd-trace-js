'use strict'

const getConfig = require('../../config')
const log = require('../../log')
const {
  incrementCountMetric,
  distributionMetric,
  monotonicNow,
  TELEMETRY_ITR_SKIPPABLE_TESTS,
  TELEMETRY_ITR_SKIPPABLE_TESTS_MS,
  TELEMETRY_ITR_SKIPPABLE_TESTS_ERRORS,
  TELEMETRY_ITR_SKIPPABLE_TESTS_RESPONSE_SUITES,
  TELEMETRY_ITR_SKIPPABLE_TESTS_RESPONSE_TESTS,
  TELEMETRY_ITR_SKIPPABLE_TESTS_RESPONSE_BYTES,
} = require('../../ci-visibility/telemetry')
const request = require('../requests/request')
const { createApiRequestRoute } = require('../requests/route')
const {
  buildCacheKey,
  getApiRequestCacheScope,
  isCacheEnabled,
  readFromCache,
  writeToCache,
  withCache,
} = require('../requests/fs-cache')
const { validateSkippableTestsResponse } = require('../test-optimization-http-cache-schema')

const SKIPPABLE_SUITES_PATH = '/api/v2/ci/tests/skippable'

function parseJsonResponse (rawJson) {
  return typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
}

function parseSkippableSuitesResponse (
  rawJson,
  {
    testLevel = 'suite',
    isCoverageReportUploadEnabled = false,
    isLineCoverageSupported = true,
    validateRequiredFields = false,
  } = {}
) {
  const parsedResponse = parseJsonResponse(rawJson)
  if (validateRequiredFields) {
    validateSkippableTestsResponse(parsedResponse)
  }
  let coverage
  const coverageByFilename = parsedResponse.meta?.coverage
  if (coverageByFilename) {
    for (const [filename, bitmap] of Object.entries(coverageByFilename)) {
      coverage ??= {}
      coverage[filename.replaceAll('\\', '/')] = bitmap
    }
  }

  const skippableItems = parsedResponse
    .data
    .filter(({ type }) => type === testLevel)
  const skippableSuites = []
  let numExcludedByMissingLineCoverage = 0
  for (const {
    attributes: {
      suite,
      name,
      _is_missing_line_code_coverage: isMissingLineCodeCoverage,
    },
  } of skippableItems) {
    // Only reject candidates without backend line coverage when we need that coverage to backfill reports.
    if (isCoverageReportUploadEnabled && isLineCoverageSupported && isMissingLineCodeCoverage) {
      numExcludedByMissingLineCoverage++
      continue
    }

    skippableSuites.push(testLevel === 'suite' ? suite : { suite, name })
  }
  const correlationId = parsedResponse.meta?.correlation_id

  return {
    skippableSuites,
    correlationId,
    coverage,
    numReceivedSkippableItems: skippableItems.length,
    numExcludedByMissingLineCoverage,
  }
}

/**
 * Logs how missing line coverage affected the skippable candidates without logging their contents.
 *
 * @param {{
 *   skippableSuites: Array<string|{suite: string, name: string}>,
 *   numReceivedSkippableItems?: number,
 *   numExcludedByMissingLineCoverage?: number
 * }} result - Parsed skippable response.
 * @param {'suite'|'test'} testLevel - Test optimization skipping level.
 * @param {boolean} shouldConsiderLineCoverage - Whether line coverage can affect suite skipping.
 */
function logSkippableSuitesResponse (result, testLevel, shouldConsiderLineCoverage) {
  if (!shouldConsiderLineCoverage || result.numReceivedSkippableItems === undefined) {
    log.debug('Number of received skippable %ss: %d', testLevel, result.skippableSuites.length)
    return
  }

  log.debug(
    'Received %d skippable %s candidates; excluded %d because line coverage is missing; %d remain.',
    result.numReceivedSkippableItems,
    testLevel,
    result.numExcludedByMissingLineCoverage,
    result.skippableSuites.length
  )
  if (
    result.numReceivedSkippableItems > 0 &&
    result.numExcludedByMissingLineCoverage === result.numReceivedSkippableItems
  ) {
    log.warn(
      'All %d skippable %s candidates were excluded: coverage upload is enabled but line coverage is missing.',
      result.numReceivedSkippableItems,
      testLevel
    )
  }
}

/**
 * Validates that a filesystem-cached skippable suites payload has the expected shape.
 *
 * @param {unknown} data
 * @param {'suite'|'test'} testLevel
 */
function isValidCachedSkippableSuites (data, testLevel) {
  if (
    data === null ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    !Array.isArray(data.skippableSuites)
  ) {
    return false
  }
  for (const item of data.skippableSuites) {
    if (testLevel === 'suite') {
      if (typeof item !== 'string') return false
    } else if (
      item === null ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof item.suite !== 'string' ||
      typeof item.name !== 'string'
    ) {
      return false
    }
  }
  if (data.correlationId !== undefined && typeof data.correlationId !== 'string') return false
  if (data.coverage !== undefined) {
    if (data.coverage === null || typeof data.coverage !== 'object' || Array.isArray(data.coverage)) {
      return false
    }
    for (const bitmap of Object.values(data.coverage)) {
      if (typeof bitmap !== 'string') return false
    }
  }
  if (
    data.numReceivedSkippableItems !== undefined &&
    (!Number.isSafeInteger(data.numReceivedSkippableItems) || data.numReceivedSkippableItems < 0)
  ) {
    return false
  }
  if (
    data.numExcludedByMissingLineCoverage !== undefined &&
    (!Number.isSafeInteger(data.numExcludedByMissingLineCoverage) || data.numExcludedByMissingLineCoverage < 0)
  ) {
    return false
  }
  return true
}

/**
 * Builds the cross-process filesystem cache key for the skippable suites request.
 *
 * @param {object} params
 */
function buildSkippableSuitesCacheKey (params) {
  const {
    url,
    isEvpProxy,
    evpProxyPrefix,
    env,
    service,
    repositoryUrl,
    sha,
    osVersion,
    osPlatform,
    osArchitecture,
    runtimeName,
    runtimeVersion,
    custom,
    testLevel = 'suite',
    isCoverageReportUploadEnabled = false,
    isLineCoverageSupported = true,
  } = params
  const shouldConsiderLineCoverage = Boolean(isCoverageReportUploadEnabled && isLineCoverageSupported)
  return buildCacheKey('skippable', [
    ...getApiRequestCacheScope({ url, isEvpProxy, evpProxyPrefix }),
    sha,
    service,
    env,
    repositoryUrl,
    osPlatform,
    osVersion,
    osArchitecture,
    runtimeName,
    runtimeVersion,
    testLevel,
    custom,
    shouldConsiderLineCoverage,
  ])
}

/**
 * Attempts a fast-path read of valid skippable suites from the filesystem cache.
 *
 * @param {object} params
 * @returns {{
 *   skippableSuites: Array<string|{suite: string, name: string}>,
 *   correlationId?: string,
 *   coverage?: Record<string, string>,
 *   numReceivedSkippableItems?: number,
 *   numExcludedByMissingLineCoverage?: number
 * } | undefined}
 */
function readCachedSkippableSuites (params) {
  if (!isCacheEnabled()) return
  const route = createApiRequestRoute(getConfig(), {
    url: params.url,
    path: SKIPPABLE_SUITES_PATH,
    isEvpProxy: params.isEvpProxy,
    evpProxyPrefix: params.evpProxyPrefix,
  })
  if (!route) return

  const testLevel = params.testLevel ?? 'suite'
  const cacheKey = buildSkippableSuitesCacheKey(params)
  const cached = readFromCache(cacheKey, undefined, data => isValidCachedSkippableSuites(data, testLevel))
  return cached?.data
}

/**
 * Checks whether a valid skippable suites entry already exists in the filesystem cache.
 *
 * @param {object} params
 */
function hasValidCachedSkippableSuites (params) {
  return readCachedSkippableSuites(params) !== undefined
}

function getSkippableSuites (params, done) {
  const {
    url,
    isEvpProxy,
    evpProxyPrefix,
    isGzipCompatible,
    env,
    service,
    repositoryUrl,
    sha,
    osVersion,
    osPlatform,
    osArchitecture,
    runtimeName,
    runtimeVersion,
    custom,
    testLevel = 'suite',
    isCoverageReportUploadEnabled = false,
    isLineCoverageSupported = true,
  } = params
  const route = createApiRequestRoute(getConfig(), { url, path: SKIPPABLE_SUITES_PATH, isEvpProxy, evpProxyPrefix })
  if (!route) {
    return done(new Error('Skippable suites were not fetched because Datadog API key is not defined.'))
  }

  const shouldConsiderLineCoverage = Boolean(isCoverageReportUploadEnabled && isLineCoverageSupported)
  const cacheKey = isCacheEnabled() ? buildSkippableSuitesCacheKey(params) : null

  withCache(cacheKey, (activeCacheKey, cb) => {
    fetchFromApi({
      route,
      isGzipCompatible,
      env,
      service,
      repositoryUrl,
      sha,
      osVersion,
      osPlatform,
      osArchitecture,
      runtimeName,
      runtimeVersion,
      custom,
      testLevel,
      isCoverageReportUploadEnabled,
      isLineCoverageSupported,
      cacheKey: activeCacheKey,
    }, cb)
  }, (err, data) => {
    if (err) return done(err)
    logSkippableSuitesResponse(
      data,
      testLevel,
      shouldConsiderLineCoverage
    )
    done(null, data.skippableSuites, data.correlationId, data.coverage)
  }, undefined, data => isValidCachedSkippableSuites(data, testLevel))
}

/**
 * Fetches skippable suites from the API and writes the result to cache on success.
 *
 * @param {object} params
 * @param {import('../requests/route').ApiRequestRoute} params.route
 * @param {boolean} params.isGzipCompatible
 * @param {string} params.env
 * @param {string} params.service
 * @param {string} params.repositoryUrl
 * @param {string} params.sha
 * @param {string} params.osVersion
 * @param {string} params.osPlatform
 * @param {string} params.osArchitecture
 * @param {string} params.runtimeName
 * @param {string} params.runtimeVersion
 * @param {object} [params.custom]
 * @param {string} [params.testLevel]
 * @param {boolean} [params.isCoverageReportUploadEnabled]
 * @param {boolean} [params.isLineCoverageSupported]
 * @param {string | null} params.cacheKey
 * @param {Function} done
 */
function fetchFromApi ({
  route,
  isGzipCompatible,
  env,
  service,
  repositoryUrl,
  sha,
  osVersion,
  osPlatform,
  osArchitecture,
  runtimeName,
  runtimeVersion,
  custom,
  testLevel,
  isCoverageReportUploadEnabled,
  isLineCoverageSupported,
  cacheKey,
}, done) {
  const options = {
    ...route,
    method: 'POST',
    headers: {
      ...route.headers,
      'Content-Type': 'application/json',
    },
    timeout: 20_000,
  }

  if (isGzipCompatible) {
    options.headers['accept-encoding'] = 'gzip'
  }

  const data = JSON.stringify({
    data: {
      type: 'test_params',
      attributes: {
        test_level: testLevel,
        configurations: {
          'os.platform': osPlatform,
          'os.version': osVersion,
          'os.architecture': osArchitecture,
          'runtime.name': runtimeName,
          'runtime.version': runtimeVersion,
          custom,
        },
        service,
        env,
        repository_url: repositoryUrl,
        sha,
      },
    },
  })
  incrementCountMetric(TELEMETRY_ITR_SKIPPABLE_TESTS)

  const startTime = monotonicNow()

  request(data, options, (err, res, statusCode) => {
    distributionMetric(TELEMETRY_ITR_SKIPPABLE_TESTS_MS, {}, monotonicNow() - startTime)
    if (err) {
      incrementCountMetric(TELEMETRY_ITR_SKIPPABLE_TESTS_ERRORS, { statusCode })
      done(err)
    } else {
      try {
        const parsedResponse = parseJsonResponse(res)
        const result = parseSkippableSuitesResponse(parsedResponse, {
          testLevel,
          isCoverageReportUploadEnabled,
          isLineCoverageSupported,
          validateRequiredFields: true,
        })
        const skippableItems = parsedResponse.data.filter(({ type }) => type === testLevel)
        incrementCountMetric(
          testLevel === 'test'
            ? TELEMETRY_ITR_SKIPPABLE_TESTS_RESPONSE_TESTS
            : TELEMETRY_ITR_SKIPPABLE_TESTS_RESPONSE_SUITES,
          {},
          skippableItems.length
        )
        distributionMetric(TELEMETRY_ITR_SKIPPABLE_TESTS_RESPONSE_BYTES, {}, res.length)

        writeToCache(cacheKey, result)

        done(null, result)
      } catch (err) {
        done(err)
      }
    }
  })
}

module.exports = {
  buildSkippableSuitesCacheKey,
  getSkippableSuites,
  hasValidCachedSkippableSuites,
  logSkippableSuitesResponse,
  parseSkippableSuitesResponse,
  readCachedSkippableSuites,
}
