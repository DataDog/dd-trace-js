'use strict'

const log = require('../log')
const { isOptedOut } = require('./evaluation-telemetry-opt-out-hook')

const METER_NAME = 'dd-trace-js/openfeature'
const COUNTER_NAME = 'feature_flag.evaluations'
const COUNTER_DESCRIPTION = 'Number of feature flag evaluations'
const COUNTER_UNIT = '{evaluation}'
const OPT_OUT_DECISION = 'evaluationTelemetryOptedOut'

let rootContext

/**
 * OpenFeature hook that tracks feature flag evaluation metrics using an
 * OpenTelemetry counter.
 *
 * It can be pushed directly onto a provider's `hooks` array. The `finally`
 * stage records the counter. When per-subject opt-out is enabled, `before`
 * captures the decision from the merged context after customer `before` hooks.
 * If an earlier `before` hook fails, `error` captures the decision instead.
 * OpenFeature hook data carries that decision to `finally`.
 *
 * We use the `finally` stage
 * (not diagnostic channels inside the provider's `resolve*` methods) because
 * the OpenFeature SDK short-circuits before calling the provider when it is in
 * NOT_READY state; the `finally` hook still fires, ensuring all evaluations are
 * captured. It also catches type-mismatch errors detected by the SDK client
 * after the provider returns.
 *
 * The counter is created lazily on the first successful `finally()` call rather
 * than in the constructor. This is necessary because `FlaggingProvider` is
 * constructed eagerly by `proxy.js#updateTracing()`, which runs *before*
 * `initializeOpenTelemetryMetrics()` sets the global OTel meter provider.
 * Calling `getMeter()` in the constructor would return the noop meter and
 * produce a noop counter that silently discards all measurements. By deferring
 * to `finally()` time we give the meter provider a chance to be set up first.
 *
 * If counter creation fails (e.g. the OTel API is not yet available), the call
 * is silently skipped and retried on the next `finally()` invocation.
 *
 * When `config.DD_METRICS_OTEL_ENABLED` is false, `finally()` is always a no-op.
 */
class EvalMetricsHook {
  #enabled = false
  #counter = null
  #enableOptOut = false

  /**
   * @param {import('../config')} config - Tracer configuration object
   * @param {boolean} [enableOptOut] - Remove trace correlation when the evaluation opts out
   */
  constructor (config, enableOptOut = false) {
    this.#enabled = config.DD_METRICS_OTEL_ENABLED === true
    this.#enableOptOut = enableOptOut
  }

  /** @param {import('@openfeature/core').HookContext} hookContext */
  before (hookContext) {
    if (this.#enableOptOut) hookContext.hookData.set(OPT_OUT_DECISION, isOptedOut(hookContext.context))
  }

  /** @param {import('@openfeature/core').HookContext} hookContext */
  error (hookContext) {
    if (this.#enableOptOut && !hookContext.hookData.has(OPT_OUT_DECISION)) {
      hookContext.hookData.set(OPT_OUT_DECISION, isOptedOut(hookContext.context))
    }
  }

  /**
   * Returns the OTel counter, creating it on first successful call.
   * Returns `null` if counter creation fails; will retry on next call.
   *
   * @returns {import('@opentelemetry/api').Counter | null}
   */
  #getCounter () {
    if (this.#counter) return this.#counter

    try {
      const { metrics } = require('@opentelemetry/api')
      const meter = metrics.getMeter(METER_NAME)
      this.#counter = meter.createCounter(COUNTER_NAME, {
        description: COUNTER_DESCRIPTION,
        unit: COUNTER_UNIT,
      })
    } catch (e) {
      log.warn('EvalMetricsHook: failed to create counter: %s', e.message)
    }

    return this.#counter
  }

  /**
   * Called by the OpenFeature SDK after every flag evaluation (success or error).
   *
   * @param {import('@openfeature/core').HookContext} hookContext - Hook context containing the flag key
   * @param {{ variant?: string, reason?: string, errorCode?: string, flagMetadata?: object }} evaluationDetails
   *   - Full evaluation details
   */
  finally (hookContext, evaluationDetails) {
    const optedOut = this.#enableOptOut && hookContext.hookData.get(OPT_OUT_DECISION) === true
    this.record(hookContext?.flagKey, evaluationDetails, optedOut)
  }

  /**
   * Records one root or prerequisite evaluation immediately.
   *
   * @param {string | undefined} flagKey
   * @param {{ variant?: string, reason?: string, errorCode?: string, flagMetadata?: object }} evaluationDetails
   *   - Full evaluation details
   * @param {boolean} [optedOut] - Omit trace correlation for this measurement
   */
  record (flagKey, evaluationDetails, optedOut = false) {
    if (!this.#enabled) return

    const counter = this.#getCounter()
    if (!counter) return

    const attributes = {
      'feature_flag.key': flagKey ?? '',
      'feature_flag.result.variant': evaluationDetails?.variant ?? '',
      'feature_flag.result.reason': evaluationDetails?.reason?.toLowerCase() ?? 'unknown',
    }

    const errorCode = evaluationDetails?.errorCode
    if (errorCode) {
      attributes['error.type'] = errorCode.toLowerCase()
    }

    const allocationKey = evaluationDetails?.flagMetadata?.allocationKey
    if (allocationKey) {
      attributes['feature_flag.result.allocation_key'] = allocationKey
    }

    if (optedOut) {
      rootContext ??= require('@opentelemetry/api').ROOT_CONTEXT
      counter.add(1, attributes, rootContext)
    } else {
      counter.add(1, attributes)
    }
  }
}

module.exports = EvalMetricsHook
