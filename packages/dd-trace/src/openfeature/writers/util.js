'use strict'

const { channel } = require('dc-polyfill')

const {
  EVP_EVENT_PLATFORM_SUBDOMAIN,
  EVP_ORIGIN_HEADER_NAME,
  EVP_ORIGIN_VERSION_HEADER_NAME,
  EVP_PROXY_PATH_V2,
  EVP_PROXY_PATH_V4,
  EVP_SUBDOMAIN_HEADER_NAME,
} = require('../../evp_proxy/constants')
const { createDirectEVPRoute } = require('../../evp_proxy/direct')
const { discoverEVPProxy } = require('../../evp_proxy/discovery')
const logger = require('../../log')
const { isFrozenError } = require('../../microvm-lifecycle')

const ROUTE_DISCOVERY_COOLDOWN_MS = 60_000
const REQUIRED_LOCAL_HEADERS = [EVP_ORIGIN_HEADER_NAME, EVP_ORIGIN_VERSION_HEADER_NAME]
const STOP_NOOP = () => {}
const thawChannel = channel('datadog:microvm:thaw')

/**
 * @typedef {(enabled: boolean, route?: import('./flag-evaluations').FlagEvaluationRoute) => void} DeliverySubscriber
 */
/**
 * @typedef {object} DeliveryStrategy
 * @property {Set<{notify: DeliverySubscriber}>} subscribers
 * @property {() => void} stop
 * @property {[boolean, import('./flag-evaluations').FlagEvaluationRoute?]} [result]
 */
/** @type {WeakMap<import('../../config/config-base'), DeliveryStrategy>} */
const deliveryStrategies = new WeakMap()

let missingRouteWarningLogged = false

/**
 * Logs the unavailable event-delivery warning once.
 *
 */
function warnEventDeliveryUnavailable () {
  if (missingRouteWarningLogged) return
  missingRouteWarningLogged = true
  logger.warn(
    'Feature Flags event delivery is disabled because no compatible local EVP route or direct intake ' +
    'credentials are available.'
  )
}

/**
 * Runs `retry` once on the next MicroVM thaw. A discovery refused by the snapshot freeze says
 * nothing about the receiver, and a route chosen from it would be copied into every clone.
 *
 * @param {() => void} retry
 * @returns {() => void} Cancels the retry
 */
function retryOnThaw (retry) {
  const onThaw = () => {
    thawChannel.unsubscribe(onThaw)
    retry()
  }
  thawChannel.subscribe(onThaw)
  return () => thawChannel.unsubscribe(onThaw)
}

/**
 * Preserves the one-time EVP v2 capability check for the Remote Configuration source.
 *
 * @param {import('../../config/config-base')} config - Tracer configuration object
 * @param {Function} setWriterEnabledValue - Callback to set the writer enabled state
 */
function setAgentStrategy (config, setWriterEnabledValue) {
  let cancelRetry = STOP_NOOP
  const discover = () => discoverEVPProxy(config.url, {
    supportedPaths: [EVP_PROXY_PATH_V2],
  }, (error, route) => {
    if (isFrozenError(error)) {
      cancelRetry = retryOnThaw(discover)
      return
    }
    if (error) {
      logger.debug('FFE Writer disabled - error getting agent info: %s', error.message)
      setWriterEnabledValue(false)
      return
    }

    if (route) {
      logger.debug('FFE Writer enabled - agent has EVP proxy support')
      setWriterEnabledValue(true, route)
    } else {
      logger.debug('FFE Writer disabled - agent does not have EVP proxy support')
      setWriterEnabledValue(false)
    }
  })
  discover()
  return () => cancelRetry()
}

/**
 * Selects a local serverless receiver or authenticated direct intake.
 *
 * Local discovery is optional for delivery. A missing listener, discovery
 * error, or incompatible receiver selects direct intake when credentials exist.
 *
 * @param {import('../../config/config-base')} config - Tracer configuration object
 * @param {Function} setWriterEnabledValue - Callback to set the writer enabled state
 */
function setAgentlessStrategy (config, setWriterEnabledValue) {
  const directRoute = createDirectEVPRoute(config, EVP_EVENT_PLATFORM_SUBDOMAIN)
  let cancelRetry = STOP_NOOP
  let discovering = false
  let recoveryTimer
  let state = 'unknown'
  let stopped = false

  const stop = () => {
    stopped = true
    clearTimeout(recoveryTimer)
    recoveryTimer = undefined
    cancelRetry()
  }

  const scheduleRecovery = () => {
    if (stopped || state !== 'unavailable' || recoveryTimer !== undefined) return

    recoveryTimer = setTimeout(discover, ROUTE_DISCOVERY_COOLDOWN_MS)
    recoveryTimer.unref?.()
  }

  const markUnavailable = () => {
    if (stopped || state === 'direct') return
    if (state !== 'unavailable') {
      state = 'unavailable'
      setWriterEnabledValue(false)
    }
    scheduleRecovery()
  }

  const activateDirect = () => {
    if (stopped || state === 'direct' || directRoute === undefined) return
    state = 'direct'
    clearTimeout(recoveryTimer)
    recoveryTimer = undefined
    setWriterEnabledValue(true, directRoute)
  }

  /**
   * @param {{url: URL, basePath: string}} localRoute - Discovered local route
   */
  const activateLocal = localRoute => {
    state = 'local'
    const route = {
      ...localRoute,
      headers: {
        [EVP_SUBDOMAIN_HEADER_NAME]: EVP_EVENT_PLATFORM_SUBDOMAIN,
      },
    }
    if (directRoute) {
      route.fallback = directRoute
      route.onFallback = activateDirect
    } else {
      route.onUnavailable = markUnavailable
    }
    logger.debug('FFE Writer enabled with local EVP route %s', route.basePath)
    setWriterEnabledValue(true, route)
  }

  function discover () {
    recoveryTimer = undefined
    if (stopped || state === 'direct' || discovering) return
    discovering = true

    discoverEVPProxy(config.url, {
      requiredHeaders: REQUIRED_LOCAL_HEADERS,
      supportedPaths: [EVP_PROXY_PATH_V4, EVP_PROXY_PATH_V2],
      // Agentless owns fallback and unavailable-state recovery; do not delay them with HTTP retries.
      retry: false,
    }, (error, localRoute) => {
      discovering = false
      if (stopped || state === 'direct') return
      if (isFrozenError(error)) {
        cancelRetry = retryOnThaw(discover)
        return
      }

      if (localRoute) {
        activateLocal(localRoute)
        return
      }

      if (directRoute) {
        if (error) {
          logger.debug('FFE Writer using direct EVP intake after local discovery failed: %s', error.message)
        } else {
          logger.debug('FFE Writer using direct EVP intake because no compatible local route was advertised')
        }
        activateDirect()
        return
      }

      if (error) {
        logger.debug('FFE Writer disabled - error getting local receiver info: %s', error.message)
      }
      warnEventDeliveryUnavailable()
      markUnavailable()
    })
  }

  discover()
  return stop
}

/**
 * Subscribes to the delivery strategy owned by this tracer configuration.
 * The provider and exposure module receive the same configuration object from
 * the tracer. Share their route transitions, but never share credentials across
 * distinct configurations. The last subscriber owns discovery cleanup.
 *
 * @param {import('../../config/config-base')} config - Tracer configuration object
 * @param {(enabled: boolean, route?: import('./flag-evaluations').FlagEvaluationRoute) => void} setWriterEnabledValue
 *   Callback to set the writer enabled state
 */
function setEventDeliveryStrategy (config, setWriterEnabledValue) {
  let strategy = deliveryStrategies.get(config)
  const subscriber = { notify: setWriterEnabledValue }

  if (strategy) {
    strategy.subscribers.add(subscriber)
    if (strategy.result) setWriterEnabledValue(...strategy.result)
  } else {
    strategy = { subscribers: new Set([subscriber]), stop: STOP_NOOP }
    deliveryStrategies.set(config, strategy)
    /** @type {DeliverySubscriber} */
    const notify = (enabled, route) => {
      // A Remote Config discovery already in flight cannot be canceled. Ignore
      // its result after shutdown, including when the same config is reused.
      if (deliveryStrategies.get(config) !== strategy) return
      strategy.result = route === undefined ? [enabled] : [enabled, route]
      for (const subscriber of strategy.subscribers) {
        subscriber.notify(...strategy.result)
      }
    }
    strategy.stop = config.featureFlags?.DD_FEATURE_FLAGS_CONFIGURATION_SOURCE === 'agentless'
      ? setAgentlessStrategy(config, notify)
      : setAgentStrategy(config, notify)
  }

  return () => {
    if (!strategy.subscribers.delete(subscriber) || strategy.subscribers.size !== 0) return
    deliveryStrategies.delete(config)
    strategy.stop()
  }
}

module.exports = {
  setEventDeliveryStrategy,
  setExposureDeliveryStrategy: setEventDeliveryStrategy,
}
