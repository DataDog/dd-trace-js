'use strict'

const PARAMETER = 'dd_evaluation_telemetry_opt_out'
const OPT_OUT_DECISION = 'evaluationTelemetryOptedOut'

/** Gates an owned telemetry hook without changing evaluation or exposure handling. */
class EvaluationTelemetryOptOutHook {
  #delegate

  /**
   * @param {import('@openfeature/server-sdk').Hook & { discardDependencyEvaluations?: Function }} delegate
   */
  constructor (delegate) {
    this.#delegate = delegate
  }

  /** @param {import('@openfeature/core').HookContext} hookContext */
  before (hookContext) {
    hookContext.hookData.set(OPT_OUT_DECISION, isOptedOut(hookContext.context))
  }

  /** @param {import('@openfeature/core').HookContext} hookContext */
  error (hookContext) {
    // A customer before hook can fail before this hook runs. Capture opt-out before customer error hooks change it.
    if (!hookContext.hookData.has(OPT_OUT_DECISION)) {
      hookContext.hookData.set(OPT_OUT_DECISION, isOptedOut(hookContext.context))
    }
  }

  /**
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   * @param {import('@openfeature/core').HookHints} [hints]
   */
  finally (hookContext, evaluationDetails, hints) {
    const optedOut = hookContext.hookData.get(OPT_OUT_DECISION) === true
    if (optedOut) {
      return this.#delegate.discardDependencyEvaluations?.(hookContext, evaluationDetails, hints)
    }
    return this.#delegate.finally?.(hookContext, evaluationDetails, hints)
  }
}

/** @param {import('@openfeature/core').EvaluationContext} context */
function isOptedOut (context) {
  try {
    return context?.[PARAMETER] === true
  } catch {
    // An unreadable attribute is not boolean true and must not change the evaluation result.
    return false
  }
}

module.exports = EvaluationTelemetryOptOutHook
module.exports.isOptedOut = isOptedOut
