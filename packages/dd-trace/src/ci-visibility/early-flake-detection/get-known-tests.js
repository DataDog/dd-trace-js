'use strict'

const getConfig = require('../../config')
const id = require('../../id')
const log = require('../../log')
const {
  incrementCountMetric,
  distributionMetric,
  monotonicNow,
  TELEMETRY_KNOWN_TESTS,
  TELEMETRY_KNOWN_TESTS_MS,
  TELEMETRY_KNOWN_TESTS_ERRORS,
  TELEMETRY_KNOWN_TESTS_RESPONSE_TESTS,
  TELEMETRY_KNOWN_TESTS_RESPONSE_BYTES,
  TELEMETRY_KNOWN_TESTS_PAGES_FETCHED,
  TELEMETRY_KNOWN_TESTS_TOTAL_FETCH_MS,
  TELEMETRY_KNOWN_TESTS_TOTAL_REQUEST_MS,
} = require('../../ci-visibility/telemetry')
const { getNumFromKnownTests } = require('../../plugins/util/test')
const request = require('../requests/request')
const { createApiRequestRoute } = require('../requests/route')
const {
  buildCacheKey,
  getApiRequestCacheScope,
  isCacheEnabled,
  writeToCache,
  withCache,
} = require('../requests/fs-cache')
const { validateKnownTestsResponse } = require('../test-optimization-http-cache-schema')

const KNOWN_TESTS_PATH = '/api/v2/ci/libraries/tests'
const MAX_KNOWN_TESTS_PAGES = 10_000

/**
 * Deep-merges page tests into aggregate.
 * Structure: { module: { suite: [testName, ...] } }
 *
 * @param {object | null} aggregate
 * @param {object | null} page
 * @returns {object | null}
 */
function mergeKnownTests (aggregate, page) {
  if (!page) return aggregate
  if (!aggregate) return page

  for (const [moduleName, suites] of Object.entries(page)) {
    if (!suites) continue

    if (!Object.hasOwn(aggregate, moduleName) || !aggregate[moduleName]) {
      aggregate[moduleName] = suites
      continue
    }

    const aggregateModule = aggregate[moduleName]
    for (const [suiteName, tests] of Object.entries(suites)) {
      if (!tests || tests.length === 0) continue

      if (Object.hasOwn(aggregateModule, suiteName) && Array.isArray(aggregateModule[suiteName])) {
        const existingTests = aggregateModule[suiteName]
        for (let i = 0; i < tests.length; i++) {
          existingTests.push(tests[i])
        }
      } else {
        aggregateModule[suiteName] = tests
      }
    }
  }

  return aggregate
}

/**
 * Validates that a filesystem-cached known tests payload has the expected shape.
 *
 * @param {unknown} data
 */
function isValidCachedKnownTests (data) {
  if (data === null) return true
  if (typeof data !== 'object' || Array.isArray(data)) return false
  for (const suites of Object.values(data)) {
    if (suites === null) continue
    if (typeof suites !== 'object' || Array.isArray(suites)) return false
    for (const tests of Object.values(suites)) {
      if (!Array.isArray(tests)) return false
      for (const testName of tests) {
        if (typeof testName !== 'string') return false
      }
    }
  }
  return true
}

function parseJsonResponse (rawJson) {
  return typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
}

function parseKnownTestsResponse (rawJson, options = {}) {
  const parsedResponse = parseJsonResponse(rawJson)
  if (options.validateRequiredFields) {
    validateKnownTestsResponse(parsedResponse)
  }
  const { data: { attributes: { tests } } } = parsedResponse
  return tests
}

/**
 * Builds the cross-process filesystem cache key for the known tests request.
 *
 * @param {object} params
 */
function buildKnownTestsCacheKey (params) {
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
  } = params
  return buildCacheKey('known-tests', [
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
    custom,
  ])
}

function getKnownTests (params, done) {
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
  } = params
  const route = createApiRequestRoute(getConfig(), { url, path: KNOWN_TESTS_PATH, isEvpProxy, evpProxyPrefix })
  if (!route) {
    return done(new Error('Known tests were not fetched because Datadog API key is not defined.'))
  }

  const cacheKey = isCacheEnabled() ? buildKnownTestsCacheKey(params) : null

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
      cacheKey: activeCacheKey,
    }, cb)
  }, done, undefined, isValidCachedKnownTests)
}

/**
 * Fetches known tests from the API with cursor-based pagination and writes the
 * result to cache on success.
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

  const configurations = {
    'os.platform': osPlatform,
    'os.version': osVersion,
    'os.architecture': osArchitecture,
    'runtime.name': runtimeName,
    'runtime.version': runtimeVersion,
    custom,
  }

  incrementCountMetric(TELEMETRY_KNOWN_TESTS)

  const startTime = monotonicNow()
  let aggregateTests = null
  let totalResponseBytes = 0
  let pageNumber = 0
  let totalRequestMs = 0

  function fetchPage (pageState) {
    pageNumber++

    if (pageNumber > MAX_KNOWN_TESTS_PAGES) {
      log.error('Known tests pagination exceeded maximum of %d pages. Aborting.', MAX_KNOWN_TESTS_PAGES)
      distributionMetric(TELEMETRY_KNOWN_TESTS_MS, {}, monotonicNow() - startTime)
      return done(new Error(`Known tests pagination exceeded maximum of ${MAX_KNOWN_TESTS_PAGES} pages`))
    }

    const pageInfo = pageState ? { page_state: pageState } : {}

    const data = JSON.stringify({
      data: {
        id: id().toString(10),
        type: 'ci_app_libraries_tests_request',
        attributes: {
          configurations,
          service,
          env,
          repository_url: repositoryUrl,
          sha,
          page_info: pageInfo,
        },
      },
    })

    const pageStartTime = monotonicNow()
    request(data, options, (err, res, statusCode) => {
      totalRequestMs += monotonicNow() - pageStartTime
      if (err) {
        distributionMetric(TELEMETRY_KNOWN_TESTS_MS, {}, monotonicNow() - startTime)
        incrementCountMetric(TELEMETRY_KNOWN_TESTS_ERRORS, { statusCode })
        return done(err)
      }

      try {
        totalResponseBytes += res.length

        const parsedResponse = parseJsonResponse(res)
        const pageTests = parseKnownTestsResponse(parsedResponse)
        const { page_info: responsePageInfo } = parsedResponse.data.attributes

        aggregateTests = mergeKnownTests(aggregateTests, pageTests)

        // Check if there are more pages
        if (responsePageInfo && responsePageInfo.has_next) {
          if (!responsePageInfo.cursor) {
            log.error(
              'Known tests response has has_next=true but no cursor on page %d. Aborting pagination.', pageNumber
            )
            distributionMetric(TELEMETRY_KNOWN_TESTS_MS, {}, monotonicNow() - startTime)
            return done(new Error('Known tests pagination: has_next=true but no cursor'))
          }
          return fetchPage(responsePageInfo.cursor)
        }

        // Done — no more pages
        distributionMetric(TELEMETRY_KNOWN_TESTS_MS, {}, monotonicNow() - startTime)
        const numTests = getNumFromKnownTests(aggregateTests)

        // Request time includes transport retries and backoff, but excludes parsing and merging pages.
        distributionMetric(TELEMETRY_KNOWN_TESTS_PAGES_FETCHED, {}, pageNumber)
        distributionMetric(TELEMETRY_KNOWN_TESTS_TOTAL_FETCH_MS, {}, monotonicNow() - startTime)
        distributionMetric(TELEMETRY_KNOWN_TESTS_TOTAL_REQUEST_MS, {}, totalRequestMs)

        distributionMetric(TELEMETRY_KNOWN_TESTS_RESPONSE_TESTS, {}, numTests)
        distributionMetric(TELEMETRY_KNOWN_TESTS_RESPONSE_BYTES, {}, totalResponseBytes)

        log.debug('Number of received known tests: %d', numTests)

        writeToCache(cacheKey, aggregateTests)

        done(null, aggregateTests)
      } catch (err) {
        distributionMetric(TELEMETRY_KNOWN_TESTS_MS, {}, monotonicNow() - startTime)
        done(err)
      }
    })
  }

  fetchPage(null)
}

module.exports = { buildKnownTestsCacheKey, getKnownTests, parseKnownTestsResponse }
