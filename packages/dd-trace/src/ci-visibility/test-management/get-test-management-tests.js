'use strict'

const getConfig = require('../../config')
const id = require('../../id')
const log = require('../../log')
const {
  incrementCountMetric,
  distributionMetric,
  monotonicNow,
  TELEMETRY_TEST_MANAGEMENT_TESTS,
  TELEMETRY_TEST_MANAGEMENT_TESTS_MS,
  TELEMETRY_TEST_MANAGEMENT_TESTS_ERRORS,
  TELEMETRY_TEST_MANAGEMENT_TESTS_RESPONSE_TESTS,
  TELEMETRY_TEST_MANAGEMENT_TESTS_RESPONSE_BYTES,
} = require('../telemetry')
const request = require('../requests/request')
const { createApiRequestRoute } = require('../requests/route')
const {
  buildCacheKey,
  getApiRequestCacheScope,
  isCacheEnabled,
  writeToCache,
  withCache,
} = require('../requests/fs-cache')
const { validateTestManagementTestsResponse } = require('../test-optimization-http-cache-schema')

const TEST_MANAGEMENT_TESTS_PATH = '/api/v2/test/libraries/test-management/tests'

// Calculate the number of tests from the test management tests response, which has a shape like:
// { module: { suites: { suite: { tests: { testName: { properties: {...} } } } } } }
function getNumFromTestManagementTests (testManagementTests) {
  if (!testManagementTests) {
    return 0
  }

  let totalNumTests = 0

  for (const testModule of Object.values(testManagementTests)) {
    const { suites } = testModule
    if (!suites) continue
    for (const testSuite of Object.values(suites)) {
      const { tests } = testSuite
      if (!tests) continue
      totalNumTests += Object.keys(tests).length
    }
  }

  return totalNumTests
}

function parseJsonResponse (rawJson) {
  return typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
}

function parseTestManagementTestsResponse (rawJson, options = {}) {
  const parsedResponse = parseJsonResponse(rawJson)
  if (options.validateRequiredFields) {
    validateTestManagementTestsResponse(parsedResponse)
  }
  const { data: { attributes: { modules: testManagementTests } } } = parsedResponse
  return testManagementTests
}

/**
 * Validates that a filesystem-cached test management payload has the expected shape.
 *
 * @param {unknown} data
 */
function isValidCachedTestManagementTests (data) {
  if (data === null) return true
  if (typeof data !== 'object' || Array.isArray(data)) return false
  for (const testModule of Object.values(data)) {
    if (testModule === null || typeof testModule !== 'object' || Array.isArray(testModule)) return false
    if (testModule.suites === undefined || testModule.suites === null) continue
    if (typeof testModule.suites !== 'object' || Array.isArray(testModule.suites)) return false
    for (const testSuite of Object.values(testModule.suites)) {
      if (testSuite === null || typeof testSuite !== 'object' || Array.isArray(testSuite)) return false
      if (testSuite.tests === undefined || testSuite.tests === null) continue
      if (typeof testSuite.tests !== 'object' || Array.isArray(testSuite.tests)) return false
      for (const test of Object.values(testSuite.tests)) {
        if (test === null || typeof test !== 'object' || Array.isArray(test)) return false
        if (
          test.properties !== undefined &&
          (test.properties === null || typeof test.properties !== 'object' || Array.isArray(test.properties))
        ) {
          return false
        }
      }
    }
  }
  return true
}

/**
 * Builds the cross-process filesystem cache key for the test management tests request.
 *
 * @param {object} params
 */
function buildTestManagementCacheKey (params) {
  const {
    url,
    isEvpProxy,
    evpProxyPrefix,
    repositoryUrl,
    commitMessage,
    sha,
    commitHeadSha,
    commitHeadMessage,
    branch,
    testManagementModule,
  } = params
  const effectiveSha = commitHeadSha || sha
  const effectiveCommitMessage = commitHeadMessage || commitMessage
  const cacheKeyParts = [
    ...getApiRequestCacheScope({ url, isEvpProxy, evpProxyPrefix }),
    effectiveSha,
    repositoryUrl,
    branch,
    effectiveCommitMessage,
  ]
  if (testManagementModule !== undefined) cacheKeyParts.push(testManagementModule)
  return buildCacheKey('test-mgmt', cacheKeyParts)
}

function getTestManagementTests (params, done) {
  const {
    url,
    isEvpProxy,
    evpProxyPrefix,
    isGzipCompatible,
    repositoryUrl,
    commitMessage,
    sha,
    commitHeadSha,
    commitHeadMessage,
    branch,
    testManagementModule,
  } = params
  const route = createApiRequestRoute(getConfig(), {
    url,
    path: TEST_MANAGEMENT_TESTS_PATH,
    isEvpProxy,
    evpProxyPrefix,
  })
  if (!route) {
    return done(new Error('Test management tests were not fetched because Datadog API key is not defined.'))
  }

  const cacheKey = isCacheEnabled() ? buildTestManagementCacheKey(params) : null

  withCache(cacheKey, (activeCacheKey, cb) => {
    fetchFromApi({
      route,
      isGzipCompatible,
      repositoryUrl,
      commitMessage,
      sha,
      commitHeadSha,
      commitHeadMessage,
      branch,
      testManagementModule,
      cacheKey: activeCacheKey,
    }, cb)
  }, done, undefined, isValidCachedTestManagementTests)
}

/**
 * Fetches test management tests from the API and writes the result to cache on success.
 *
 * @param {object} params
 * @param {import('../requests/route').ApiRequestRoute} params.route
 * @param {boolean} params.isGzipCompatible
 * @param {string} params.repositoryUrl
 * @param {string} [params.commitMessage]
 * @param {string} params.sha
 * @param {string} [params.commitHeadSha]
 * @param {string} [params.commitHeadMessage]
 * @param {string} [params.branch]
 * @param {string} [params.testManagementModule]
 * @param {string | null} params.cacheKey
 * @param {Function} done
 */
function fetchFromApi ({
  route,
  isGzipCompatible,
  repositoryUrl,
  commitMessage,
  sha,
  commitHeadSha,
  commitHeadMessage,
  branch,
  testManagementModule,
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
      id: id().toString(10),
      type: 'ci_app_libraries_tests_request',
      attributes: {
        repository_url: repositoryUrl,
        commit_message: commitHeadMessage || commitMessage,
        sha: commitHeadSha || sha,
        branch,
        module: testManagementModule,
      },
    },
  })

  log.debug('Requesting test management tests: %s', data)

  incrementCountMetric(TELEMETRY_TEST_MANAGEMENT_TESTS)

  const startTime = monotonicNow()

  request(data, options, (err, res, statusCode) => {
    distributionMetric(TELEMETRY_TEST_MANAGEMENT_TESTS_MS, {}, monotonicNow() - startTime)
    if (err) {
      incrementCountMetric(TELEMETRY_TEST_MANAGEMENT_TESTS_ERRORS, { statusCode })
      done(err)
    } else {
      try {
        const testManagementTests = parseTestManagementTestsResponse(res)

        const numTests = getNumFromTestManagementTests(testManagementTests)

        distributionMetric(TELEMETRY_TEST_MANAGEMENT_TESTS_RESPONSE_TESTS, {}, numTests)
        distributionMetric(TELEMETRY_TEST_MANAGEMENT_TESTS_RESPONSE_BYTES, {}, res.length)

        log.debug('Test management tests received: %j', testManagementTests)

        writeToCache(cacheKey, testManagementTests)

        done(null, testManagementTests)
      } catch (err) {
        done(err)
      }
    }
  })
}

module.exports = {
  buildTestManagementCacheKey,
  getNumFromTestManagementTests, // Exported for later use in the cache
  getTestManagementTests,
  parseTestManagementTestsResponse,
}
