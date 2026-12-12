'use strict'

const { types } = require('node:util')

const { storage } = require('../../../datadog-core')
const { MAX_SNAPSHOTS_PER_SECOND_GLOBALLY } = require('./devtools_client/defaults')
const { MAX_MESSAGE_LENGTH } = require('./constants')
const { EVENT_TYPE, SKIPPED_REASON } = require('./guardrail-metrics')
const { createProbeBudget } = require('./probe-budget')
const {
  CONDITION_ERROR_FLAG,
  CONDITION_ERROR_THROTTLE_NS,
  DD_TRACE_SYMBOL,
  MAX_SAMPLED_PROBES_PER_PAUSE,
  PROBE_SAMPLER_SYMBOL,
  SAMPLED_PROBE_COUNT_INDEX,
  SAMPLED_PROBE_INDEXES_START,
  SAMPLED_PROBE_OVERFLOW_INDEX,
} = require('./probe_sampler_constants')

const ddTraceGlobal = /** @type {Record<symbol, SharedArrayBuffer | object | undefined>} */ (
  /** @type {Record<symbol, unknown>} */ (globalThis)[Symbol.for(DD_TRACE_SYMBOL)]
)

/**
 * @typedef {object} ProbeThrottle
 * @property {bigint} untilNs - The probe is skipped at entry until this point in time
 * @property {boolean} timedOut - Whether the throttle was caused by an evaluation exceeding its time budget
 * @property {string | undefined} error - A condition error not yet handed over to the worker
 */

/**
 * @typedef {object} ProbeSamplerConfig
 * @property {{ DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: number }} dynamicInstrumentation
 */

/**
 * @typedef {import('./probe-budget').ProbeBudget} ProbeBudget
 */

/**
 * The trace object shared by all spans of a trace in this process (`DatadogSpanContext#_trace`).
 *
 * @typedef {{ started: object[] }} LocalTrace
 */

/**
 * The span active in the current async context, as stored in the legacy storage by the tracer.
 *
 * @typedef {{ context: () => { _trace: LocalTrace } }} ActiveSpan
 */

const legacyStorage = storage('legacy')

let evaluationTimeoutNs = 0n

module.exports = {
  configureProbeSampler,
  installProbeSampler,
  uninstallProbeSampler,
}

/**
 * Apply the evaluation time budget from the tracer configuration.
 *
 * @param {ProbeSamplerConfig} config - The tracer configuration.
 */
function configureProbeSampler (config) {
  evaluationTimeoutNs = BigInt(config.dynamicInstrumentation.DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS) *
    1_000_000n
}

/**
 * Install the runtime sampler in the debuggee context.
 *
 * @param {import('./guardrail-metrics').GuardrailMetrics} guardrailMetrics - Counters for skipped probe hits.
 * @param {ProbeSamplerConfig} config - The tracer configuration.
 * @param {(probeIndex: number, exhausted: boolean) => void} onBudgetChange - Called when the event budget of a probe
 *   becomes exhausted, and when the probe emits again afterwards.
 * @returns {SharedArrayBuffer} The shared sampler buffer to pass to the debugger worker.
 */
function installProbeSampler (guardrailMetrics, config, onBudgetChange) {
  configureProbeSampler(config)

  const buffer = createProbeSamplerBuffer()

  const lastCaptureNsByProbeId = new Map()
  /**
   * The event budget of each probe, by sampling index. A new probe version gets a new sampling index, and so a new
   * budget.
   *
   * @type {Map<number, ProbeBudget>}
   */
  const budgetByProbeIndex = new Map()
  /**
   * The sampling indexes of the probes whose budget was reported as exhausted and which haven't emitted since.
   *
   * @type {Set<number>}
   */
  const exhaustedProbeIndexes = new Set()
  /**
   * The coordinated sampling decision of each trace in which a snapshot-producing probe was hit: `false` if the trace
   * was dropped, otherwise the sampling indexes of the probes that already emitted a snapshot in it. Keyed weakly, so
   * a decision is released together with its trace.
   *
   * @type {WeakMap<LocalTrace, Set<number> | false>}
   */
  const emittedProbesByTrace = new WeakMap()
  /**
   * Probes that are skipped at entry because a recent evaluation failed or exceeded its time budget. One error result
   * is reported per throttle window, so the probe stays visible without repeatedly paying for the evaluation.
   *
   * @type {Map<string, ProbeThrottle>}
   */
  const throttleByProbeId = new Map()
  /**
   * When the condition currently being evaluated started. V8 doesn't evaluate breakpoint conditions re-entrantly, and
   * the conditions of probes at the same location are evaluated one after another, so one start time is enough. It is
   * kept here rather than in the compiled condition so the condition can't shadow a variable of the paused frame.
   */
  let conditionStartNs = 0n
  const sampledProbeIndexes = new Int32Array(buffer)
  Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 0)
  Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_OVERFLOW_INDEX, 0)

  const ONE_SECOND_NS = 1_000_000_000n
  let globalSnapshotSamplingRateWindowStart = 0n
  /**
   * The snapshots counted toward the global snapshot rate limit in the current window. Later probes in a sampled trace
   * aren't limited by it, so this can exceed the limit. The excess is carried over into the following windows, which
   * keeps the overall volume within the limit on average.
   */
  let snapshotsCountedInWindow = 0

  ddTraceGlobal[Symbol.for(PROBE_SAMPLER_SYMBOL)] = {
    /**
     * Decide if a probe without a condition should be sampled and store sampled probe indexes for the debugger worker.
     *
     * @param {number} probeIndex - The worker-side probe sampling index.
     * @param {string} probeId - The probe id.
     * @param {bigint} nsBetweenSampling - Minimum nanoseconds between samples for this probe.
     * @param {boolean} isSnapshotProducingProbe - Whether this probe counts toward the global snapshot sample limit.
     * @param {number} budgetLimit - The most events the probe may emit per event budget window.
     * @param {number} budgetWindowNs - The event budget window in nanoseconds, or `0` for the life of the probe.
     */
    makeSampleDecision (probeIndex, probeId, nsBetweenSampling, isSnapshotProducingProbe, budgetLimit, budgetWindowNs) {
      const now = process.hrtime.bigint()
      if (isThrottled(probeId, now, isSnapshotProducingProbe)) return false
      if (isBudgetExhausted(probeIndex, now)) return budgetExceeded(probeIndex, isSnapshotProducingProbe)
      return sample(
        probeIndex, probeId, now, nsBetweenSampling, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
      )
    },

    /**
     * Decide if a probe's condition should be evaluated, or skipped because a recent evaluation error throttled it or
     * its event budget is exhausted. If it should be evaluated, this starts timing the evaluation against the
     * evaluation time budget.
     *
     * @param {number} probeIndex - The worker-side probe sampling index.
     * @param {string} probeId - The probe id.
     * @param {boolean} isSnapshotProducingProbe - Whether this probe produces snapshots.
     */
    shouldEvaluateCondition (probeIndex, probeId, isSnapshotProducingProbe) {
      const now = process.hrtime.bigint()
      if (isThrottled(probeId, now, isSnapshotProducingProbe)) return false
      if (isBudgetExhausted(probeIndex, now)) return budgetExceeded(probeIndex, isSnapshotProducingProbe)
      conditionStartNs = now
      return true
    },

    /**
     * Decide if a probe should be sampled now that its condition has been evaluated. A condition that exceeded the
     * evaluation time budget is reported like a condition error instead, regardless of its result.
     *
     * @param {number} probeIndex - The worker-side probe sampling index.
     * @param {string} probeId - The probe id.
     * @param {boolean} matched - Whether the condition evaluated to `true`.
     * @param {bigint} nsBetweenSampling - Minimum nanoseconds between samples for this probe.
     * @param {boolean} isSnapshotProducingProbe - Whether this probe counts toward the global snapshot sample limit.
     * @param {number} budgetLimit - The most events the probe may emit per budget window.
     * @param {number} budgetWindowNs - The budget window in nanoseconds, or `0` for the life of the probe.
     */
    conditionEvaluated (
      probeIndex, probeId, matched, nsBetweenSampling, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
    ) {
      const now = process.hrtime.bigint()
      const elapsedNs = now - conditionStartNs
      if (elapsedNs > evaluationTimeoutNs) {
        return recordConditionError(
          probeIndex, probeId, now, describeTimeout(elapsedNs), true, isSnapshotProducingProbe, budgetLimit,
          budgetWindowNs
        )
      }
      return matched && sample(
        probeIndex, probeId, now, nsBetweenSampling, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
      )
    },

    /**
     * Record that a probe's condition threw, throttle the probe, and request a pause if the error can be reported. A
     * condition that exceeded the evaluation time budget before throwing is reported as a timeout instead.
     *
     * Error results bypass the per-probe and global rate limits: they are rate limited by the throttle instead, which
     * allows one error result per probe per window. If the shared buffer is full, the error is dropped but the throttle
     * is retained.
     *
     * @param {number} probeIndex - The worker-side probe sampling index.
     * @param {string} probeId - The probe id.
     * @param {unknown} error - The value thrown by the condition.
     * @param {boolean} isSnapshotProducingProbe - Whether this probe produces snapshots.
     * @param {number} budgetLimit - The most events the probe may emit per budget window.
     * @param {number} budgetWindowNs - The budget window in nanoseconds, or `0` for the life of the probe.
     */
    conditionError (probeIndex, probeId, error, isSnapshotProducingProbe, budgetLimit, budgetWindowNs) {
      const now = process.hrtime.bigint()
      const elapsedNs = now - conditionStartNs
      if (elapsedNs > evaluationTimeoutNs) {
        return recordConditionError(
          probeIndex, probeId, now, describeTimeout(elapsedNs), true, isSnapshotProducingProbe, budgetLimit,
          budgetWindowNs
        )
      }
      return recordConditionError(
        probeIndex, probeId, now, describeError(error), false, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
      )
    },

    /**
     * Hand over the recorded condition error for a probe to the worker. Called by the worker on the paused thread.
     *
     * @param {string} probeId - The probe id.
     * @returns {string | undefined} The error description, if any.
     */
    takeConditionError (probeId) {
      const state = throttleByProbeId.get(probeId)
      if (state === undefined) return
      const { error } = state
      state.error = undefined
      return error
    },

    /**
     * Throttle a probe whose evaluation exceeded its time budget in the worker, e.g. while evaluating its template.
     * Called by the worker after the result has been reported.
     *
     * @param {string} probeId - The probe id.
     */
    evaluationTimedOut (probeId) {
      throttleByProbeId.set(probeId, {
        untilNs: process.hrtime.bigint() + CONDITION_ERROR_THROTTLE_NS,
        timedOut: true,
        // A hit that raced this request may have recorded a condition error that its pause has yet to report
        error: throttleByProbeId.get(probeId)?.error,
      })
    },

    /**
     * Remove cached sampling state for a probe.
     *
     * @param {string} probeId - The probe id.
     * @param {number} probeIndex - The worker-side probe sampling index.
     */
    remove (probeId, probeIndex) {
      lastCaptureNsByProbeId.delete(probeId)
      throttleByProbeId.delete(probeId)
      budgetByProbeIndex.delete(probeIndex)
      exhaustedProbeIndexes.delete(probeIndex)
    },
  }

  /**
   * Get the event budget of a probe, creating it when the first hit of the probe tries to use it.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {number} limit - The most events the probe may emit per budget window.
   * @param {number} windowNs - The budget window in nanoseconds, or `0` for the life of the probe.
   */
  function getBudget (probeIndex, limit, windowNs) {
    let budget = budgetByProbeIndex.get(probeIndex)
    if (budget === undefined) {
      budget = createProbeBudget(limit, windowNs)
      budgetByProbeIndex.set(probeIndex, budget)
    }
    return budget
  }

  /**
   * Check, without consuming it, whether the event budget of a probe is known to be exhausted, so a hit that can't be
   * emitted can skip its evaluation. Only a budget that a hit already found exhausted is checked, which keeps the cost
   * of other probe hits down.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {bigint} now - The current time.
   */
  function isBudgetExhausted (probeIndex, now) {
    if (!exhaustedProbeIndexes.has(probeIndex)) return false
    return /** @type {ProbeBudget} */ (budgetByProbeIndex.get(probeIndex)).isExhausted(Number(now))
  }

  /**
   * Record a probe hit dropped because the event budget of the probe is exhausted, and report the exhaustion if it's
   * new.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe produces snapshots.
   */
  function budgetExceeded (probeIndex, isSnapshotProducingProbe) {
    guardrailMetrics.eventSkipped(
      SKIPPED_REASON.BUDGET_EXCEEDED,
      isSnapshotProducingProbe ? EVENT_TYPE.SNAPSHOT : EVENT_TYPE.LOG
    )
    if (!exhaustedProbeIndexes.has(probeIndex)) {
      exhaustedProbeIndexes.add(probeIndex)
      onBudgetChange(probeIndex, true)
    }
    return false
  }

  /**
   * Hand a probe hit over to the worker if its event budget allows it, and count it against that budget. The event
   * budget is the last gate before the hit becomes an event, so only hits that passed the condition and sampling use
   * it.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {number} value - The value to hand over: the probe sampling index, possibly with flags set.
   * @param {bigint} now - The current time.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe produces snapshots.
   * @param {number} budgetLimit - The most events the probe may emit per event budget window.
   * @param {number} budgetWindowNs - The event budget window in nanoseconds, or `0` for the life of the probe.
   */
  function admit (probeIndex, value, now, isSnapshotProducingProbe, budgetLimit, budgetWindowNs) {
    const budget = getBudget(probeIndex, budgetLimit, budgetWindowNs)
    const nowNs = Number(now)
    if (!budget.hasCapacity(nowNs)) return budgetExceeded(probeIndex, isSnapshotProducingProbe)
    if (!storeSampledProbeIndex(value)) return false
    budget.consume(nowNs)
    if (exhaustedProbeIndexes.delete(probeIndex)) onBudgetChange(probeIndex, false)
    return true
  }

  /**
   * Check if a probe is skipped at entry because of a recent evaluation error, recording the skip when the error was
   * an exceeded time budget.
   *
   * @param {string} probeId - The probe id.
   * @param {bigint | undefined} now - The current time, if already available.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe produces snapshots.
   */
  function isThrottled (probeId, now, isSnapshotProducingProbe) {
    const state = throttleByProbeId.get(probeId)
    if (state === undefined) return false
    now ??= process.hrtime.bigint()
    if (now >= state.untilNs) {
      throttleByProbeId.delete(probeId)
      return false
    }
    if (state.timedOut) {
      guardrailMetrics.eventSkipped(
        SKIPPED_REASON.EVALUATION_TIMEOUT,
        isSnapshotProducingProbe ? EVENT_TYPE.SNAPSHOT : EVENT_TYPE.LOG
      )
    }
    return true
  }

  /**
   * Decide if a probe hit should be sampled and store the sampled probe index for the debugger worker.
   *
   * Snapshot-producing probes hit within an active trace share one sampling decision per trace, so a trace emits the
   * snapshots of all of its probes or none of them. Other hits are sampled independently.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {string} probeId - The probe id.
   * @param {bigint} now - The current time.
   * @param {bigint} nsBetweenSampling - Minimum nanoseconds between samples for this probe.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe counts toward the global snapshot sample limit.
   * @param {number} budgetLimit - The most events the probe may emit per event budget window.
   * @param {number} budgetWindowNs - The event budget window in nanoseconds, or `0` for the life of the probe.
   */
  function sample (
    probeIndex, probeId, now, nsBetweenSampling, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
  ) {
    if (isSnapshotProducingProbe) {
      const span = /** @type {ActiveSpan | null | undefined} */ (legacyStorage.getStore()?.span)
      const trace = span?.context()._trace
      // The span processor empties `started` once all spans of a trace have finished. A probe hit under such a trace
      // runs in a context that outlived it, e.g. a connection pool or event emitter callback bound to a request that
      // has since ended. Coordinating that hit would let a decision made for the old request silence the probe, or
      // limit it to a single snapshot, for as long as the context lives, so it's sampled independently instead.
      if (trace !== undefined && trace.started.length !== 0) {
        return sampleInTrace(trace, probeIndex, probeId, now, nsBetweenSampling, budgetLimit, budgetWindowNs)
      }
    }

    if (isRateLimited(probeId, now, nsBetweenSampling, isSnapshotProducingProbe)) return false
    return commitSample(probeIndex, probeId, now, isSnapshotProducingProbe, budgetLimit, budgetWindowNs)
  }

  /**
   * Sample a snapshot-producing probe hit using the sampling decision of its trace. The first such probe hit in the
   * trace makes the decision for all of them, subject to its per-probe rate limit and the global snapshot rate limit.
   * If the trace is sampled, each probe then emits once in it without being subject to the rate limits, so the trace
   * emits a complete set of snapshots. Those snapshots still count toward the rate limits. Any that exceed the global
   * snapshot rate limit are carried over into its following windows, so later traces are less likely to be sampled
   * until the excess is made up.
   *
   * @param {LocalTrace} trace - The trace the probe was hit in.
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {string} probeId - The probe id.
   * @param {bigint} now - The current time.
   * @param {bigint} nsBetweenSampling - Minimum nanoseconds between samples for this probe.
   * @param {number} budgetLimit - The most events the probe may emit per event budget window.
   * @param {number} budgetWindowNs - The event budget window in nanoseconds, or `0` for the life of the probe.
   */
  function sampleInTrace (trace, probeIndex, probeId, now, nsBetweenSampling, budgetLimit, budgetWindowNs) {
    const emittedProbes = emittedProbesByTrace.get(trace)

    if (emittedProbes === undefined) {
      if (isRateLimited(probeId, now, nsBetweenSampling, true)) {
        emittedProbesByTrace.set(trace, false)
        return false
      }
      // If the sampled probe can't be handed over, or its event budget is exhausted, no decision is made, so the next
      // probe hit in the trace makes it
      if (!commitSample(probeIndex, probeId, now, true, budgetLimit, budgetWindowNs)) return false
      emittedProbesByTrace.set(trace, new Set([probeIndex]))
      return true
    }

    if (emittedProbes === false || emittedProbes.has(probeIndex)) {
      guardrailMetrics.eventSkipped(SKIPPED_REASON.RATE_LIMIT_PROBE, EVENT_TYPE.SNAPSHOT)
      return false
    }

    if (!commitSample(probeIndex, probeId, now, true, budgetLimit, budgetWindowNs)) return false
    emittedProbes.add(probeIndex)
    return true
  }

  /**
   * Check the per-probe and global rate limits, recording the skip if a limit is reached.
   *
   * @param {string} probeId - The probe id.
   * @param {bigint} now - The current time.
   * @param {bigint} nsBetweenSampling - Minimum nanoseconds between samples for this probe.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe is subject to the global snapshot sample limit.
   */
  function isRateLimited (probeId, now, nsBetweenSampling, isSnapshotProducingProbe) {
    const lastCaptureNs = lastCaptureNsByProbeId.get(probeId)
    if (lastCaptureNs !== undefined && now - lastCaptureNs < nsBetweenSampling) {
      guardrailMetrics.eventSkipped(
        SKIPPED_REASON.RATE_LIMIT_PROBE,
        isSnapshotProducingProbe ? EVENT_TYPE.SNAPSHOT : EVENT_TYPE.LOG
      )
      return true
    }

    return isSnapshotProducingProbe && isGloballyRateLimited(now)
  }

  /**
   * Check the global snapshot rate limit, recording the skip if it is reached.
   *
   * @param {bigint} now - The current time.
   */
  function isGloballyRateLimited (now) {
    advanceGlobalSnapshotWindow(now)
    if (snapshotsCountedInWindow < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY) return false
    guardrailMetrics.eventSkipped(SKIPPED_REASON.RATE_LIMIT_GLOBAL, EVENT_TYPE.SNAPSHOT)
    return true
  }

  /**
   * Start a new window of the global snapshot rate limit if the current one has passed. Snapshots counted in excess of
   * the limit are carried over, reduced by the limit for each window that has passed since.
   *
   * @param {bigint} now - The current time.
   */
  function advanceGlobalSnapshotWindow (now) {
    const elapsedNs = now - globalSnapshotSamplingRateWindowStart
    if (elapsedNs <= ONE_SECOND_NS) return
    const allowance = Number(elapsedNs / ONE_SECOND_NS) * MAX_SNAPSHOTS_PER_SECOND_GLOBALLY
    snapshotsCountedInWindow = Math.max(snapshotsCountedInWindow - allowance, 0)
    globalSnapshotSamplingRateWindowStart = now
  }

  /**
   * Store the sampled probe index for the debugger worker and count the sample toward the rate limits and the event
   * budget of the probe. The event budget is the last gate: a sample that would exceed it is dropped.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {string} probeId - The probe id.
   * @param {bigint} now - The current time.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe counts toward the global snapshot sample limit.
   * @param {number} budgetLimit - The most events the probe may emit per event budget window.
   * @param {number} budgetWindowNs - The event budget window in nanoseconds, or `0` for the life of the probe.
   */
  function commitSample (probeIndex, probeId, now, isSnapshotProducingProbe, budgetLimit, budgetWindowNs) {
    if (!admit(probeIndex, probeIndex, now, isSnapshotProducingProbe, budgetLimit, budgetWindowNs)) return false

    if (isSnapshotProducingProbe) {
      advanceGlobalSnapshotWindow(now)
      snapshotsCountedInWindow++
    }

    lastCaptureNsByProbeId.set(probeId, now)
    return true
  }

  /**
   * Throttle a probe whose condition failed and request a pause so the error can be reported. Error results bypass the
   * per-probe and global rate limits: they are rate limited by the throttle instead, which allows one error result per
   * probe per window. They are events like any other though, so they use the event budget of the probe.
   *
   * @param {number} probeIndex - The worker-side probe sampling index.
   * @param {string} probeId - The probe id.
   * @param {bigint} now - The current time.
   * @param {string} error - The error description.
   * @param {boolean} timedOut - Whether the error is an exceeded time budget.
   * @param {boolean} isSnapshotProducingProbe - Whether this probe produces snapshots.
   * @param {number} budgetLimit - The most events the probe may emit per event budget window.
   * @param {number} budgetWindowNs - The event budget window in nanoseconds, or `0` for the life of the probe.
   */
  function recordConditionError (
    probeIndex, probeId, now, error, timedOut, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
  ) {
    const stored = admit(
      probeIndex, probeIndex | CONDITION_ERROR_FLAG, now, isSnapshotProducingProbe, budgetLimit, budgetWindowNs
    )
    throttleByProbeId.set(probeId, {
      untilNs: now + CONDITION_ERROR_THROTTLE_NS,
      timedOut,
      error: stored ? error : undefined,
    })
    return stored
  }

  /**
   * Hand a sampled probe index over to the worker for the upcoming pause.
   *
   * @param {number} value - The probe sampling index, possibly with flags set.
   */
  function storeSampledProbeIndex (value) {
    const sampledProbeCount = Atomics.add(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 1)
    if (sampledProbeCount >= MAX_SAMPLED_PROBES_PER_PAUSE) {
      Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_OVERFLOW_INDEX, 1)
      return false
    }
    Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START + sampledProbeCount, value)
    return true
  }

  return buffer
}

/**
 * Remove the runtime sampler from the debuggee context.
 */
function uninstallProbeSampler () {
  delete ddTraceGlobal[Symbol.for(PROBE_SAMPLER_SYMBOL)]
}

/**
 * Describe a value thrown by a probe condition without invoking user code. Conditions can throw anything, including
 * errors with accessors and proxies whose traps have side effects.
 *
 * @param {unknown} error - The thrown value.
 */
function describeError (error) {
  if (typeof error === 'string') return truncateErrorDescription(error)
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
    return 'Unknown evaluation error'
  }

  const name = getErrorStringProperty(error, 'name')
  const message = getErrorStringProperty(error, 'message')
  if (name === undefined) return truncateErrorDescription(message ?? 'Unknown evaluation error')
  if (message === undefined) return truncateErrorDescription(name)

  return truncateErrorDescription(`${name}: ${message}`)
}

/**
 * Bound an error description before retaining or transferring it.
 *
 * @param {string} description - The description to bound.
 */
function truncateErrorDescription (description) {
  return description.length > MAX_MESSAGE_LENGTH
    ? `${description.slice(0, MAX_MESSAGE_LENGTH)}…`
    : description
}

/**
 * Read a string-valued error property without invoking accessors or proxy traps.
 *
 * @param {object} error - The thrown object to inspect.
 * @param {'name' | 'message'} property - The property to find.
 * @returns {string | void}
 */
function getErrorStringProperty (error, property) {
  while (error !== null) {
    if (types.isProxy(error)) return
    const descriptor = Object.getOwnPropertyDescriptor(error, property)
    if (descriptor !== undefined) return typeof descriptor.value === 'string' ? descriptor.value : undefined
    error = Object.getPrototypeOf(error)
  }
}

/**
 * Describe a condition evaluation that exceeded its time budget.
 *
 * @param {bigint} elapsedNs - The time the evaluation took.
 */
function describeTimeout (elapsedNs) {
  return `Condition evaluation exceeded its time budget of ${evaluationTimeoutNs / 1_000_000n}ms ` +
    `(took ${(Number(elapsedNs) / 1_000_000).toFixed(1)}ms)`
}

/**
 * Create the shared buffer used to hand sampled probe indexes from breakpoint conditions to the debugger worker.
 *
 * @returns {SharedArrayBuffer}
 */
function createProbeSamplerBuffer () {
  return new SharedArrayBuffer(
    (SAMPLED_PROBE_INDEXES_START + MAX_SAMPLED_PROBES_PER_PAUSE) * Int32Array.BYTES_PER_ELEMENT
  )
}
