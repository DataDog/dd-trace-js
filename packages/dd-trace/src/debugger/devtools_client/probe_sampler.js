'use strict'

const { DD_TRACE_SYMBOL, PROBE_SAMPLER_SYMBOL } = require('../probe_sampler_constants')

const SAMPLER_EXPRESSION = `globalThis[Symbol.for(${JSON.stringify(DD_TRACE_SYMBOL)})]?.` +
  `[Symbol.for(${JSON.stringify(PROBE_SAMPLER_SYMBOL)})]`

module.exports = {
  compileBreakpointCondition,
  getEvaluationTimedOutExpression,
  getRemoveProbeExpression,
  getTakeConditionErrorExpression,
  isSnapshotProducingProbe,
}

/**
 * Determine whether a probe produces snapshots. Probes that capture the full local state and probes that only capture
 * specific expressions both emit snapshot payloads, so they share the snapshot sampling defaults and count towards the
 * global snapshot rate limit.
 *
 * @param {{ captureSnapshot?: boolean, compiledCaptureExpressions?: object[] }} probe - The probe to inspect.
 */
function isSnapshotProducingProbe (probe) {
  return probe.captureSnapshot === true || probe.compiledCaptureExpressions !== undefined
}

/**
 * Build the expression that throttles a probe whose evaluation exceeded its time budget in the worker. Called by the
 * devtools worker and evaluated on the debuggee.
 *
 * @param {string} id - The probe id.
 */
function getEvaluationTimedOutExpression (id) {
  return `${SAMPLER_EXPRESSION}?.evaluationTimedOut(${JSON.stringify(id)})`
}

/**
 * Build the expression that removes a probe from runtime sampler state. Called by the devtools worker and evaluated on
 * the debuggee.
 *
 * @param {{ id: string, samplingIndex: number }} probe - The probe to remove.
 */
function getRemoveProbeExpression ({ id, samplingIndex }) {
  return `${SAMPLER_EXPRESSION}?.remove(${JSON.stringify(id)}, ${samplingIndex})`
}

/**
 * Build the expression that hands over the condition error recorded for a probe. Called by the devtools worker and
 * evaluated on the paused frame of the debuggee.
 *
 * @param {string} id - The probe id.
 */
function getTakeConditionErrorExpression (id) {
  return `${SAMPLER_EXPRESSION}?.takeConditionError(${JSON.stringify(id)})`
}

/**
 * @typedef {object} SampledProbe
 * @property {string} id
 * @property {number} samplingIndex
 * @property {bigint} nsBetweenSampling
 * @property {{ limit: number, windowNs: number }} budget
 * @property {string} [condition]
 * @property {boolean} [captureSnapshot]
 * @property {object[]} [compiledCaptureExpressions]
 */

/**
 * Build a Chrome DevTools breakpoint condition that samples all matching probes at a location. Called by the devtools
 * worker.
 *
 * @param {SampledProbe[]} probes - The probes at the breakpoint location.
 */
function compileBreakpointCondition (probes) {
  const probeConditions = probes.map(compileProbeCondition)

  // NOTE: $dd_sampler is read from the realm-local `globalThis` where it was installed (the main
  // realm). A probe whose code runs in a different V8 realm (e.g. a `vm.createContext` script with a
  // file-path filename) won't see it and will silently never fire. Known limitation: a breakpoint
  // condition has no realm-independent handle to reach, so we degrade rather than crash.
  return `(() => {
    const $dd_sampler = ${SAMPLER_EXPRESSION}
    if ($dd_sampler === undefined) return false
    let $dd_sampled = false
    ${probeConditions.join('\n    ')}
    return $dd_sampled
  })()`
}

/**
 * Build the condition fragment for a single probe. Called by the devtools worker while building breakpoint conditions.
 *
 * @param {SampledProbe} probe - The probe to sample.
 */
function compileProbeCondition (probe) {
  const index = probe.samplingIndex
  const id = JSON.stringify(probe.id)
  const producesSnapshot = isSnapshotProducingProbe(probe)
  const samplingArgs = `${probe.nsBetweenSampling}n, ${producesSnapshot}`
  const budgetArgs = `${probe.budget.limit}, ${probe.budget.windowNs}`

  if (probe.condition === undefined) {
    const decision = `$dd_sampler.makeSampleDecision(${index}, ${id}, ${samplingArgs}, ${budgetArgs})`
    return `$dd_sampled = ${decision} || $dd_sampled`
  }

  // The sampler times the condition against the evaluation budget, from `shouldEvaluateCondition` until it either
  // returns or throws. A condition that throws or exceeds its budget is reported once per throttle window and skipped
  // at probe entry in between. A probe whose event budget is exhausted is skipped at probe entry too.
  const error = `$dd_sampler.conditionError(${index}, ${id}, $dd_error, ${producesSnapshot}, ${budgetArgs})`
  return `if ($dd_sampler.shouldEvaluateCondition(${index}, ${id}, ${producesSnapshot})) {
      try {
        $dd_sampled = $dd_sampler.conditionEvaluated(${index}, ${id}, (${probe.condition}) === true,
          ${samplingArgs}, ${budgetArgs}) || $dd_sampled
      } catch ($dd_error) {
        $dd_sampled = ${error} || $dd_sampled
      }
    }`
}
