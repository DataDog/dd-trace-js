'use strict'

let telemetry

// Lazy load the telemetry module to avoid the performance impact of loading it unconditionally
module.exports = {
  start (config, ...args) {
    if (!config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) return
    telemetry ??= require('./telemetry')
    telemetry.start(config, ...args)
  },
  // This might be called before `start` so we have to trigger loading the
  // underlying module here as well.
  updateConfig (changes, config, ...args) {
    if (!config.telemetry.DD_INSTRUMENTATION_TELEMETRY_ENABLED) return
    telemetry ??= require('./telemetry')
    telemetry.updateConfig(changes, config, ...args)
  },
  updateIntegrations () {
    telemetry?.updateIntegrations()
  },
  /**
   * @param {boolean} enabled - Whether the profiler runs
   */
  updateProfilerEnabled (enabled) {
    telemetry?.updateProfilerEnabled(enabled)
  },
  appClosing () {
    telemetry?.appClosing()
  },
  flush (onDone) {
    const hasCallback = typeof onDone === 'function'
    if (!telemetry) {
      if (hasCallback) onDone()
      return
    }
    if (hasCallback) {
      telemetry.flush(onDone)
    } else {
      telemetry.flush()
    }
  },
}
