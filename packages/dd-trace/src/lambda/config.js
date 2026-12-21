'use strict'

const { getEnvironmentVariable } = require('../config/helper')

// The shim supplies its exported object so omitted options preserve its source mutation lifetime.
const defaultConfig = {
  apiKey: '',
  apiKeyKMS: '',
  apiKeySecretARN: '',
  autoPatchHTTP: true,
  captureLambdaPayload: false,
  captureLambdaPayloadMaxDepth: 10,
  createInferredSpan: true,
  debugLogging: false,
  encodeAuthorizerContext: true,
  decodeAuthorizerContext: true,
  enhancedMetrics: true,
  forceWrap: false,
  injectLogContext: true,
  logForwarding: false,
  mergeDatadogXrayTraces: false,
  shouldRetryMetrics: false,
  siteURL: '',
  minColdStartTraceDuration: 3,
  coldStartTraceSkipLib: '',
  localTesting: false,
  addSpanPointers: true,
  dataStreamsEnabled: false,
  appsecEnabled: false,
}

/**
 * @typedef {typeof defaultConfig & {
 *   logger?: object,
 *   traceExtractor?: import('../../../datadog-plugin-aws-lambda/src/context/types').ExtractorConfig['traceExtractor'],
 *   datadogLambdaVersion?: string
 * }} LambdaConfig
 */

/**
 * @typedef {object} ShimConfig
 * @property {LambdaConfig} defaultConfig Shim-owned exported defaults, shared with its public API.
 * @property {string} datadogLambdaVersion Raw shim package version.
 * @property {(name: string, fallback: string) => string} getEnvValue Source raw environment reader.
 * @property {Partial<LambdaConfig>} [userConfig] Original overrides, retained for core AppSec/DSM activation.
 */

/**
 * Preserves datadog-lambda-js's legacy coercions separately from core configuration parsing.
 * @param {Partial<LambdaConfig>} [userConfig] Raw wrapper overrides.
 * @param {LambdaConfig} [defaults] The shim's exported default object.
 * @param {(name: string, fallback: string) => string} [getEnvValue] Source raw reader, without core aliases.
 * @returns {LambdaConfig} Normalized source configuration.
 */
function getConfig (userConfig, defaults = defaultConfig, getEnvValue = getCoreEnvValue) {
  let config

  if (userConfig === undefined) {
    config = defaults
  } else {
    config = {
      ...defaults,
      ...userConfig,
    }
  }
  if (config.apiKey === '') {
    config.apiKey = getEnvValue('DD_API_KEY', '')
  }

  if (config.siteURL === '') {
    config.siteURL = getEnvValue('DD_SITE', 'datadoghq.com')
  }

  if (config.apiKeyKMS === '') {
    config.apiKeyKMS = getEnvValue('DD_KMS_API_KEY', '')
  }

  if (config.apiKeySecretARN === '') {
    config.apiKeySecretARN = getEnvValue('DD_API_KEY_SECRET_ARN', '')
  }

  if (userConfig === undefined || userConfig.injectLogContext === undefined) {
    const result = getEnvValue('DD_LOGS_INJECTION', 'true').toLowerCase()
    config.injectLogContext = result === 'true'
  }

  if (userConfig === undefined || userConfig.debugLogging === undefined) {
    // eslint-disable-next-line eslint-rules/eslint-env-aliases -- Preserve the shim's raw legacy name and precedence.
    const result = getEnvValue('DD_LOG_LEVEL', 'ERROR').toLowerCase()
    config.debugLogging = result === 'debug'
  }
  if (userConfig === undefined || userConfig.logForwarding === undefined) {
    const result = getEnvValue('DD_FLUSH_TO_LOG', 'false').toLowerCase()
    config.logForwarding = result === 'true'
  }
  if (userConfig === undefined || userConfig.enhancedMetrics === undefined) {
    const result = getEnvValue('DD_ENHANCED_METRICS', 'true').toLowerCase()
    config.enhancedMetrics = result === 'true'
  }
  if (userConfig === undefined || userConfig.mergeDatadogXrayTraces === undefined) {
    const result = getEnvValue('DD_MERGE_XRAY_TRACES', 'false').toLowerCase()
    config.mergeDatadogXrayTraces = result === 'true'
  }

  if (userConfig === undefined || userConfig.captureLambdaPayload === undefined) {
    const result = getEnvValue('DD_CAPTURE_LAMBDA_PAYLOAD', 'false').toLowerCase()
    config.captureLambdaPayload = result === 'true'
  }

  if (userConfig === undefined || userConfig.createInferredSpan === undefined) {
    const result = getEnvValue('DD_TRACE_MANAGED_SERVICES', 'true').toLowerCase()
    config.createInferredSpan = result === 'true'
  }

  if (userConfig === undefined || userConfig.encodeAuthorizerContext === undefined) {
    const result = getEnvValue('DD_ENCODE_AUTHORIZER_CONTEXT', 'true').toLowerCase()
    config.encodeAuthorizerContext = result === 'true'
  }

  if (userConfig === undefined || userConfig.decodeAuthorizerContext === undefined) {
    const result = getEnvValue('DD_DECODE_AUTHORIZER_CONTEXT', 'true').toLowerCase()
    config.decodeAuthorizerContext = result === 'true'
  }

  if (userConfig === undefined || userConfig.minColdStartTraceDuration === undefined) {
    config.minColdStartTraceDuration = Number(getEnvValue('DD_MIN_COLD_START_DURATION', '3'))
  }

  if (userConfig === undefined || userConfig.minColdStartTraceDuration === undefined) {
    config.coldStartTraceSkipLib = getEnvValue('DD_COLD_START_TRACE_SKIP_LIB', './opentracing/tracer')
  }

  if (userConfig === undefined || userConfig.captureLambdaPayloadMaxDepth === undefined) {
    config.captureLambdaPayloadMaxDepth = Number(getEnvValue('DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH', '10'))
  }

  // DD_LOCAL_TESTING was retired; retain only the exported default field for shim compatibility.

  if (userConfig === undefined || userConfig.addSpanPointers === undefined) {
    const result = getEnvValue('DD_TRACE_AWS_ADD_SPAN_POINTERS', 'true').toLowerCase()
    config.addSpanPointers = result === 'true'
  }

  if (userConfig === undefined || userConfig.dataStreamsEnabled === undefined) {
    const result = getEnvValue('DD_DATA_STREAMS_ENABLED', 'false').toLowerCase()
    const validEnabledValues = new Set(['true', '1', 'yes', 'y', 'on'])
    config.dataStreamsEnabled = validEnabledValues.has(result)
  }

  if (userConfig === undefined || userConfig.appsecEnabled === undefined) {
    const result = getEnvValue('DD_APPSEC_ENABLED', 'false').toLowerCase()
    config.appsecEnabled = result === 'true' || result === '1'
  }

  return config
}

/**
 * @param {string} name Environment-variable name.
 * @param {string} fallback Value used only when the variable is undefined.
 */
function getCoreEnvValue (name, fallback) {
  return getEnvironmentVariable(name) ?? fallback
}

module.exports = { getConfig }
