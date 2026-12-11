'use strict'

// Keep this require static so file tracers can discover the vendored SDK.
const sdk = require('./vendor/dist/@datadog/openfeature-node-server')

exports.configurationFromString = sdk.configurationFromString
exports.configurationToString = sdk.configurationToString
exports.getPrecomputedContext = sdk.getPrecomputedContext
exports.ConfigurationFetchError = sdk.ConfigurationFetchError
exports.fetchPrecomputedConfiguration = sdk.fetchPrecomputedConfiguration
exports.ExperimentationOptOutMode = sdk.ExperimentationOptOutMode
