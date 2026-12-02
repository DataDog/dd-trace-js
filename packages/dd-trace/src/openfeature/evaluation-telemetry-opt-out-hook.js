'use strict'

const PARAMETER = 'dd_evaluation_telemetry_opt_out'

/** Gates an owned telemetry hook without changing evaluation or exposure handling. */
class EvaluationTelemetryOptOutHook {
  #delegate
  #decisions = new WeakMap()

  /**
   * @param {import('@openfeature/server-sdk').Hook & { discardDependencyEvaluations?: Function }} delegate
   */
  constructor (delegate) {
    this.#delegate = delegate
  }

  /** @param {import('@openfeature/core').HookContext} hookContext */
  before (hookContext) {
    // Hook context identity is stable across stages, including each MultiProvider branch.
    this.#decisions.set(hookContext, isOptedOut(hookContext.context))
  }

  /** @param {import('@openfeature/core').HookContext} hookContext */
  error (hookContext) {
    // A customer before hook can fail before this hook runs. Capture opt-out before customer error hooks change it.
    if (!this.#decisions.has(hookContext)) {
      this.#decisions.set(hookContext, isOptedOut(hookContext.context))
    }
  }

  /**
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   * @param {import('@openfeature/core').HookHints} [hints]
   */
  after (hookContext, evaluationDetails, hints) {
    const optedOut = this.#decisions.get(hookContext) === true
    // The dependency hook's after stage only creates an invocation alias. Keep it
    // so its terminal discard cannot fall back to a context shared by concurrent calls.
    if (!optedOut || typeof this.#delegate.discardDependencyEvaluations === 'function') {
      return this.#delegate.after?.(hookContext, evaluationDetails, hints)
    }
  }

  /**
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   * @param {import('@openfeature/core').HookHints} [hints]
   */
  finally (hookContext, evaluationDetails, hints) {
    const optedOut = this.#decisions.get(hookContext) === true || isOptedOut(hookContext.context)
    this.#decisions.delete(hookContext)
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
