'use strict'

const assert = require('node:assert/strict')

const { beforeEach, describe, it } = require('mocha')
require('../setup/mocha')

const { storage } = require('../../../datadog-core')
const { MAX_MESSAGE_LENGTH } = require('../../src/debugger/constants')
const {
  CONDITION_ERROR_FLAG,
  CONDITION_ERROR_THROTTLE_NS,
  MAX_SAMPLED_PROBES_PER_PAUSE,
  SAMPLED_PROBE_COUNT_INDEX,
  SAMPLED_PROBE_INDEXES_START,
  SAMPLED_PROBE_OVERFLOW_INDEX,
} = require('../../src/debugger/probe_sampler_constants')
const { GuardrailMetrics } = require('../../src/debugger/guardrail-metrics')
const { installProbeSampler, uninstallProbeSampler } = require('../../src/debugger/probe_sampler')
const {
  compileBreakpointCondition,
  getRemoveProbeExpression,
  getTakeConditionErrorExpression,
} = require('../../src/debugger/devtools_client/probe_sampler')
const { MAX_SNAPSHOTS_PER_SECOND_GLOBALLY } = require('../../src/debugger/devtools_client/defaults')

const ddTraceSymbol = Symbol.for('dd-trace')
const samplerSymbol = Symbol.for('dd-trace.debugger.probeSampler')
const legacyStorage = storage('legacy')

/**
 * @typedef {object} RuntimeSampler
 * @property {Function} makeSampleDecision
 * @property {Function} shouldEvaluateCondition
 * @property {Function} conditionError
 * @property {Function} takeConditionError
 * @property {Function} conditionEvaluated
 * @property {Function} evaluationTimedOut
 * @property {Function} remove
 */

const EVALUATION_TIMEOUT_MS = 10
const samplerConfig = {
  dynamicInstrumentation: { DD_DYNAMIC_INSTRUMENTATION_EVALUATION_TIMEOUT_MS: EVALUATION_TIMEOUT_MS },
}
const HOUR_NS = 3_600_000_000_000
// The default budget: 10,000 events per hour
const budget = { limit: 10_000, windowNs: HOUR_NS }
const budgetArgs = /** @type {const} */ ([budget.limit, budget.windowNs])

/** @type {GuardrailMetrics} */
let guardrailMetrics

describe('probe sampler', function () {
  /** @type {typeof process.hrtime.bigint} */
  let originalHrtimeBigint
  /** @type {bigint} */
  let now

  beforeEach(function () {
    delete getDatadogGlobal()[samplerSymbol]
    guardrailMetrics = new GuardrailMetrics(GuardrailMetrics.createBuffer())
    originalHrtimeBigint = process.hrtime.bigint
    // Like the monotonic clock in production, well past 0, so the first sample starts the first rate limit window
    now = 3_600_000_000_000n
    process.hrtime.bigint = () => now
  })

  afterEach(function () {
    process.hrtime.bigint = originalHrtimeBigint
    delete getDatadogGlobal()[samplerSymbol]
  })

  describe('shared buffer', function () {
    it('should create a shared buffer with the expected layout', function () {
      const buffer = installProbeSampler(guardrailMetrics, samplerConfig, () => {})
      const sampledProbeIndexes = new Int32Array(buffer)

      assert(buffer instanceof SharedArrayBuffer)
      assert.strictEqual(sampledProbeIndexes.length, SAMPLED_PROBE_INDEXES_START + MAX_SAMPLED_PROBES_PER_PAUSE)
    })

    it('should initialize the shared buffer', function () {
      const installedBuffer = installProbeSampler(guardrailMetrics, samplerConfig, () => {})
      const installedSampledProbeIndexes = new Int32Array(installedBuffer)

      assert.strictEqual(Atomics.load(installedSampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 0)
      assert.strictEqual(Atomics.load(installedSampledProbeIndexes, SAMPLED_PROBE_OVERFLOW_INDEX), 0)
    })

    it('should remove the runtime sampler', function () {
      installSampler()
      uninstallProbeSampler()

      assert.strictEqual(getDatadogGlobal()[samplerSymbol], undefined)
    })
  })

  describe('generated expressions', function () {
    it('should compile a breakpoint condition for probes without conditions', function () {
      assert.strictEqual(compileBreakpointCondition([
        { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 200000n, budget },
        { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 200000n, budget: { limit: 5, windowNs: 0 } },
      ]), `(() => {
    const $dd_sampler = globalThis[Symbol.for("dd-trace")]?.[Symbol.for("dd-trace.debugger.probeSampler")]
    if ($dd_sampler === undefined) return false
    let $dd_sampled = false
    $dd_sampled = $dd_sampler.makeSampleDecision(0, "probe-1", 200000n, false, 10000, 3600000000000) || $dd_sampled
    $dd_sampled = $dd_sampler.makeSampleDecision(1, "probe-2", 200000n, false, 5, 0) || $dd_sampled
    return $dd_sampled
  })()`)
    })

    it('should compile a breakpoint condition for probes with conditions and snapshot capture', function () {
      assert.strictEqual(compileBreakpointCondition([
        {
          id: 'probe-1',
          samplingIndex: 0,
          nsBetweenSampling: 200000n,
          condition: '(foo) === (42)',
          captureSnapshot: true,
          budget: { limit: 500, windowNs: 86_400_000_000_000 },
        },
      ]), `(() => {
    const $dd_sampler = globalThis[Symbol.for("dd-trace")]?.[Symbol.for("dd-trace.debugger.probeSampler")]
    if ($dd_sampler === undefined) return false
    let $dd_sampled = false
    if ($dd_sampler.shouldEvaluateCondition(0, "probe-1", true)) {
      try {
        $dd_sampled = $dd_sampler.conditionEvaluated(0, "probe-1", ((foo) === (42)) === true,
          200000n, true, 500, 86400000000000) || $dd_sampled
      } catch ($dd_error) {
        $dd_sampled = $dd_sampler.conditionError(0, "probe-1", $dd_error, true, 500, 86400000000000) || $dd_sampled
      }
    }
    return $dd_sampled
  })()`)
    })

    it('should compile an expression that removes probe sampler state', function () {
      assert.strictEqual(getRemoveProbeExpression({ id: 'probe-1', samplingIndex: 3 }),
        'globalThis[Symbol.for("dd-trace")]?.[Symbol.for("dd-trace.debugger.probeSampler")]?.remove("probe-1", 3)')
    })

    it('should compile an expression that takes the recorded condition error of a probe', function () {
      assert.strictEqual(getTakeConditionErrorExpression('probe-1'),
        'globalThis[Symbol.for("dd-trace")]?.[Symbol.for("dd-trace.debugger.probeSampler")]' +
        '?.takeConditionError("probe-1")')
    })

    it('should pause for a condition error and skip the condition until the throttle window has passed', function () {
      installSampler()
      const sampler = getSampler()
      const probes = [{ id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 0n, condition: 'foo.bar', budget }]
      const breakpointCondition = compileBreakpointCondition(probes)
      const evaluate = () => {
        // eslint-disable-next-line no-new-func
        return new Function('foo', `return ${breakpointCondition}`)(undefined)
      }

      assert.strictEqual(evaluate(), true, 'should pause to report the error')
      assert.strictEqual(
        sampler.takeConditionError('probe-1'),
        "TypeError: Cannot read properties of undefined (reading 'bar')"
      )
      assert.strictEqual(evaluate(), false, 'should skip the condition while throttled')

      now += CONDITION_ERROR_THROTTLE_NS
      assert.strictEqual(evaluate(), true, 'should evaluate the condition again once the throttle window has passed')
    })

    it('should pause for a condition that exceeds the evaluation time budget and skip it afterwards', function () {
      installSampler()
      const sampler = getSampler()
      const probes = [{ id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 0n, condition: 'slow()', budget }]
      const breakpointCondition = compileBreakpointCondition(probes)
      const evaluate = (elapsedNs) => {
        // eslint-disable-next-line no-new-func
        return new Function('slow', `return ${breakpointCondition}`)(() => {
          now += elapsedNs
          return true
        })
      }

      assert.strictEqual(evaluate(BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n), true, 'should sample within budget')
      assert.strictEqual(sampler.takeConditionError('probe-1'), undefined)

      assert.strictEqual(evaluate(BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n + 1n), true, 'should pause for the error')
      assert.strictEqual(
        sampler.takeConditionError('probe-1'),
        'Condition evaluation exceeded its time budget of 10ms (took 10.0ms)'
      )
      assert.strictEqual(evaluate(0n), false, 'should skip the condition while throttled')
      assert.deepStrictEqual(drainGuardrailMetrics(), [
        ['events.skipped', ['event_type:log', 'reason:evaluationTimeout'], 1],
      ])
    })

    it('should report a condition that exceeds the evaluation time budget before throwing as a timeout', function () {
      installSampler()
      const sampler = getSampler()
      const probes = [{ id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 0n, condition: 'slow().bar', budget }]
      const breakpointCondition = compileBreakpointCondition(probes)
      const evaluate = (elapsedNs) => {
        // eslint-disable-next-line no-new-func
        return new Function('slow', `return ${breakpointCondition}`)(() => {
          now += elapsedNs
        })
      }

      assert.strictEqual(evaluate(BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n), true, 'should pause for the error')
      assert.strictEqual(
        sampler.takeConditionError('probe-1'),
        "TypeError: Cannot read properties of undefined (reading 'bar')"
      )
      assert.strictEqual(evaluate(0n), false, 'should skip the condition while throttled')
      assert.deepStrictEqual(drainGuardrailMetrics(), [], 'should not count skips caused by a condition error')

      now += CONDITION_ERROR_THROTTLE_NS
      assert.strictEqual(evaluate(BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n + 1n), true, 'should pause for the error')
      assert.strictEqual(
        sampler.takeConditionError('probe-1'),
        'Condition evaluation exceeded its time budget of 10ms (took 10.0ms)'
      )
      assert.strictEqual(evaluate(0n), false, 'should skip the condition while throttled')
      assert.deepStrictEqual(drainGuardrailMetrics(), [
        ['events.skipped', ['event_type:log', 'reason:evaluationTimeout'], 1],
      ])
    })

    it('should time the conditions of probes at the same location separately', function () {
      const sampledProbeIndexes = installSampler()
      const sampler = getSampler()
      const probes = [
        { id: 'probe-1', samplingIndex: 0, nsBetweenSampling: 0n, condition: 'slow()', budget },
        { id: 'probe-2', samplingIndex: 1, nsBetweenSampling: 0n, condition: 'slow()', budget },
      ]
      const breakpointCondition = compileBreakpointCondition(probes)

      // Each condition takes the whole budget, so the second one only stays within it if timed on its own
      // eslint-disable-next-line no-new-func
      assert.strictEqual(new Function('slow', `return ${breakpointCondition}`)(() => {
        now += BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n
        return true
      }), true)

      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 0)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START + 1), 1)
      assert.strictEqual(sampler.takeConditionError('probe-1'), undefined)
      assert.strictEqual(sampler.takeConditionError('probe-2'), undefined)
    })
  })

  describe('runtime sampler', function () {
    it('should install the runtime sampler when the buffer is present', function () {
      installSampler()

      assert.strictEqual(typeof getSampler().makeSampleDecision, 'function')
      assert.strictEqual(typeof getSampler().remove, 'function')
    })

    it('should reinstall the runtime sampler with the latest shared buffer', function () {
      const firstSampledProbeIndexes = installSampler()

      const secondSampledProbeIndexes = installSampler()

      assert.strictEqual(getSampler().makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), true)
      assert.strictEqual(Atomics.load(firstSampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 0)
      assert.strictEqual(Atomics.load(secondSampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
      assert.strictEqual(Atomics.load(secondSampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 7)
    })

    it('should sample a probe and write its index to the shared buffer', function () {
      const sampledProbeIndexes = installSampler()

      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 0)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 0)

      const sampled = getSampler().makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs)

      assert.strictEqual(sampled, true)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 7)
    })

    it('should skip repeated hits within the sampling interval', function () {
      const sampledProbeIndexes = installSampler()
      const sampler = getSampler()
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 0)

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), true)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)

      now += 199999n

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), false)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
      assert.deepStrictEqual(drainGuardrailMetrics(), [
        ['events.skipped', ['event_type:log', 'reason:rateLimitProbe'], 1],
      ])

      now += 1n

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), true)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), false)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)
      assert.deepStrictEqual(drainGuardrailMetrics(), [
        ['events.skipped', ['event_type:log', 'reason:rateLimitProbe'], 1],
      ])
    })

    it('should count snapshot-producing probes skipped by the per-probe rate limit as snapshots', function () {
      installSampler()
      const sampler = getSampler()

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, true, ...budgetArgs), true)
      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, true, ...budgetArgs), false)
      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, true, ...budgetArgs), false)

      assert.deepStrictEqual(drainGuardrailMetrics(), [
        ['events.skipped', ['event_type:snapshot', 'reason:rateLimitProbe'], 2],
      ])
    })

    it('should allow a removed probe to sample again immediately', function () {
      const sampledProbeIndexes = installSampler()
      const sampler = getSampler()
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 0)

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), true)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)

      sampler.remove('probe-1', 7)

      assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs), true)
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)
    })

    it('should apply the global snapshot sample rate only to snapshot-producing probes', function () {
      const sampledProbeIndexes = installSampler()
      const sampler = getSampler()
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 0)

      for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY; i++) {
        assert.strictEqual(sampler.makeSampleDecision(i, `snapshot-${i}`, 0n, true, ...budgetArgs), true)
      }

      assert.strictEqual(sampler.makeSampleDecision(99, 'snapshot-over-limit', 0n, true, ...budgetArgs), false)
      assert.strictEqual(sampler.makeSampleDecision(100, 'non-snapshot', 0n, false, ...budgetArgs), true)
      assert.strictEqual(
        Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX),
        MAX_SNAPSHOTS_PER_SECOND_GLOBALLY + 1
      )
      assert.deepStrictEqual(drainGuardrailMetrics(), [
        ['events.skipped', ['event_type:snapshot', 'reason:rateLimitGlobal'], 1],
      ])
    })

    it('should not advance the sampled probe count when global snapshot rate rejects a probe', function () {
      const sampledProbeIndexes = installSampler()
      const sampler = getSampler()

      for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY; i++) {
        assert.strictEqual(sampler.makeSampleDecision(i, `snapshot-${i}`, 0n, true, ...budgetArgs), true)
      }
      assert.strictEqual(
        Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX),
        MAX_SNAPSHOTS_PER_SECOND_GLOBALLY
      )

      assert.strictEqual(sampler.makeSampleDecision(99, 'snapshot-over-limit', 0n, true, ...budgetArgs), false)
      assert.strictEqual(
        Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX),
        MAX_SNAPSHOTS_PER_SECOND_GLOBALLY
      )
    })

    it('should reset the global snapshot sample rate after one second', function () {
      installSampler()
      const sampler = getSampler()

      for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY; i++) {
        assert.strictEqual(sampler.makeSampleDecision(i, `snapshot-${i}`, 0n, true, ...budgetArgs), true)
      }

      now += 1_000_000_001n
      assert.strictEqual(sampler.makeSampleDecision(99, 'snapshot-next-window', 0n, true, ...budgetArgs), true)
      assert.deepStrictEqual(drainGuardrailMetrics(), [])
    })

    describe('coordinated sampling', function () {
      const oneSecondNs = 1_000_000_000n

      it('should let the first snapshot-producing probe hit in a trace sample all probes in the trace', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()
        // Probe 2 just emitted, so it would be rate limited on its own
        assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
        })

        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 3)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START + 1), 1)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START + 2), 2)
        assert.deepStrictEqual(drainGuardrailMetrics(), [])
      })

      it('should drop the probes of the whole trace if the first probe hit in it is rate limited', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()
        assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), false)
          // Probe 2 has never emitted, so it would be sampled on its own
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), false)
        })

        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:rateLimitProbe'], 2],
        ])
      })

      it('should drop the probes of the whole trace if the global snapshot rate limit is reached', function () {
        installSampler()
        const sampler = getSampler()
        for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY; i++) {
          assert.strictEqual(sampler.makeSampleDecision(i, `snapshot-${i}`, 0n, true, ...budgetArgs), true)
        }

        const trace = createTrace()
        inTrace(trace, () => {
          assert.strictEqual(sampler.makeSampleDecision(100, 'probe-1', 0n, true, ...budgetArgs), false)
        })
        now += oneSecondNs + 1n
        inTrace(trace, () => {
          assert.strictEqual(sampler.makeSampleDecision(101, 'probe-2', 0n, true, ...budgetArgs), false)
        })

        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:rateLimitGlobal'], 1],
          ['events.skipped', ['event_type:snapshot', 'reason:rateLimitProbe'], 1],
        ])
      })

      it('should emit each probe at most once per sampled trace', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), false)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', 0n, true, ...budgetArgs), true)
          now += oneSecondNs * 60n
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', 0n, true, ...budgetArgs), false)
        })

        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:rateLimitProbe'], 2],
        ])
      })

      it('should let a modified probe emit again in a sampled trace', function () {
        installSampler()
        const sampler = getSampler()

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), true)
          // A modified probe is re-added with a new sampling index
          sampler.remove('probe-1', 1)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-1', 0n, true, ...budgetArgs), true)
        })
      })

      it('should make a separate sampling decision for each trace', function () {
        installSampler()
        const sampler = getSampler()
        const trace1 = createTrace()
        const trace2 = createTrace()

        inTrace(trace1, () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
        })
        inTrace(trace2, () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), false)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), false)
        })
        inTrace(trace1, () => {
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
        })
        now += oneSecondNs
        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
        })
      })

      it('should share the sampling decision between the spans of a trace', function () {
        installSampler()
        const sampler = getSampler()
        const trace = createTrace()

        inTrace(trace, () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), true)
        })
        // A different span of the same trace, e.g. a child span
        legacyStorage.run({ span: createSpan(trace) }, () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), false)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', 0n, true, ...budgetArgs), true)
        })
      })

      it('should count snapshots emitted in a sampled trace toward the global rate limit without being limited by it',
        function () {
          const sampledProbeIndexes = installSampler()
          const sampler = getSampler()
          for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY - 2; i++) {
            assert.strictEqual(sampler.makeSampleDecision(i, `snapshot-${i}`, 0n, true, ...budgetArgs), true)
          }

          inTrace(createTrace(), () => {
            assert.strictEqual(sampler.makeSampleDecision(100, 'probe-1', 0n, true, ...budgetArgs), true)
            assert.strictEqual(sampler.makeSampleDecision(101, 'probe-2', 0n, true, ...budgetArgs), true)
            // The global rate limit is reached, but the trace was sampled before it was
            assert.strictEqual(sampler.makeSampleDecision(102, 'probe-3', 0n, true, ...budgetArgs), true)
          })
          inTrace(createTrace(), () => {
            assert.strictEqual(sampler.makeSampleDecision(103, 'probe-4', 0n, true, ...budgetArgs), false)
          })
          assert.strictEqual(sampler.makeSampleDecision(104, 'probe-5', 0n, true, ...budgetArgs), false)

          assert.strictEqual(
            Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX),
            MAX_SNAPSHOTS_PER_SECOND_GLOBALLY + 1
          )
          assert.deepStrictEqual(drainGuardrailMetrics(), [
            ['events.skipped', ['event_type:snapshot', 'reason:rateLimitGlobal'], 2],
          ])

          // The snapshot over the limit is carried over, which leaves room for one snapshot less in the next window
          now += oneSecondNs + 1n
          for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY - 1; i++) {
            assert.strictEqual(sampler.makeSampleDecision(200 + i, `next-window-${i}`, 0n, true, ...budgetArgs), true)
          }
          assert.strictEqual(sampler.makeSampleDecision(299, 'next-window-over-limit', 0n, true, ...budgetArgs), false)
        }
      )

      it('should make up for snapshots over the global rate limit in as many windows as it takes', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()
        /** @param {number} count - The number of different probes to hit in a new sampled trace. */
        const emitInSampledTrace = (count) => {
          inTrace(createTrace(), () => {
            for (let i = 0; i < count; i++) {
              assert.strictEqual(sampler.makeSampleDecision(i, `probe-${i}`, 0n, true, ...budgetArgs), true)
            }
          })
          Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 0)
        }

        // A sampled trace emits three windows' worth of snapshots, so the next two windows have no room left
        emitInSampledTrace(3 * MAX_SNAPSHOTS_PER_SECOND_GLOBALLY)
        for (let window = 0; window < 2; window++) {
          now += oneSecondNs + 1n
          assert.strictEqual(sampler.makeSampleDecision(100, 'later-window', 0n, true, ...budgetArgs), false)
        }
        now += oneSecondNs + 1n
        assert.strictEqual(sampler.makeSampleDecision(100, 'later-window', 0n, true, ...budgetArgs), true)

        // Windows without any snapshots make up for the excess too
        emitInSampledTrace(3 * MAX_SNAPSHOTS_PER_SECOND_GLOBALLY - 1)
        now += 3n * oneSecondNs + 1n
        assert.strictEqual(sampler.makeSampleDecision(100, 'later-window', 0n, true, ...budgetArgs), true)

        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:rateLimitGlobal'], 2],
        ])
      })

      it('should keep the snapshots of sampled traces within the global rate limit on average', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()
        const entryProbeCount = MAX_SNAPSHOTS_PER_SECOND_GLOBALLY
        const laterProbeCount = 3
        const seconds = 20
        const start = now
        let snapshots = 0
        /** @type {Map<object, number>} */
        const snapshotsByTrace = new Map()

        /**
         * @param {{ started: object[] }} trace - The trace the probe is hit in.
         * @param {number} index - The probe sampling index.
         * @param {string} id - The probe id.
         */
        const hit = (trace, index, id) => {
          inTrace(trace, () => {
            if (!sampler.makeSampleDecision(index, id, oneSecondNs, true, ...budgetArgs)) return
            snapshots++
            snapshotsByTrace.set(trace, (snapshotsByTrace.get(trace) ?? 0) + 1)
          })
          // The worker takes the sampled probe indexes whenever the thread pauses
          Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 0)
        }

        // Every 100ms, a request reaches each entry probe, and 5ms later, each of those requests reaches the same
        // later probes. With all entry probes sampled each second, that's four times the global rate limit.
        while (now - start < BigInt(seconds) * oneSecondNs) {
          const traces = Array.from({ length: entryProbeCount }, () => createTrace())
          traces.forEach((trace, i) => hit(trace, i, `entry-probe-${i}`))
          now += 5_000_000n
          for (const trace of traces) {
            for (let j = 0; j < laterProbeCount; j++) hit(trace, 100 + j, `later-probe-${j}`)
          }
          now += 95_000_000n
        }

        const perSecond = snapshots / seconds
        assert.ok(
          perSecond > MAX_SNAPSHOTS_PER_SECOND_GLOBALLY * 0.9 && perSecond <= MAX_SNAPSHOTS_PER_SECOND_GLOBALLY * 1.1,
          `${perSecond} snapshots per second on average`
        )
        // Making up for the excess drops whole traces, so every sampled trace still emits all of its snapshots
        assert.deepStrictEqual(new Set(snapshotsByTrace.values()), new Set([1 + laterProbeCount]))
      })

      it('should rate limit each probe that samples a trace, but not a later probe shared by the sampled traces',
        function () {
          const sampledProbeIndexes = installSampler()
          const sampler = getSampler()
          const firstProbes = [{ index: 1, id: 'probe-a' }, { index: 3, id: 'probe-c' }, { index: 4, id: 'probe-d' }]
          const sharedProbe = { index: 2, id: 'probe-b' }
          const requestsPerSecond = 500
          const seconds = 3
          const start = now
          /** @type {Array<Record<string, number>>} */
          const snapshotsBySecond = Array.from({ length: seconds }, () => ({}))

          /**
           * @param {Record<string, number>} snapshots - The number of snapshots emitted so far by each probe.
           * @param {{ index: number, id: string }} probe - The probe that is hit.
           */
          const hit = (snapshots, { index, id }) => {
            if (sampler.makeSampleDecision(index, id, oneSecondNs, true, ...budgetArgs)) {
              snapshots[id] = (snapshots[id] ?? 0) + 1
            }
          }

          for (let i = 0; i < requestsPerSecond * seconds; i++) {
            const snapshots = snapshotsBySecond[Number((now - start) / oneSecondNs)]
            // A request reaches each of the first probes, then each of those requests reaches the shared probe
            const requests = firstProbes.map((probe) => ({ trace: createTrace(), probe }))
            for (const { trace, probe } of requests) inTrace(trace, () => hit(snapshots, probe))
            for (const { trace } of requests) inTrace(trace, () => hit(snapshots, sharedProbe))
            now += oneSecondNs / BigInt(requestsPerSecond)
          }

          assert.deepStrictEqual(
            snapshotsBySecond,
            Array.from({ length: seconds }, () => ({ 'probe-a': 1, 'probe-b': 3, 'probe-c': 1, 'probe-d': 1 }))
          )
          assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 6 * seconds)
          // Both probes of every request that a first probe dropped because of its rate limit are skipped
          const droppedRequests = (requestsPerSecond - 1) * seconds * firstProbes.length
          assert.deepStrictEqual(drainGuardrailMetrics(), [
            ['events.skipped', ['event_type:snapshot', 'reason:rateLimitProbe'], droppedRequests * 2],
          ])
        }
      )

      it('should count a snapshot emitted in a sampled trace toward the per-probe rate limit', function () {
        installSampler()
        const sampler = getSampler()

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
        })
        now += oneSecondNs - 1n
        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), false)
        })
        now += 1n
        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
        })
      })

      it('should sample probes that do not produce snapshots independently of the trace', function () {
        installSampler()
        const sampler = getSampler()
        assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), false)
          assert.strictEqual(sampler.makeSampleDecision(2, 'log-probe', 0n, false, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(2, 'log-probe', 0n, false, ...budgetArgs), true)
        })
        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(3, 'log-probe-2', 0n, false, ...budgetArgs), true)
          // The log probe didn't make a decision for the trace
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), false)
        })
      })

      it('should sample snapshot-producing probes independently without an active span', function () {
        installSampler()
        const sampler = getSampler()

        for (const store of [undefined, { noop: true }, { span: null }, { span: undefined }]) {
          legacyStorage.run(/** @type {Record<string, unknown>} */ (store), () => {
            now += oneSecondNs
            assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
            assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), false)
            assert.strictEqual(sampler.makeSampleDecision(2, `probe-2-${now}`, oneSecondNs, true, ...budgetArgs), true)
          })
        }
      })

      it('should sample snapshot-producing probes independently in a trace whose spans have all finished',
        function () {
          installSampler()
          const sampler = getSampler()
          const sampledTrace = createTrace()
          const droppedTrace = createTrace()
          assert.strictEqual(sampler.makeSampleDecision(3, 'probe-3', oneSecondNs, true, ...budgetArgs), true)

          inTrace(sampledTrace, () => {
            assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
          })
          inTrace(droppedTrace, () => {
            assert.strictEqual(sampler.makeSampleDecision(3, 'probe-3', oneSecondNs, true, ...budgetArgs), false)
          })

          // The span processor empties `started` when it flushes a trace whose spans have all finished
          sampledTrace.started = []
          droppedTrace.started = []
          now += oneSecondNs

          inTrace(sampledTrace, () => {
            assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)
          })
          inTrace(droppedTrace, () => {
            assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
          })
        }
      )

      it('should apply the trace decision to probes whose condition matched', function () {
        installSampler()
        const sampler = getSampler()

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.shouldEvaluateCondition(1, 'probe-1', true), true)
          assert.strictEqual(sampler.conditionEvaluated(1, 'probe-1', false, oneSecondNs, true, ...budgetArgs), false)
          assert.strictEqual(sampler.shouldEvaluateCondition(2, 'probe-2', true), true)
          assert.strictEqual(sampler.conditionEvaluated(2, 'probe-2', true, oneSecondNs, true, ...budgetArgs), true)
          assert.strictEqual(sampler.shouldEvaluateCondition(1, 'probe-1', true), true)
          assert.strictEqual(sampler.conditionEvaluated(1, 'probe-1', true, oneSecondNs, true, ...budgetArgs), true)
          assert.strictEqual(sampler.shouldEvaluateCondition(2, 'probe-2', true), true)
          assert.strictEqual(sampler.conditionEvaluated(2, 'probe-2', true, oneSecondNs, true, ...budgetArgs), false)
        })
      })

      it('should not let a condition error make the trace decision', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()
        assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.shouldEvaluateCondition(1, 'probe-1', true), true)
          assert.strictEqual(sampler.conditionError(1, 'probe-1', new Error('boom'), false, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), false)
        })

        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START + 1), 1 | CONDITION_ERROR_FLAG)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)
      })

      it('should leave the trace decision to the next probe if the shared buffer is full', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        inTrace(createTrace(), () => {
          Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, MAX_SAMPLED_PROBES_PER_PAUSE)
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), false)

          Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 0)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', oneSecondNs, true, ...budgetArgs), true)

          Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, MAX_SAMPLED_PROBES_PER_PAUSE)
          assert.strictEqual(sampler.makeSampleDecision(3, 'probe-3', oneSecondNs, true, ...budgetArgs), false)
          Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 0)
          assert.strictEqual(sampler.makeSampleDecision(3, 'probe-3', oneSecondNs, true, ...budgetArgs), true)
        })
        assert.deepStrictEqual(drainGuardrailMetrics(), [])
      })
    })

    describe('condition errors', function () {
      const budgetNs = BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n

      /**
       * Start evaluating a probe's condition the way a compiled breakpoint condition does, then let time pass until the
       * condition returns or throws.
       *
       * @param {RuntimeSampler} sampler - The installed runtime sampler.
       * @param {number} probeIndex - The probe sampling index.
       * @param {string} probeId - The probe id.
       * @param {bigint} [elapsedNs] - How long evaluating the condition takes.
       */
      function startCondition (sampler, probeIndex, probeId, elapsedNs = 0n) {
        assert.strictEqual(sampler.shouldEvaluateCondition(probeIndex, probeId), true)
        now += elapsedNs
      }

      it('should evaluate conditions of probes without a recorded error', function () {
        installSampler()

        assert.strictEqual(getSampler().shouldEvaluateCondition(7, 'probe-1'), true)
      })

      it('should request a pause flagged as a condition error', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        assert.strictEqual(sampler.conditionError(7, 'probe-1', new TypeError('boom'), false, ...budgetArgs), true)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 7 | CONDITION_ERROR_FLAG)
      })

      it('should hand over the recorded error once', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', new TypeError('boom'), false, ...budgetArgs)

        assert.strictEqual(sampler.takeConditionError('probe-1'), 'TypeError: boom')
        assert.strictEqual(sampler.takeConditionError('probe-1'), undefined)
        assert.strictEqual(sampler.takeConditionError('unknown-probe'), undefined)
      })

      it('should describe non-error values thrown by a condition', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'string')
        sampler.conditionError(7, 'string', 'a string', false, ...budgetArgs)
        assert.strictEqual(sampler.takeConditionError('string'), 'a string')

        startCondition(sampler, 7, 'object')
        sampler.conditionError(7, 'object', { not: 'an error' }, false, ...budgetArgs)
        assert.strictEqual(sampler.takeConditionError('object'), 'Unknown evaluation error')

        startCondition(sampler, 7, 'error-like')
        sampler.conditionError(7, 'error-like', { name: 'CustomError', message: 'boom' }, false, ...budgetArgs)
        assert.strictEqual(sampler.takeConditionError('error-like'), 'CustomError: boom')
      })

      it('should not invoke error accessors or proxy traps when describing a condition error', function () {
        installSampler()
        const sampler = getSampler()

        for (const property of ['name', 'message']) {
          const error = new Error('boom')
          Object.defineProperty(error, property, {
            get () { throw new Error(`${property} getter invoked`) },
          })

          startCondition(sampler, 7, `accessor-${property}`)
          assert.strictEqual(sampler.conditionError(7, `accessor-${property}`, error, false, ...budgetArgs), true)
          assert.strictEqual(sampler.takeConditionError(`accessor-${property}`), property === 'name' ? 'boom' : 'Error')
        }

        const proxy = new Proxy(new Error('boom'), {
          get () { throw new Error('get trap invoked') },
          getPrototypeOf () { throw new Error('getPrototypeOf trap invoked') },
        })
        startCondition(sampler, 7, 'proxy')
        assert.strictEqual(sampler.conditionError(7, 'proxy', proxy, false, ...budgetArgs), true)
        assert.strictEqual(sampler.takeConditionError('proxy'), 'Unknown evaluation error')
      })

      it('should preserve condition error descriptions at the message length limit', function () {
        installSampler()
        const sampler = getSampler()
        const error = 'x'.repeat(MAX_MESSAGE_LENGTH)

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', error, false, ...budgetArgs)

        assert.strictEqual(sampler.takeConditionError('probe-1'), error)
      })

      it('should truncate condition error descriptions over the message length limit', function () {
        installSampler()
        const sampler = getSampler()
        const error = 'x'.repeat(MAX_MESSAGE_LENGTH + 1)

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', error, false, ...budgetArgs)

        assert.strictEqual(sampler.takeConditionError('probe-1'), `${error.slice(0, MAX_MESSAGE_LENGTH)}…`)
      })

      it('should truncate formatted Error descriptions over the message length limit', function () {
        installSampler()
        const sampler = getSampler()
        const message = 'x'.repeat(MAX_MESSAGE_LENGTH)

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', new Error(message), false, ...budgetArgs)

        assert.strictEqual(
          sampler.takeConditionError('probe-1'),
          `${`Error: ${message}`.slice(0, MAX_MESSAGE_LENGTH)}…`
        )
      })

      it('should throttle condition evaluation for the throttle window after an error', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', new TypeError('boom'), false, ...budgetArgs)

        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), false)
        assert.strictEqual(sampler.shouldEvaluateCondition(8, 'probe-2'), true, 'should not affect other probes')
        now += CONDITION_ERROR_THROTTLE_NS - 1n
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), false)
        now += 1n
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), true)
      })

      it('should not apply the per-probe or global rate limits to condition errors', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        for (let i = 0; i < MAX_SNAPSHOTS_PER_SECOND_GLOBALLY; i++) {
          assert.strictEqual(sampler.makeSampleDecision(i, `snapshot-${i}`, 0n, true, ...budgetArgs), true)
        }
        assert.strictEqual(sampler.makeSampleDecision(99, 'probe-1', 1_000_000_000n, true, ...budgetArgs), false)

        startCondition(sampler, 99, 'probe-1')
        assert.strictEqual(sampler.conditionError(99, 'probe-1', new Error('boom'), false, ...budgetArgs), true)
        assert.strictEqual(
          Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX),
          MAX_SNAPSHOTS_PER_SECOND_GLOBALLY + 1
        )
      })

      it('should drop the condition error but retain the throttle when the shared buffer is full', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()
        Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, MAX_SAMPLED_PROBES_PER_PAUSE)

        startCondition(sampler, 7, 'probe-1')
        assert.strictEqual(sampler.conditionError(7, 'probe-1', new Error('boom'), false, ...budgetArgs), false)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_OVERFLOW_INDEX), 1)
        assert.strictEqual(sampler.takeConditionError('probe-1'), undefined)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), false)
        now += CONDITION_ERROR_THROTTLE_NS - 1n
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), false)
        now += 1n
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), true)
      })

      it('should sample a matching condition evaluated within the time budget', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1', budgetNs)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, ...budgetArgs), true)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 7)
        startCondition(sampler, 8, 'probe-2', budgetNs)
        assert.strictEqual(sampler.conditionEvaluated(8, 'probe-2', false, 0n, false, ...budgetArgs), false)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
        assert.deepStrictEqual(drainGuardrailMetrics(), [])
      })

      it('should apply the rate limits to matching conditions', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 200000n, false, ...budgetArgs), true)
        startCondition(sampler, 7, 'probe-1')
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 200000n, false, ...budgetArgs), false)
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:log', 'reason:rateLimitProbe'], 1],
        ])
      })

      it('should report a condition that exceeds the time budget as an error, even if it matched', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1', budgetNs + 500_000n)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, true, ...budgetArgs), true)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 7 | CONDITION_ERROR_FLAG)
        assert.strictEqual(
          sampler.takeConditionError('probe-1'),
          'Condition evaluation exceeded its time budget of 10ms (took 10.5ms)'
        )
      })

      it('should count hits skipped because of an exceeded time budget', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1', budgetNs + 1n)
        sampler.conditionEvaluated(7, 'probe-1', false, 0n, true, ...budgetArgs)
        assert.deepStrictEqual(drainGuardrailMetrics(), [], 'the error result itself is not a skip')

        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', true), false)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', true), false)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, true, ...budgetArgs), false)
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:evaluationTimeout'], 3],
        ])

        now += CONDITION_ERROR_THROTTLE_NS
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', true), true)
        assert.deepStrictEqual(drainGuardrailMetrics(), [])
      })

      it('should not count hits skipped because of a condition error', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', new Error('boom'), false, ...budgetArgs)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', true), false)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, true, ...budgetArgs), false)

        assert.deepStrictEqual(drainGuardrailMetrics(), [])
      })

      it('should report a condition that throws at exactly the time budget as a condition error', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1', budgetNs)
        assert.strictEqual(sampler.conditionError(7, 'probe-1', new TypeError('boom'), false, ...budgetArgs), true)
        assert.strictEqual(sampler.takeConditionError('probe-1'), 'TypeError: boom')
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', true), false)
        assert.deepStrictEqual(drainGuardrailMetrics(), [])
      })

      it('should report a condition that throws after exceeding the time budget as a timeout', function () {
        const sampledProbeIndexes = installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1', budgetNs + 1n)
        assert.strictEqual(sampler.conditionError(7, 'probe-1', new TypeError('boom'), false, ...budgetArgs), true)
        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_INDEXES_START), 7 | CONDITION_ERROR_FLAG)
        assert.strictEqual(
          sampler.takeConditionError('probe-1'),
          'Condition evaluation exceeded its time budget of 10ms (took 10.0ms)'
        )
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', true), false)
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:evaluationTimeout'], 1],
        ])
      })

      it('should throttle a probe whose evaluation timed out in the worker', function () {
        installSampler()
        const sampler = getSampler()

        sampler.evaluationTimedOut('probe-1')

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, ...budgetArgs), false)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), false)
        assert.strictEqual(sampler.takeConditionError('probe-1'), undefined, 'the worker already reported the error')
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:log', 'reason:evaluationTimeout'], 2],
        ])

        now += CONDITION_ERROR_THROTTLE_NS
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, ...budgetArgs), true)
      })

      it('should keep a condition error recorded by a hit that raced the worker throttling the probe', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', new TypeError('boom'), false, ...budgetArgs)
        startCondition(sampler, 8, 'probe-2', budgetNs + 1n)
        sampler.conditionError(8, 'probe-2', new TypeError('boom'), false, ...budgetArgs)
        sampler.evaluationTimedOut('probe-1')
        sampler.evaluationTimedOut('probe-2')

        assert.strictEqual(sampler.takeConditionError('probe-1'), 'TypeError: boom')
        assert.strictEqual(
          sampler.takeConditionError('probe-2'),
          'Condition evaluation exceeded its time budget of 10ms (took 10.0ms)'
        )
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), false)
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:log', 'reason:evaluationTimeout'], 1],
        ])
      })

      it('should forget the recorded error and throttle when a probe is removed', function () {
        installSampler()
        const sampler = getSampler()

        startCondition(sampler, 7, 'probe-1')
        sampler.conditionError(7, 'probe-1', new Error('boom'), false, ...budgetArgs)
        sampler.remove('probe-1', 7)

        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1'), true)
        assert.strictEqual(sampler.takeConditionError('probe-1'), undefined)
      })
    })

    describe('budget', function () {
      const oneSecondNs = 1_000_000_000n

      /** @type {Array<[number, boolean]>} */
      let budgetChanges

      /**
       * Install the runtime sampler, recording the budget changes it reports.
       */
      function installBudgetSampler () {
        budgetChanges = []
        return installSampler((probeIndex, exhausted) => budgetChanges.push([probeIndex, exhausted]))
      }

      it('should drop the hits of a probe once its total budget is spent and report it once', function () {
        const sampledProbeIndexes = installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, 0), true)
        assert.deepStrictEqual(budgetChanges, [])

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, 0), false)
        now += 7n * 24n * BigInt(HOUR_NS)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, 0), false)

        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 2)
        assert.deepStrictEqual(budgetChanges, [[7, true]])
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:log', 'reason:budgetExceeded'], 2],
        ])
      })

      it('should give capacity back as events leave the window and report when the probe emits again', function () {
        installBudgetSampler()
        const sampler = getSampler()
        const start = now

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, HOUR_NS), true)
        now += oneSecondNs
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, HOUR_NS), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, HOUR_NS), false)
        assert.deepStrictEqual(budgetChanges, [[7, true]])

        now = start + BigInt(HOUR_NS) - 1n
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, HOUR_NS), false)
        now = start + BigInt(HOUR_NS)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, HOUR_NS), true)
        assert.deepStrictEqual(budgetChanges, [[7, true], [7, false]])

        // The event emitted a second after the first one is still in the window
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 2, HOUR_NS), false)
        assert.deepStrictEqual(budgetChanges, [[7, true], [7, false], [7, true]])
      })

      it('should not use the budget for hits dropped by the per-probe rate limit', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', oneSecondNs, false, 2, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', oneSecondNs, false, 2, 0), false)
        now += oneSecondNs
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', oneSecondNs, false, 2, 0), true)
        now += oneSecondNs
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', oneSecondNs, false, 2, 0), false)

        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:log', 'reason:rateLimitProbe'], 1],
          ['events.skipped', ['event_type:log', 'reason:budgetExceeded'], 1],
        ])
      })

      it('should not use the budget for hits whose condition did not match', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', false, 0n, false, 1, 0), false)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, 1, 0), true)
        assert.deepStrictEqual(budgetChanges, [])
      })

      it('should skip the condition of a probe once a hit found its total budget spent', function () {
        installBudgetSampler()
        let evaluations = 0
        const breakpointCondition = compileBreakpointCondition([{
          id: 'probe-1',
          samplingIndex: 0,
          nsBetweenSampling: 0n,
          condition: 'check()',
          captureSnapshot: true,
          budget: { limit: 1, windowNs: 0 },
        }])
        // eslint-disable-next-line no-new-func
        const evaluate = new Function('check', `return ${breakpointCondition}`).bind(null, () => {
          evaluations++
          return true
        })

        assert.strictEqual(evaluate(), true)
        assert.strictEqual(evaluate(), false)
        assert.strictEqual(evaluations, 2)
        assert.strictEqual(evaluate(), false)
        assert.strictEqual(evaluate(), false)

        assert.strictEqual(evaluations, 2)
        assert.deepStrictEqual(budgetChanges, [[0, true]])
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:budgetExceeded'], 3],
        ])
      })

      it('should skip the condition of a probe once a hit found its rolling budget exhausted', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, 1, HOUR_NS), true)
        // Whether a budget is exhausted is only known once a hit tries to use it
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, 1, HOUR_NS), false)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), false)

        now += BigInt(HOUR_NS)
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, 1, HOUR_NS), true)
        assert.deepStrictEqual(budgetChanges, [[7, true], [7, false]])
      })

      it('should use the budget for condition errors', function () {
        const sampledProbeIndexes = installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.conditionError(7, 'probe-1', new Error('boom'), false, 1, 0), true)
        now += CONDITION_ERROR_THROTTLE_NS
        assert.strictEqual(sampler.conditionError(7, 'probe-1', new Error('boom'), false, 1, 0), false)

        assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX), 1)
        assert.strictEqual(sampler.takeConditionError('probe-1'), undefined, 'should drop the error over budget')
        assert.deepStrictEqual(budgetChanges, [[7, true]])
        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:log', 'reason:budgetExceeded'], 1],
        ])
      })

      it('should use the budget for conditions that exceed the evaluation time budget', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        now += BigInt(EVALUATION_TIMEOUT_MS) * 1_000_000n + 1n
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, 1, 0), true)
        assert.match(String(sampler.takeConditionError('probe-1')), /^Condition evaluation exceeded its time budget/)

        now += CONDITION_ERROR_THROTTLE_NS
        assert.strictEqual(sampler.shouldEvaluateCondition(7, 'probe-1', false), true)
        assert.strictEqual(sampler.conditionEvaluated(7, 'probe-1', true, 0n, false, 1, 0), false)
        assert.deepStrictEqual(budgetChanges, [[7, true]])
      })

      it('should count snapshot-producing probes dropped by the budget as snapshots', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, true, 1, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, true, 1, 0), false)

        assert.deepStrictEqual(drainGuardrailMetrics(), [
          ['events.skipped', ['event_type:snapshot', 'reason:budgetExceeded'], 1],
        ])
      })

      it('should keep the budget of each probe separate', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), false)
        assert.strictEqual(sampler.makeSampleDecision(8, 'probe-2', 0n, false, 1, 0), true)
        assert.deepStrictEqual(budgetChanges, [[7, true]])
      })

      it('should give a new version of a probe a new budget', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), false)

        // A modified probe is removed, then re-added with a new sampling index
        sampler.remove('probe-1', 7)
        assert.strictEqual(sampler.makeSampleDecision(8, 'probe-1', 0n, false, 1, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(8, 'probe-1', 0n, false, 1, 0), false)
        assert.deepStrictEqual(budgetChanges, [[7, true], [8, true]])
      })

      it('should forget the budget of a removed probe', function () {
        installBudgetSampler()
        const sampler = getSampler()

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), false)
        sampler.remove('probe-1', 7)

        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), true)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), false)
        assert.deepStrictEqual(budgetChanges, [[7, true], [7, true]])
      })

      it('should not use the budget for a hit that does not fit in the shared buffer', function () {
        const sampledProbeIndexes = installBudgetSampler()
        const sampler = getSampler()

        Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, MAX_SAMPLED_PROBES_PER_PAUSE)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), false)
        Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, 0)
        assert.strictEqual(sampler.makeSampleDecision(7, 'probe-1', 0n, false, 1, 0), true)
        assert.deepStrictEqual(budgetChanges, [])
      })

      it('should not let a probe whose budget is spent make the trace decision', function () {
        installBudgetSampler()
        const sampler = getSampler()
        assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, 1, 0), true)

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, 1, 0), false)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', oneSecondNs, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(3, 'probe-3', oneSecondNs, true, ...budgetArgs), true)
        })
      })

      it('should drop a probe whose budget is spent from a sampled trace', function () {
        installBudgetSampler()
        const sampler = getSampler()

        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', 0n, true, 1, HOUR_NS), true)
        })
        inTrace(createTrace(), () => {
          assert.strictEqual(sampler.makeSampleDecision(1, 'probe-1', 0n, true, ...budgetArgs), true)
          assert.strictEqual(sampler.makeSampleDecision(2, 'probe-2', 0n, true, 1, HOUR_NS), false)
        })
        assert.deepStrictEqual(budgetChanges, [[2, true]])
      })
    })

    it('should set overflow and skip probes when the shared buffer is full', function () {
      const sampledProbeIndexes = installSampler()
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_OVERFLOW_INDEX), 0)

      Atomics.store(sampledProbeIndexes, SAMPLED_PROBE_COUNT_INDEX, MAX_SAMPLED_PROBES_PER_PAUSE)

      assert.strictEqual(
        getSampler().makeSampleDecision(7, 'probe-1', 200000n, false, ...budgetArgs),
        false
      )
      assert.strictEqual(Atomics.load(sampledProbeIndexes, SAMPLED_PROBE_OVERFLOW_INDEX), 1)
      // The overflow guard is an internal limit without a canonical skip reason, so it's not reported as a skip
      assert.deepStrictEqual(drainGuardrailMetrics(), [])
    })
  })
})

/**
 * Install the runtime sampler for tests.
 *
 * @param {(probeIndex: number, exhausted: boolean) => void} [onBudgetChange] - Called when a budget changes.
 */
function installSampler (onBudgetChange = () => {}) {
  return new Int32Array(installProbeSampler(guardrailMetrics, samplerConfig, onBudgetChange))
}

/**
 * Create a stand-in for the trace object shared by the spans of a trace that still has unfinished spans.
 *
 * @returns {{ started: object[] }}
 */
function createTrace () {
  return { started: [{}] }
}

/**
 * Create a stand-in for a span of the given trace.
 *
 * @param {{ started: object[] }} trace - The trace the span belongs to.
 */
function createSpan (trace) {
  return { context: () => ({ _trace: trace }) }
}

/**
 * Run a function with a span of the given trace active, the way the tracer activates spans.
 *
 * @param {{ started: object[] }} trace - The trace of the active span.
 * @param {() => void} fn - The function to run.
 */
function inTrace (trace, fn) {
  legacyStorage.run({ span: createSpan(trace) }, fn)
}

/**
 * Drain the guardrail counters recorded by the runtime sampler.
 *
 * @returns {Array<[string, string[], number]>} The non-zero counters as `[metric, tags, count]` tuples.
 */
function drainGuardrailMetrics () {
  /** @type {Array<[string, string[], number]>} */
  const reported = []
  guardrailMetrics.drain((metric, tags, count) => reported.push([metric, tags, count]))
  return reported
}

/**
 * Get the Datadog global test object.
 */
function getDatadogGlobal () {
  return /** @type {Record<symbol, unknown>} */ (
    /** @type {Record<symbol, unknown>} */ (globalThis)[ddTraceSymbol]
  )
}

/**
 * Get the installed runtime sampler.
 */
function getSampler () {
  return /** @type {RuntimeSampler} */ (getDatadogGlobal()[samplerSymbol])
}
