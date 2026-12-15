'use strict'

const { readFile } = require('fs')
const { types } = require('util')
const { join } = require('path')
const { Worker, MessageChannel, threadId: parentThreadId } = require('worker_threads')
const dc = require('dc-polyfill')
const log = require('../log')
const SafeError = require('../log/safe-error')
const { fetchAgentInfo } = require('../agent/info')
const telemetryMetrics = require('../telemetry/metrics')
const { logGenericError } = require('../startup-log')
const getDebuggerConfig = require('./config')
const {
  DEBUGGER_DIAGNOSTICS_V1,
  DEBUGGER_INPUT_DIRECT,
  DEBUGGER_INPUT_V2,
  INSPECT_SEGMENT_GLOBAL_PROPERTY,
  METRICS_FLUSH_INTERVAL_MS,
  WORKER_ERROR_REASON,
} = require('./constants')
const { GuardrailMetrics, TELEMETRY_NAMESPACE } = require('./guardrail-metrics')
const { PauseDurationHistogram } = require('./pause-duration-histogram')
const { configureProbeSampler, installProbeSampler, uninstallProbeSampler } = require('./probe_sampler')

/**
 * @typedef {ReturnType<import('../config')>} Config
 */

/**
 * @typedef {import('../remote_config')} RemoteConfig
 */

// Published by telemetry right before it sends its final metrics on process exit. The flush interval timer is unref'ed
// and the worker does not keep the process alive, so without this hook everything counted since the last tick would
// be lost when the application exits on its own.
const TELEMETRY_APP_CLOSING_CHANNEL = 'datadog:telemetry:app-closing'

const WORKER_FILENAME = join(__dirname, 'devtools_client', 'index.js')
const SHUTDOWN_TIMEOUT_MS = 5000

let worker = null
let configChannel = null
// Carries only the request to drain the worker when the application exits, and the worker's acknowledgement.
let shutdownChannel = null
let ackId = 0
let rcAckCallbacks = null
let rc = null
let inputPath = null
/** @type {GuardrailMetrics | null} */
let guardrailMetrics = null
/** @type {PauseDurationHistogram | null} */
let pauseDurations = null
let metricsFlushTimer = null
let shutdownTimer = null

// eslint-disable-next-line eslint-rules/eslint-process-env
const { NODE_OPTIONS, ...env } = process.env

module.exports = {
  isStarted,
  start,
  configure,
  stop,
}

/**
 * Check if the Debugger worker is currently running
 *
 */
function isStarted () {
  return worker !== null
}

/**
 * Start the Debugger worker thread.
 * Creates a worker thread, sets up message channels, and registers
 * the LIVE_DEBUGGING product handler with remote config.
 * Does nothing if the worker is already started.
 *
 * @param {Config} config - The tracer configuration object
 * @param {RemoteConfig} rcInstance - The RemoteConfig instance
 */
function start (config, rcInstance) {
  if (worker !== null) return
  if (config.DD_AGENTLESS_ENABLED && getDebuggerConfig(config) === undefined) {
    log.error('[debugger] Invalid DD_SITE for agentless Dynamic Instrumentation: %s', config.agent.DD_SITE)
    return
  }

  log.debug('[debugger] Starting Dynamic Instrumentation client...')

  rc = rcInstance
  rcAckCallbacks = new Map()
  const probeChannel = new MessageChannel()
  const logChannel = new MessageChannel()
  configChannel = new MessageChannel()
  shutdownChannel = new MessageChannel()

  const debuggerGlobals = globalThis[Symbol.for('dd-trace')]
  debuggerGlobals.utilTypes = types
  const createInspectSegment = require('./inspect-segment')
  const { createIsRedactedIdentifier } = require('./redaction')
  debuggerGlobals[INSPECT_SEGMENT_GLOBAL_PROPERTY] =
    createInspectSegment(createIsRedactedIdentifier(config.dynamicInstrumentation))

  const guardrailMetricsBuffer = GuardrailMetrics.createBuffer()
  guardrailMetrics = new GuardrailMetrics(guardrailMetricsBuffer)
  const pauseDurationBuffer = PauseDurationHistogram.createBuffer()
  pauseDurations = new PauseDurationHistogram(pauseDurationBuffer)
  metricsFlushTimer = setInterval(flushMetrics, METRICS_FLUSH_INTERVAL_MS)
  metricsFlushTimer.unref?.()
  dc.subscribe(TELEMETRY_APP_CLOSING_CHANNEL, flushMetrics)

  const probeSamplerBuffer = installProbeSampler(guardrailMetrics, config)

  readProbeFile(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_PROBE_FILE, (probes) => {
    const action = 'apply'
    for (const probe of probes) {
      probeChannel.port2.postMessage({ action, probe })
    }
  })

  rc.setProductHandler('LIVE_DEBUGGING', (action, probe, id, ack) => {
    rcAckCallbacks.set(++ackId, ack)
    probeChannel.port2.postMessage({ action, probe, ackId })
  })

  probeChannel.port2.on('message', ({ ackId, error, reason }) => {
    if (error && reason !== undefined) logWorkerError(error, reason)
    const ack = rcAckCallbacks.get(ackId)
    if (ack === undefined) {
      // This should never happen, but just in case something changes in the future, we should guard against it
      log.error('[debugger] Received an unknown ackId: %s', ackId)
      if (error) log.error('[debugger] Error starting Dynamic Instrumentation client', error)
      return
    }
    ack(error)
    rcAckCallbacks.delete(ackId)
  })
  probeChannel.port2.on('messageerror', (err) => log.error('[debugger] received "messageerror" on probe port', err))

  logChannel.port2.on('message', ({ level, args, safeCause }) => {
    // The worker only flags causes that were constructed as a SafeError there.
    if (safeCause) Object.setPrototypeOf(args.at(-1), SafeError.prototype)
    log[level](...args)
  })
  logChannel.port2.on('messageerror', (err) => log.error('[debugger] received "messageerror" on log port', err))

  shutdownChannel.port2.on(
    'messageerror',
    (err) => log.error('[debugger] received "messageerror" on shutdown port', err)
  )

  detectDebuggerEndpoint(config, (_inputPath) => {
    inputPath = _inputPath

    worker = new Worker(
      WORKER_FILENAME,
      {
        name: 'dd-debugger',
        execArgv: [], // Avoid worker thread inheriting the `-r` command line argument
        env, // Avoid worker thread inheriting the `NODE_OPTIONS` environment variable (in case it contains `-r`)
        workerData: {
          config: getDebuggerConfig(config, inputPath),
          parentThreadId,
          probePort: probeChannel.port1,
          logPort: logChannel.port1,
          configPort: configChannel.port1,
          shutdownPort: shutdownChannel.port1,
          probeSamplerBuffer,
          guardrailMetricsBuffer,
          pauseDurationBuffer,
        },
        transferList: [probeChannel.port1, logChannel.port1, configChannel.port1, shutdownChannel.port1],
      }
    )

    worker.on('online', () => {
      log.debug(
        '[debugger] Dynamic Instrumentation worker thread started successfully (thread id: %d)',
        worker.threadId
      )
    })

    worker.on('error', onWorkerError)
    worker.on('messageerror', (err) => log.error('[debugger] received "messageerror" from worker', err))

    worker.once('exit', (code) => {
      const error = new Error(`Dynamic Instrumentation worker thread exited unexpectedly with code ${code}`)
      // Telemetry omits printf arguments, so the numeric exit code must be part of the message.
      // eslint-disable-next-line eslint-rules/eslint-log-printf-style
      log.error(() => `[debugger] worker thread exited unexpectedly exit_code=${code}`, error)
      cleanup(error) // Be nice, clean up now that the worker thread encountered an issue and we can't continue
    })

    worker.unref?.()
    probeChannel.port1.unref?.()
    probeChannel.port2.unref?.()
    logChannel.port1.unref?.()
    logChannel.port2.unref?.()
    configChannel.port1.unref?.()
    configChannel.port2.unref?.()
    shutdownChannel.port1.unref?.()
    shutdownChannel.port2.unref?.()
    debuggerGlobals.beforeExitHandlers.add(drainOnExit)
  })
}

function drainOnExit () {
  if (worker === null || shutdownTimer !== null) return
  uninstallProbeSampler()
  shutdownTimer = setTimeout(stop, SHUTDOWN_TIMEOUT_MS)
  // Listening refs the port, so it also holds the process open until the worker acknowledges. The timer still bounds
  // the wait.
  shutdownChannel.port2.once('message', stop)
  try {
    shutdownChannel.port2.postMessage(null)
  } catch (err) {
    log.error('[debugger] Error requesting shutdown flush', err)
    stop()
  }
}

/**
 * @param {Error & { code?: unknown, requireStack?: unknown }} error - The error emitted by the worker thread
 */
function onWorkerError (error) {
  // Node.js reports an empty require stack when the module it cannot find is the worker entry point itself, rather
  // than one of its dependencies. This happens when the dd-trace files are not on disk where dd-trace expects them,
  // e.g. because dd-trace was bundled into the application, or because some of its files were not deployed.
  if (error.code === 'MODULE_NOT_FOUND' && Array.isArray(error.requireStack) && error.requireStack.length === 0) {
    logGenericError(
      `Dynamic Instrumentation is disabled, because its worker thread could not load ${WORKER_FILENAME}. ` +
      'Make sure dd-trace is installed as regular files on disk and is not bundled into the application.'
    )
    logWorkerError(error, WORKER_ERROR_REASON.WORKER_ENTRY_POINT_NOT_FOUND)
    return
  }
  logWorkerError(error)
}

/**
 * Failure metadata belongs in the telemetry message; exception messages remain in the redacted cause.
 *
 * @param {Error & { code?: unknown, reason?: unknown }} error - The worker failure
 * @param {unknown} [reason] - Explicit reason preserved across a probe acknowledgement's structured clone
 */
function logWorkerError (error, reason = error.reason) {
  // Telemetry omits printf arguments, so the failure metadata must be part of the message.
  // eslint-disable-next-line eslint-rules/eslint-log-printf-style
  log.error(() => `[debugger] worker thread error name=${
      typeof error.name === 'string' ? error.name : 'unknown'
    } code=${
      typeof error.code === 'string' ? error.code : 'unknown'
    } reason=${
      typeof reason === 'string' ? reason : 'unknown'
    }`, error)
}

/**
 * Reconfigure the Debugger worker with updated settings.
 * Sends the new configuration to the worker thread via the config channel.
 * Does nothing if the worker is not started.
 *
 * @param {Config} config - The updated tracer configuration object
 */
function configure (config) {
  if (configChannel === null) return
  const debuggerConfig = getDebuggerConfig(config, inputPath)
  if (debuggerConfig === undefined) {
    log.error('[debugger] Invalid DD_SITE for agentless Dynamic Instrumentation: %s', config.agent.DD_SITE)
    return
  }
  configureProbeSampler(config)
  configChannel.port2.postMessage(debuggerConfig)
}

/**
 * Stop the Debugger worker thread.
 * Terminates the worker and cleans up resources.
 * Safe to call even if the worker is not started.
 */
function stop () {
  if (worker === null) return

  log.debug('[debugger] Stopping Dynamic Instrumentation client...')

  try {
    worker.terminate()
    cleanup() // Graceful shutdown - termination succeeded
  } catch (err) {
    log.error('[debugger] Error terminating worker', err)
    cleanup(err) // Cleanup with error - termination failed
  }
}

/**
 * Internal cleanup function to reset all debugger resources.
 * Called when stopping the debugger or when the worker exits unexpectedly.
 *
 * @param {Error} [error] - Optional error to pass to pending ack callbacks (for unexpected exits)
 */
function cleanup (error) {
  globalThis[Symbol.for('dd-trace')].beforeExitHandlers.delete(drainOnExit)
  clearTimeout(shutdownTimer)
  shutdownTimer = null
  if (rc) {
    rc.removeProductHandler('LIVE_DEBUGGING')
    rc = null
  }
  if (worker) {
    worker.removeAllListeners()
    worker = null
  }
  uninstallProbeSampler()
  configChannel = null
  shutdownChannel?.port2.close()
  shutdownChannel = null
  inputPath = null

  if (metricsFlushTimer !== null) {
    clearInterval(metricsFlushTimer)
    metricsFlushTimer = null
  }
  if (guardrailMetrics !== null) {
    dc.unsubscribe(TELEMETRY_APP_CLOSING_CHANNEL, flushMetrics)
    // Report what the worker recorded up until it was stopped. Known limitation: `Worker#terminate()` interrupts the
    // worker asynchronously, so anything it records between this drain and its actual termination is lost. That only
    // concerns events still sitting in the worker's upload buffer, which die with the worker anyway, and a pause that
    // might still be in progress, so it isn't worth deferring the drain until the worker has exited.
    flushMetrics()
    guardrailMetrics = null
    pauseDurations = null
  }

  // Call any pending ack callbacks
  // Pass error for unexpected exits, or undefined for graceful shutdown
  if (rcAckCallbacks) {
    for (const ackId of rcAckCallbacks.keys()) {
      const acknowledge = rcAckCallbacks.get(ackId)
      acknowledge(error)
      rcAckCallbacks.delete(ackId)
    }
    rcAckCallbacks = null
  }
}

/**
 * Convert the guardrail counters accumulated by the probe sampler and the worker, and the pause durations recorded by
 * the worker, into telemetry metrics.
 */
function flushMetrics () {
  if (guardrailMetrics === null || pauseDurations === null) return
  const namespace = telemetryMetrics.manager.namespace(TELEMETRY_NAMESPACE)
  guardrailMetrics.drain((metric, tags, count) => {
    namespace.count(metric, tags).inc(count)
  })
  const pauseDurationMetric = namespace.distribution('execution.pause.duration')
  pauseDurations.drain((durationMs, count) => {
    pauseDurationMetric.track(durationMs, count)
  })
}

/**
 * Detect which debugger endpoint is available on the agent
 *
 * @param {Config} config - The tracer configuration object
 * @param {(endpointPath: string) => void} cb - Callback with the detected endpoint path
 */
function detectDebuggerEndpoint (config, cb) {
  if (config.DD_AGENTLESS_ENABLED) {
    cb(DEBUGGER_INPUT_DIRECT)
    return
  }

  log.debug('[debugger] Detecting available debugger endpoints...')

  fetchAgentInfo(/** @type {URL} */ (config.agent.DD_TRACE_AGENT_URL), (err, agentInfo) => {
    if (err) {
      log.warn('[debugger] Failed to query agent %s endpoint, falling back to %s',
        DEBUGGER_INPUT_V2,
        DEBUGGER_DIAGNOSTICS_V1,
        err)
      return cb(DEBUGGER_DIAGNOSTICS_V1)
    }

    const endpoints = agentInfo.endpoints || []

    if (endpoints.includes(DEBUGGER_INPUT_V2)) {
      log.debug('[debugger] Agent supports %s', DEBUGGER_INPUT_V2)
      return cb(DEBUGGER_INPUT_V2)
    }
    log.debug('[debugger] Agent does not support %s, using %s', DEBUGGER_INPUT_V2, DEBUGGER_DIAGNOSTICS_V1)
    return cb(DEBUGGER_DIAGNOSTICS_V1)
  })
}

/**
 * Read and parse a probe configuration file.
 * Reads the file from disk, parses it as JSON, and invokes the callback with the parsed probes.
 * Does nothing if no path is provided. Errors are logged but do not invoke the callback.
 *
 * @param {string | undefined} path - Path to the probe configuration file
 * @param {(probes: unknown[]) => void} cb - Callback invoked with the parsed probe array
 */
function readProbeFile (path, cb) {
  if (!path) return

  log.debug('[debugger] Reading probe file: %s', path)
  readFile(path, 'utf8', (err, data) => {
    if (err) {
      log.error('[debugger] Failed to read probe file: %s', path, err)
      return
    }
    try {
      const parsedData = JSON.parse(data)
      log.debug('[debugger] Successfully parsed probe file: %s', path)
      cb(parsedData)
    } catch (err) {
      log.error('[debugger] Probe file (%s) is not valid JSON', path, err)
    }
  })
}
