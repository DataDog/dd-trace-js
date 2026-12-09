'use strict'

const getConfig = require('../../config')
const { buildCacheKey, getApiRequestCacheScope } = require('../requests/fs-cache')

/**
 * Builds the cross-process filesystem cache key for the settings request from the
 * request configuration. The key also isolates the tracer version, backend route,
 * API key, CI run attempt, and local flags applied while parsing the response.
 *
 * @param {object} configuration - Request configuration for the settings endpoint.
 */
function buildSettingsCacheKey (configuration) {
  const { testOptimization } = getConfig()
  return buildCacheKey('settings', [
    ...getApiRequestCacheScope(configuration),
    configuration.sha,
    configuration.service,
    configuration.env,
    configuration.repositoryUrl,
    configuration.branch,
    configuration.tag,
    configuration.testLevel,
    configuration.osPlatform,
    configuration.osVersion,
    configuration.osArchitecture,
    configuration.runtimeName,
    configuration.runtimeVersion,
    configuration.custom,
    testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_COVERAGE,
    testOptimization.DD_CIVISIBILITY_DANGEROUSLY_FORCE_TEST_SKIPPING,
    testOptimization.DD_CIVISIBILITY_CODE_COVERAGE_REPORT_UPLOAD_ENABLED,
  ])
}

module.exports = buildSettingsCacheKey
