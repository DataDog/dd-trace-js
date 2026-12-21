'use strict'

const { version } = require('cypress/package.json')

const exposedEnvironmentVariables = [
  'MATCHED_NATIVE_HOOKS',
  'BASE_URL_SECOND',
  'DYNAMIC_ATR_DURATION_MS',
  'EARLY_BEFORE_EACH_FAILURE',
  'ENABLE_INCOMPATIBLE_PLUGIN',
  'EXCLUSIONS_MODE',
  'EXPECTED_ATTEMPT',
  'FLAKY_PASS_ATTEMPT',
  'MISSING_CY_NOW',
  'PAIRED_AFTER_EACH_REQUIRES_BEFORE_EACH',
  'PENDING_LEDGER_URL',
  'ROOT_SETUP_MODE',
  'RUM_COOKIE_FAILURE',
  'RUM_COOKIE_STALE_TEST',
  'RUM_LOG_FAILURE',
  'SHOULD_ALWAYS_PASS',
  'SHOULD_FAIL_FIRST',
  'SHOULD_FAIL_SOMETIMES',
]

const useExpose = Number(version.split('.')[0]) >= 16

/**
 * @param {Record<string, unknown>} [additionalValues] Additional public test values
 * @returns {{ env: Record<string, unknown> }|{ expose: Record<string, unknown> }} Cypress configuration
 */
module.exports = function getCypressTestEnvironment (additionalValues = {}) {
  const values = { ...additionalValues }

  for (const name of exposedEnvironmentVariables) {
    const value = process.env[`CYPRESS_${name}`]
    if (value !== undefined) {
      values[name] = value
    }
  }

  return useExpose ? { expose: values } : { env: values }
}
