'use strict'

const { MAX_EVALUATION_TIMESTAMP_MS } = require('../constants/constants')
const { snapshotFeatures } = require('./split-features')
const { snapshotEvaluationContext } = require('./flag-evaluation-context')
const {
  recordContextTruncated, recordDropped, recordHookError, recordTargetingKeyOmitted,
} = require('./flag-evaluation-telemetry')
const FlagEvaluationsWriter = require('./flag-evaluations')
const { setExposureDeliveryStrategy } = require('./util')

/** Coordinates immediate OTel counts with deferred Datadog evaluation telemetry. */
class DatadogTelemetryHook {
  /** @type {FlagEvaluationsWriter | undefined} */
  #writer
  /** @type {import('../eval-metrics-hook') | undefined} */
  #evalMetricsHook
  #closed = false
  #stopDeliveryStrategy
  #dependencyTelemetrySidecar

  /**
   * @param {import('../../config/config-base')} config
   * @param {import('../../../../../vendor/dist/@datadog/openfeature-node-server').DependencyTelemetrySidecar}
   * dependencyTelemetrySidecar
   * @param {import('../eval-metrics-hook') | undefined} evalMetricsHook
   */
  constructor (config, dependencyTelemetrySidecar, evalMetricsHook) {
    const evaluationCountsEnabled = config.featureFlags?.DD_FLAGGING_EVALUATION_COUNTS_ENABLED !== false
    const writer = evaluationCountsEnabled ? new FlagEvaluationsWriter(config) : undefined
    this.#writer = writer
    this.#evalMetricsHook = evalMetricsHook
    this.#dependencyTelemetrySidecar = dependencyTelemetrySidecar
    if (writer !== undefined) {
      this.#stopDeliveryStrategy = setExposureDeliveryStrategy(config, (enabled, route) => {
        if (this.#closed) return
        writer.setEnabled(enabled, route)
      })
    }
  }

  /**
   * Retain an invocation-local alias before a later application hook can replace
   * the successful result and its metadata with an error result.
   *
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   */
  after (hookContext, evaluationDetails) {
    try {
      this.#dependencyTelemetrySidecar?.associateDependencyEvaluations(hookContext, evaluationDetails?.flagMetadata)
    } catch {
      recordHookError()
    }
  }

  /**
   * Provider hooks run in finally even when the SDK short-circuits before resolution.
   * Consent belongs to the captured result, never the provider's current configuration.
   *
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   */
  finally (hookContext, evaluationDetails) {
    this.#captureDependencies(hookContext, evaluationDetails, true)
    this.#capture(hookContext.flagKey, hookContext, evaluationDetails)
  }

  /**
   * Release prerequisite evaluation telemetry for an opted-out invocation without
   * touching its separately staged, transactional prerequisite exposures.
   *
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   */
  discardDependencyEvaluations (hookContext, evaluationDetails) {
    this.#captureDependencies(hookContext, evaluationDetails, false)
  }

  /**
   * Drain after every application after hook has run and the terminal opt-out decision permits publication.
   *
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   * @param {boolean} [publishEVP]
   */
  #captureDependencies (hookContext, evaluationDetails, publishEVP = true) {
    try {
      const writerAvailable = !this.#closed && this.#writer?.getUnavailableReason() === undefined &&
        this.#writer?.hasCapacity() === true
      const canRecoverByContext = this.#evalMetricsHook !== undefined || writerAvailable
      const dependencies = this.#takeDependencies(hookContext, evaluationDetails, canRecoverByContext)
      for (const dependency of dependencies) {
        const details = {
          ...dependency.details,
          flagKey: dependency.flagKey,
          flagMetadata: dependency.details.flagMetadata ?? {},
        }
        try {
          this.#evalMetricsHook?.record(dependency.flagKey, details)
        } catch {
          recordHookError()
        }
        if (publishEVP) this.#capture(dependency.flagKey, hookContext, details)
      }
    } catch {
      recordHookError()
    }
  }

  /**
   * @param {import('@openfeature/core').HookContext} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   * @param {boolean} allowContextFallback
   */
  #takeDependencies (hookContext, evaluationDetails, allowContextFallback) {
    const sidecar = this.#dependencyTelemetrySidecar
    if (!sidecar) return []
    let dependencies = sidecar.takeDependencyEvaluations(
      evaluationDetails?.flagMetadata,
      hookContext
    )
    if (dependencies.length === 0 && allowContextFallback) {
      let context
      try {
        context = hookContext.context
      } catch {
        // An unreadable context cannot recover a batch whose normal aliases were replaced.
      }
      dependencies = sidecar.takeDependencyEvaluations(undefined, undefined, context)
    }
    return dependencies
  }

  /**
   * Capture a root or prerequisite evaluation with the same privacy and capacity rules.
   *
   * @param {string} flagKey
   * @param {{ context?: import('@openfeature/core').EvaluationContext }} hookContext
   * @param {import('@openfeature/core').EvaluationDetails<import('@openfeature/core').FlagValue>} evaluationDetails
   */
  #capture (flagKey, hookContext, evaluationDetails) {
    try {
      const writer = this.#writer
      if (writer === undefined) return
      const unavailableReason = this.#closed ? 'closed' : writer.getUnavailableReason()
      if (unavailableReason !== undefined) {
        recordDropped(unavailableReason)
        return
      }
      if (!writer.hasCapacity()) {
        recordDropped('pre_queue_overflow')
        return
      }

      const metadata = evaluationDetails.flagMetadata
      const consent = metadata?.__dd_observe_full_evaluation_data === true
      const capturedTime = metadata?.__dd_eval_timestamp_ms
      const timestamp = typeof capturedTime === 'number' && Number.isSafeInteger(capturedTime) &&
        Math.abs(capturedTime) <= MAX_EVALUATION_TIMESTAMP_MS
        ? capturedTime
        : Date.now()
      const context = hookContext.context
      let targetingKey
      try {
        targetingKey = context?.targetingKey
      } catch {
        // An unreadable identity must not discard an otherwise valid evaluation count.
        recordTargetingKeyOmitted()
      }
      let attrs
      if (consent) {
        let snapshot
        try {
          snapshot = snapshotEvaluationContext(context)
        } catch {
          // Preserve the evaluation count without the failed context. Never log caller-controlled errors.
          recordContextTruncated('snapshot_error')
        }
        if (snapshot !== undefined) {
          attrs = snapshot.attrs
          for (const reason of snapshot.reasons) recordContextTruncated(reason)
        }
      }

      writer.enqueue({
        flagKey,
        variant: evaluationDetails.variant,
        allocationKey: typeof metadata?.__dd_allocation_key === 'string' ? metadata.__dd_allocation_key : undefined,
        features: metadata?.__dd_has_evaluation_features === true
          ? snapshotFeatures(metadata, '__dd_evaluation_feature.')
          : undefined,
        runtimeDefault: evaluationDetails.variant === undefined,
        errorCode: evaluationDetails.errorCode,
        targetingKey,
        attrs,
        observeFullEvaluationData: consent,
        timestamp,
      })
    } catch {
      recordHookError()
    }
  }

  destroy () {
    if (this.#closed) return
    this.#closed = true
    this.#stopDeliveryStrategy?.()
    this.#writer?.destroy()
  }
}

module.exports = DatadogTelemetryHook
