'use strict'

const rules = require('../vendor/dist/@datadog/openfeature-node-server/rules-based')

exports.configurationToString = rules.configurationToString
exports.ConfigurationFetchError = rules.ConfigurationFetchError
exports.fetchRulesConfiguration = rules.fetchRulesConfiguration
exports.configurationFromString = rules.configurationFromString
exports.configurationFromRulesBinary = rules.configurationFromRulesBinary
exports.DatadogCoreProvider = rules.DatadogCoreProvider
exports.ConfigurationPrecomputeError = rules.ConfigurationPrecomputeError
exports.precomputeConfiguration = rules.precomputeConfiguration
exports.fetchPrecomputedConfiguration = rules.fetchPrecomputedConfiguration
exports.ExperimentationOptOutMode = rules.ExperimentationOptOutMode

const helpers = require('../openfeature')
exports.getPrecomputedContext = helpers.getPrecomputedContext

/** @returns {import('./rules-based').DatadogTrackingHooks} */
exports.createDatadogExposureLoggingHook = function createDatadogExposureLoggingHook () {
  return require('../packages/dd-trace/src/openfeature/tracking-hooks').createDatadogExposureLoggingHook()
}

/** @returns {import('./rules-based').DatadogTrackingHooks} */
exports.createDatadogEvaluationLoggingHook = function createDatadogEvaluationLoggingHook () {
  return require('../packages/dd-trace/src/openfeature/tracking-hooks').createDatadogEvaluationLoggingHook()
}

/**
 * @param {...import('./rules-based').DatadogTrackingHooks} controllers - Controllers owned by the returned group
 * @returns {import('./rules-based').DatadogTrackingHooks}
 */
exports.composeDatadogTrackingHooks = function composeDatadogTrackingHooks (...controllers) {
  return require('../packages/dd-trace/src/openfeature/tracking-hooks').composeDatadogTrackingHooks(...controllers)
}
