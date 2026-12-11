'use strict'

const log = require('../log')

/** @typedef {import('../../../../openfeature/rules-based').DatadogTrackingHooks} TrackingHooks */
/** @typedef {import('@openfeature/server-sdk').Hook} Hook */
/** @typedef {{ hook: Hook, close: () => void }} ActiveTracking */

/**
 * Keep lifecycle ownership outside the provider and do not admit an evaluation
 * that started under another initialization generation.
 *
 * @param {(config: import('../config/config-base')) => ActiveTracking | undefined} start
 * @param {TrackingHooks['providerOptions']} [providerOptions]
 * @param {() => void} [clear]
 * @returns {TrackingHooks}
 */
function createController (start, providerOptions = {}, clear = () => {}) {
  /** @type {ActiveTracking | undefined} */
  let active
  /** @type {WeakMap<object, ActiveTracking | undefined>} */
  const pending = new WeakMap()
  /** @type {Hook} */
  const hook = {
    before (context, hints) {
      pending.set(context, active)
      return active?.hook.before?.(context, hints)
    },
    after (context, details, hints) {
      const state = pending.get(context)
      if (state && state === active) return state.hook.after?.(context, details, hints)
    },
    error (context, error, hints) {
      // A preceding application hook may fail before this controller's before stage.
      if (!pending.has(context)) pending.set(context, active)
      const state = pending.get(context)
      if (state && state === active) return state.hook.error?.(context, error, hints)
    },
    finally (context, details, hints) {
      const state = pending.has(context) ? pending.get(context) : active
      pending.delete(context)
      if (state && state === active) return state.hook.finally?.(context, details, hints)
    },
  }
  return {
    hooks: Object.freeze([hook]),
    providerOptions: Object.freeze(providerOptions),
    initialize () {
      if (active) return
      // Resolve the existing process configuration only when tracking is explicitly started.
      const getConfig = require('../config')
      const config = /** @type {import('../config/config-base')} */ (getConfig())
      clear()
      active = start(config)
    },
    shutdown () {
      const state = active
      active = undefined
      try {
        state?.close()
      } catch {
        log.error('Feature Flags: tracking shutdown failed')
      }
      clear()
    },
  }
}

/** @returns {TrackingHooks} */
function createDatadogExposureLoggingHook () {
  const { createExposureTracking } = require('../../../../vendor/dist/@datadog/openfeature-node-server/rules-based')
  const tracking = createExposureTracking()
  return createController(config => {
    if (config.featureFlags?.DD_FEATURE_FLAGS_EXPOSURES_DATADOG_LOGGING_ENABLED === false) return
    const ExposuresWriter = require('./writers/exposures')
    const { setEventDeliveryStrategy } = require('./writers/util')
    const writer = new ExposuresWriter(config)
    let closed = false
    let stop
    try {
      stop = setEventDeliveryStrategy(config, (enabled, route) => {
        if (!closed) writer.setEnabled(enabled, route)
      })
    } catch {
      writer.destroy()
      throw new Error('Feature Flags: exposure tracking could not initialize')
    }
    return {
      hook: tracking.createHook({
        hasSubscribers: true,
        publish: event => {
          // The SDK hook adds a timestamp before publishing, although its sink type omits it.
          const timestamped = /** @type {import('./writers/exposures').ExposureEvent} */ (event)
          writer.append(timestamped)
        },
      }),
      close () {
        closed = true
        try {
          stop?.()
        } finally {
          writer.destroy()
        }
      },
    }
  }, tracking.providerOptions, tracking.clear)
}

/** @returns {TrackingHooks} */
function createDatadogEvaluationLoggingHook () {
  return createController(config => {
    if (config.featureFlags?.DD_FLAGGING_EVALUATION_COUNTS_ENABLED === false) return
    const FlagEvalEVPHook = require('./writers/flag-eval-evp-hook')
    const EvaluationTelemetryOptOutHook = require('./evaluation-telemetry-opt-out-hook')
    const delegate = new FlagEvalEVPHook(config)
    const hook = config.featureFlags?.DD_FEATURE_FLAGS_EVALUATION_TELEMETRY_PER_SUBJECT_OPT_OUT_ENABLED === true
      ? new EvaluationTelemetryOptOutHook(delegate)
      : delegate
    return { hook, close: () => delegate.destroy() }
  })
}

/**
 * @param {...TrackingHooks} controllers - Controllers owned by the returned group
 * @returns {TrackingHooks}
 */
function composeDatadogTrackingHooks (...controllers) {
  if (new Set(controllers).size !== controllers.length) throw new TypeError('Tracking controllers must be distinct')
  const owners = controllers.filter(controller => controller.providerOptions.exposureCache !== undefined)
  if (owners.length > 1) throw new TypeError('Use one exposure controller per tracking group')
  let initialized = false
  return {
    hooks: Object.freeze(controllers.flatMap(controller => controller.hooks)),
    providerOptions: owners[0]?.providerOptions ?? Object.freeze({}),
    initialize () {
      if (initialized) return
      /** @type {TrackingHooks[]} */
      const started = []
      try {
        for (const controller of controllers) {
          controller.initialize()
          started.push(controller)
        }
        initialized = true
      } catch (error) {
        for (const controller of started.reverse()) stopController(controller)
        throw error
      }
    },
    shutdown () {
      initialized = false
      for (let index = controllers.length - 1; index >= 0; index--) stopController(controllers[index])
    },
  }
}

/** @param {TrackingHooks} controller */
function stopController (controller) {
  try {
    controller.shutdown()
  } catch {
    log.error('Feature Flags: tracking shutdown failed')
  }
}

module.exports = {
  createDatadogExposureLoggingHook,
  createDatadogEvaluationLoggingHook,
  composeDatadogTrackingHooks,
}
