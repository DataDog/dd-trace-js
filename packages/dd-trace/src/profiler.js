'use strict'

const dc = require('dc-polyfill')

const log = require('./log')
const telemetry = require('./telemetry')

const configUpdateChannel = dc.channel('datadog:config:update')

// The profiler reads these settings at startup, regardless of which RC product supplies them.
const RESTART_SETTINGS = /** @type {const} */ ([
  'DD_PROFILING_CPU_ENABLED',
  'DD_PROFILING_WALLTIME_ENABLED',
  'DD_PROFILING_HEAP_ENABLED',
  'DD_PROFILING_ALLOCATION_ENABLED',
  'DD_PROFILING_UPLOAD_PERIOD',
])

/** @type {ReturnType<typeof getRemotelyConfigurableSettings> | undefined} */
let startedSettings

/** @type {import('./profiling/ssi-heuristics').SSIHeuristics | undefined} */
let activeSSIHeuristics

/** @type {import('./profiling') | undefined} */
let profilingModule

/**
 * Configuration published while the profiler was finishing a shutdown export, waiting for that
 * export to settle before it is acted on.
 *
 * @type {import('./config/config-base') | undefined}
 */
let deferredConfig

// The profiler is stopping to apply new settings, not to stay disabled.
let restartPending = false

let runningStateReportScheduled = false

let preloadAttempted = false

function getProfilingModule () {
  if (profilingModule === undefined) {
    profilingModule = require('./profiling')
    // The profiling layer never restarts itself; it only reports that a shutdown export has
    // settled, which is when a configuration deferred during that window gets its decision.
    profilingModule.profiler.on('stopped', applyDeferredConfig)
    profilingModule.profiler.on('enabledChanged', scheduleRunningStateReport)
  }
  return profilingModule
}

// Telemetry gets the outcome of each decision rather than every step, so that a restart for new
// settings, which stops the profiler before starting it again, doesn't report it as stopped.
function scheduleRunningStateReport () {
  if (runningStateReportScheduled) return
  runningStateReportScheduled = true
  queueMicrotask(reportRunningState)
}

function reportRunningState () {
  runningStateReportScheduled = false
  telemetry.updateProfilerEnabled(isStarted() || restartPending)
}

// The profiling engine can stop itself (e.g. a collection error) without going through stop(), so
// read its state directly rather than caching a flag that could drift out of sync. Checking
// `profilingModule` first avoids forcing the profiling engine (and its native crashtracker binding)
// to load just to read this.
function isStarted () {
  return profilingModule !== undefined && profilingModule.profiler.enabled
}

/**
 * Types of the running profilers (see the profiling layer's getRunningTypes()). Like isStarted(),
 * this doesn't load the profiling engine just to answer.
 *
 * @returns {string[]}
 */
function getRunningProfileTypes () {
  return profilingModule?.profiler.getRunningTypes() ?? []
}

// A stopped profiler still exports one final profile, and until that settles it reports neither
// the state a decision would be based on nor any willingness to start again.
function isStopping () {
  return profilingModule !== undefined && profilingModule.profiler.isStopping()
}

/** @type {typeof import('./profiling/ssi-heuristics') | undefined} */
let ssiHeuristicsModule

function getSSIHeuristicsModule () {
  ssiHeuristicsModule ??= require('./profiling/ssi-heuristics')
  return ssiHeuristicsModule
}

function disableSSIHeuristics () {
  if (!activeSSIHeuristics) return
  activeSSIHeuristics.disable()
  activeSSIHeuristics = undefined
}

/**
 * @param {import('./config/config-base')} config - Tracer configuration
 */
function start (config) {
  startedSettings = getRemotelyConfigurableSettings(config)
  try {
    // Forward the full tracer config to the profiling layer.
    // Profiling code is responsible for deriving the specific options it needs.
    return getProfilingModule().profiler.start(config)
  } catch (error) {
    log.error(
      'Error starting profiler. For troubleshooting tips, see <https://dtdg.co/nodejs-profiler-troubleshooting>',
      error
    )
    return false
  } finally {
    // A start that fails before the profiler runs (e.g. its native binding doesn't load) announces
    // no change, yet telemetry may still assume the profiler runs because DD_PROFILING_ENABLED=true.
    scheduleRunningStateReport()
  }
}

function stop () {
  // An explicit stop is the latest desired state, so it retracts a configuration still waiting
  // for an in-flight shutdown to settle.
  deferredConfig = undefined
  if (restartPending) {
    // The profiling layer is already stopped, so only this retraction changes the reported state.
    restartPending = false
    scheduleRunningStateReport()
  }

  // A stop command for a profiler that has never been loaded is already satisfied.
  if (profilingModule === undefined) return

  try {
    profilingModule.profiler.stop()
  } catch (error) {
    log.error(
      'Error stopping profiler. For troubleshooting tips, see <https://dtdg.co/nodejs-profiler-troubleshooting>',
      error
    )
  }
}

/**
 * Declares the set of custom label keys that will be used with
 * `runWithLabels`.
 *
 * @param {Iterable<string>} keys - Custom label key names
 */
function setCustomLabelKeys (keys) {
  getProfilingModule().profiler.setCustomLabelKeys(keys)
}

/**
 * Runs a function with custom profiling labels attached to wall profiler samples.
 *
 * @param {Record<string, string | number>} labels - Custom labels to attach
 * @param {function(): T} fn - Function to execute with the labels
 * @returns {T} The return value of fn
 * @template T
 */
function runWithLabels (labels, fn) {
  return getProfilingModule().profiler.runWithLabels(labels, fn)
}

/**
 * @param {import('./config/config-base')} config - Tracer configuration
 */
function getRemotelyConfigurableSettings (config) {
  return RESTART_SETTINGS.map(name => config[name])
}

/**
 * Settings are read at startup, so changes require a restart and may leave a profile gap.
 *
 * @param {import('./config/config-base')} config - Tracer configuration
 */
function restartIfSettingsChanged (config) {
  const settings = getRemotelyConfigurableSettings(config)
  if (settings.every((value, index) => value === startedSettings?.[index])) return

  log.debug('Restarting the profiler to apply changed settings')
  stop()
  if (isStopping()) {
    // The 'stopped' event applies the config after the final export.
    deferredConfig = config
    restartPending = true
  } else {
    start(config)
  }
}

function applyDeferredConfig () {
  const config = deferredConfig
  if (config === undefined) return
  deferredConfig = undefined
  const restarting = restartPending
  restartPending = false
  applyConfig(config, restarting)
  // The deferred configuration may leave the profiler stopped without it changing state.
  if (restarting) scheduleRunningStateReport()
}

/**
 * Loads the profiler's code, native binding included, without starting it, so that a later remote enablement adds
 * as little as possible to the process's memory then.
 */
function preload () {
  // A native binding that fails to load won't load later in the process either, so only the first
  // DD_PROFILING_ENABLED=ready configuration tries, and logs a failure.
  if (preloadAttempted) return
  preloadAttempted = true
  try {
    getProfilingModule()
    require('@datadog/pprof')
  } catch (error) {
    log.error(
      'Error loading profiler. For troubleshooting tips, see <https://dtdg.co/nodejs-profiler-troubleshooting>',
      error
    )
  }
}

/**
 * @param {import('./config/config-base')} config - Tracer configuration
 * @param {boolean} [restarting] - Resume a run stopped for a settings change
 */
function applyConfig (config, restarting = false) {
  const enabled = config.profiling.DD_PROFILING_ENABLED
  if (enabled === 'true') {
    // A non-auto value means the SSI heuristics no longer get a say; disable them so a trigger that
    // fires after this publish can't start the profiler behind this decision's back.
    disableSSIHeuristics()
    // Unrelated config updates must not restart the profiler.
    if (isStarted()) {
      restartIfSettingsChanged(config)
    } else {
      start(config)
    }
  } else if (enabled === 'false' || enabled === 'ready') {
    disableSSIHeuristics()
    stop()
    if (enabled === 'ready') preload()
  } else if (enabled === 'auto') {
    // A running or restarting profiler has already passed the start decision; don't
    // re-run SSI heuristics on config updates.
    if (isStarted()) {
      restartIfSettingsChanged(config)
    } else if (restarting) {
      start(config)
    } else if (!activeSSIHeuristics) {
      // Reuse active heuristics; each instance owns listeners and a timer.
      const { SSIHeuristics } = getSSIHeuristicsModule()
      const heuristics = new SSIHeuristics(config)
      activeSSIHeuristics = heuristics
      heuristics.start()
      heuristics.onTriggered(() => {
        // Explicit true/false publishes disable the heuristics, so reaching this callback guarantees
        // the latest valid published value is still 'auto'. A heuristic is only ever created for a
        // profiler that is neither running nor stopping, and nothing can start that profiler behind
        // an active heuristic's back, so this start can not collide with a shutdown in flight.
        if (!isStarted()) start(config)
        // The heuristic has made its decision, so release all of its listeners and timer before
        // dropping the module-level reference. This does not stop the profiler that was just
        // started; it only tears down the completed heuristic.
        heuristics.disable()
        if (activeSSIHeuristics === heuristics) activeSSIHeuristics = undefined
      })
    }
  } else {
    // Invalid config should preserve the last valid profiling decision, not accidentally behave
    // like 'auto' or crash the customer application.
    log.warn('Unexpected DD_PROFILING_ENABLED value: %o', enabled)
  }
}

configUpdateChannel.subscribe((config) => {
  // A shutdown export in flight makes every decision here unsafe: the profiler can not be
  // started, and it does not yet report the state the auto branch would branch on. Defer instead,
  // keeping only the latest configuration, exactly as a sequence of updates outside such a window
  // would have left it.
  if (isStopping()) {
    deferredConfig = config
    return
  }
  applyConfig(config)
})

globalThis[Symbol.for('dd-trace')].beforeExitHandlers.add(stop)

module.exports = { isStarted, getRunningProfileTypes, start, stop, setCustomLabelKeys, runWithLabels }
