'use strict'

const { normalizeService } = require('../config/normalize-service')
const { createSiteUrl } = require('../exporters/common/url')
const log = require('../log')
const { warnRemoteConfigFlagSelection, withFlagSelection } = require('./flag-selection')

const DEFAULT_AGENTLESS_PATH = '/api/v2/feature-flagging/config/rules-based/server'
const DEPENDENT_FLAGS_CAPABILITY = 'cap_dependent-flags-variant-key'
const MAX_POLL_INTERVAL_SECONDS = 60 * 60
const AGENTLESS_START_MESSAGE = 'Feature Flags: starting agentless configuration source at %s ' +
  '(%s endpoint, poll interval %ds, request timeout %ds, DD-API-KEY header %s)'
const REMOTE_CONFIG_DISABLED_WARNING = 'Feature Flags: configuration source is remote_config but Remote ' +
  'Configuration is disabled; flag evaluations will return their default values. Set ' +
  'DD_REMOTE_CONFIGURATION_ENABLED=true or DD_FEATURE_FLAGS_CONFIGURATION_SOURCE=agentless'
const USAGE_SERVICE_REJECTED_MESSAGE =
  'Feature Flags: service %s has no normalized name; DD-Service header not sent'
const MISSING_API_KEY_MESSAGE = 'DD_API_KEY is required for the default Datadog Feature Flagging endpoint; ' +
  'set DD_API_KEY, set DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL, or set ' +
  'DD_FEATURE_FLAGS_CONFIGURATION_SOURCE=remote_config to load flags through the Datadog Agent'

/**
 * @typedef {import('@datadog/openfeature-node-server').UniversalFlagConfigurationV1} UniversalFlagConfiguration
 */

/**
 * Creates the agentless source when it is the selected configuration source.
 *
 * Throws when the agentless source is selected but cannot start, so the provider can fail initialization.
 *
 * @param {import('../config/config-base')} config
 * @param {(configuration: UniversalFlagConfiguration) => void} applyConfiguration
 */
function create (config, applyConfiguration) {
  const {
    DD_FEATURE_FLAGS_CONFIGURATION_SOURCE: source,
    DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_BASE_URL: baseUrl,
    DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_POLL_INTERVAL_SECONDS: pollIntervalSeconds,
    DD_FEATURE_FLAGS_CONFIGURATION_SOURCE_AGENTLESS_REQUEST_TIMEOUT_SECONDS: requestTimeoutSeconds,
    DD_FEATURE_FLAGS_ENABLED: enabled,
    flagSelection,
  } = config.featureFlags

  if (!enabled) return

  if (source !== 'agentless') {
    log.debug('Feature Flags: configuration source is %s, not agentless; skipping agentless setup', source)
    if (source === 'remote_config') {
      if (!config.remoteConfig?.DD_REMOTE_CONFIGURATION_ENABLED) log.warn(REMOTE_CONFIG_DISABLED_WARNING)
      warnRemoteConfigFlagSelection(flagSelection)
    }
    return
  }

  const hasCustomEndpoint = Boolean(baseUrl?.trim())

  if (!hasCustomEndpoint && !config.DD_API_KEY?.trim()) {
    throw new Error(MISSING_API_KEY_MESSAGE)
  }

  const AgentlessConfigurationSource = require('./agentless_configuration_source')
  const resolvedEndpoint = endpoint(config, baseUrl)
  setQueryParameterPreservingRawQuery(resolvedEndpoint, DEPENDENT_FLAGS_CAPABILITY, 'v1')
  const selectedEndpoint = withFlagSelection(resolvedEndpoint, flagSelection)
  const effectivePollIntervalSeconds = Math.min(pollIntervalSeconds, MAX_POLL_INTERVAL_SECONDS)
  log.debug(
    AGENTLESS_START_MESSAGE,
    redactedUrl(resolvedEndpoint),
    hasCustomEndpoint ? 'custom' : 'default',
    effectivePollIntervalSeconds,
    requestTimeoutSeconds,
    hasCustomEndpoint ? 'not sent' : 'sent'
  )
  return new AgentlessConfigurationSource({
    endpoint: selectedEndpoint ?? resolvedEndpoint,
    flagSelectionSent: selectedEndpoint !== undefined,
    pollIntervalMs: effectivePollIntervalSeconds * 1000,
    requestTimeoutMs: requestTimeoutSeconds * 1000,
    apiKey: hasCustomEndpoint ? undefined : config.DD_API_KEY,
    env: config.resource.DD_ENV,
    service: usageService(config.resource.DD_SERVICE),
  }, applyConfiguration)
}

/**
 * Sets an SDK-owned query parameter without reserializing unrelated custom
 * endpoint parameters, which may contain byte-sensitive proxy signatures.
 *
 * @param {URL} url
 * @param {string} name
 * @param {string} value
 */
function setQueryParameterPreservingRawQuery (url, name, value) {
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : url.search
  const querySegments = rawQuery === '' ? [] : rawQuery.split('&')
  const retainedSegments = querySegments.filter((segment) => {
    const rawName = segment.split('=', 1)[0]
    try {
      return decodeURIComponent(rawName.replaceAll('+', ' ')) !== name
    } catch {
      return true
    }
  })
  retainedSegments.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
  url.search = `?${retainedSegments.join('&')}`
}

/**
 * Builds the agentless rules-based server endpoint.
 *
 * A configured URL with a non-root path is treated as the exact endpoint. A
 * configured origin (or root URL) receives the standard rules-based server
 * path.
 *
 * @param {import('../config/config-base')} config - Tracer configuration.
 * @param {string | undefined} configuredBaseUrl - Optional endpoint or origin override.
 * @returns {URL} Agentless endpoint.
 */
function endpoint (config, configuredBaseUrl) {
  const configured = configuredBaseUrl?.trim()

  if (!configured) {
    const url = createSiteUrl(config.agent.DD_SITE, 'ufc-server.ff-cdn')
    if (url === undefined) throw new Error('Invalid DD_SITE for Feature Flagging agentless configuration')
    url.pathname = DEFAULT_AGENTLESS_PATH
    if (config.resource.DD_ENV) url.searchParams.set('dd_env', config.resource.DD_ENV)
    return url
  }

  let url
  try {
    url = new URL(configured)
  } catch {
    throw new Error('Invalid Feature Flagging agentless URL')
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Feature Flagging agentless URL must use HTTP or HTTPS')
  }
  if (url.pathname === '' || url.pathname === '/') {
    url.pathname = DEFAULT_AGENTLESS_PATH
  }

  return url
}

/**
 * Selects the DD-Service value: the tracer service, normalized with the same function as the inferred service. For
 * example, `My Service` becomes `my_service`.
 *
 * If nothing is left of the normalized name, no value is sent. The normalized name has only ASCII characters, so
 * Node.js cannot throw on the header. The tracer service itself does not change. The CDN alone decides which values it
 * uses.
 *
 * @param {string | undefined} service - Tracer service name.
 */
function usageService (service) {
  const name = normalizeService(service)
  if (service && !name) log.debug(USAGE_SERVICE_REJECTED_MESSAGE, service)
  return name || undefined
}

/**
 * Drops everything but the origin; a custom base URL may embed a signed token in its path.
 *
 * @param {URL} url
 */
function redactedUrl (url) {
  return `${url.protocol}//${url.host}`
}

module.exports = {
  create,
}
