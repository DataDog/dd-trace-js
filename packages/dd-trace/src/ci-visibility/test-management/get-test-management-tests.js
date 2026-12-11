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
const { buildCacheKey, writeToCache, withCache } = require('../requests/fs-cache')
const { validateTestManagementTestsResponse } = require('../test-optimization-http-cache-schema')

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
    }
  }
  return true
}

function getTestManagementTests ({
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
}, done) {
  const effectiveSha = commitHeadSha || sha
  const cacheKeyParts = [effectiveSha, repositoryUrl, branch]
  if (testManagementModule !== undefined) cacheKeyParts.push(testManagementModule)
  const cacheKey = buildCacheKey('test-mgmt', cacheKeyParts)

  withCache(cacheKey, (activeCacheKey, cb) => {
    fetchFromApi({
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
      cacheKey: activeCacheKey,
    }, cb)
  }, done, undefined, isValidCachedTestManagementTests)
}

/**
 * Fetches test management tests from the API and writes the result to cache on success.
 *
 * @param {object} params
 * @param {string} params.url
 * @param {boolean} params.isEvpProxy
 * @param {string} params.evpProxyPrefix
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
  cacheKey,
}, done) {
  const path = '/api/v2/test/libraries/test-management/tests'
  const route = createApiRequestRoute(getConfig(), { url, path, isEvpProxy, evpProxyPrefix })
  if (!route) {
    return done(new Error('Test management tests were not fetched because Datadog API key is not defined.'))
  }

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
  getNumFromTestManagementTests, // Exported for later use in the cache
  getTestManagementTests,
  parseTestManagementTestsResponse,
}
