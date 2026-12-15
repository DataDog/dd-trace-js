'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
require('../setup/mocha')

const { createProbeBudget } = require('../../src/debugger/probe-budget')

const WINDOW_NS = 3_600_000_000_000
const START_NS = 1_000_000_000_000

/**
 * Admit an event if the budget allows it, the way the probe sampler does.
 *
 * @param {import('../../src/debugger/probe-budget').ProbeBudget} budget - The budget.
 * @param {number} nowNs - The current time.
 */
function tryAdmit (budget, nowNs) {
  if (!budget.hasCapacity(nowNs)) return false
  budget.consume(nowNs)
  return true
}

/**
 * Admit events for as long as the budget allows it.
 *
 * @param {import('../../src/debugger/probe-budget').ProbeBudget} budget - The budget.
 * @param {number} nowNs - The current time.
 */
function admitAll (budget, nowNs) {
  let admitted = 0
  while (tryAdmit(budget, nowNs)) admitted++
  return admitted
}

describe('probe budget', function () {
  describe('total', function () {
    it('should admit the limit and nothing more, however much time passes', function () {
      const budget = createProbeBudget(3, 0)

      assert.strictEqual(budget.isExhausted(START_NS), false)
      assert.strictEqual(admitAll(budget, START_NS), 3)
      assert.strictEqual(budget.isExhausted(START_NS), true)
      assert.strictEqual(tryAdmit(budget, START_NS + 365 * 24 * WINDOW_NS), false)
    })

    it('should report itself exhausted once the last event of the limit is admitted', function () {
      const budget = createProbeBudget(2, 0)

      assert.strictEqual(tryAdmit(budget, START_NS), true)
      assert.strictEqual(budget.isExhausted(START_NS), false)
      assert.strictEqual(tryAdmit(budget, START_NS), true)
      assert.strictEqual(budget.isExhausted(START_NS), true)
    })
  })

  describe('rolling window', function () {
    it('should admit the limit within the window', function () {
      const budget = createProbeBudget(5, WINDOW_NS)

      assert.strictEqual(admitAll(budget, START_NS), 5)
    })

    it('should give an event back once it is exactly the length of the window old', function () {
      const budget = createProbeBudget(2, WINDOW_NS)

      assert.strictEqual(tryAdmit(budget, START_NS), true)
      assert.strictEqual(tryAdmit(budget, START_NS + 1000), true)

      assert.strictEqual(tryAdmit(budget, START_NS + WINDOW_NS - 1), false)
      assert.strictEqual(tryAdmit(budget, START_NS + WINDOW_NS), true)
      assert.strictEqual(tryAdmit(budget, START_NS + WINDOW_NS), false, 'the second event is still in the window')
      assert.strictEqual(tryAdmit(budget, START_NS + WINDOW_NS + 1000), true)
    })

    it('should report itself exhausted until the oldest event leaves the window', function () {
      const budget = createProbeBudget(2, WINDOW_NS)

      assert.strictEqual(tryAdmit(budget, START_NS), true)
      assert.strictEqual(tryAdmit(budget, START_NS + 1000), true)
      assert.strictEqual(budget.isExhausted(START_NS + 1000), false, 'is only found exhausted by a denied event')

      assert.strictEqual(tryAdmit(budget, START_NS + 2000), false)
      assert.strictEqual(budget.isExhausted(START_NS + 2000), true)
      assert.strictEqual(budget.isExhausted(START_NS + WINDOW_NS - 1), true)
      assert.strictEqual(budget.isExhausted(START_NS + WINDOW_NS), false)
    })

    it('should count exactly for limits up to 1024', function () {
      const budget = createProbeBudget(1024, WINDOW_NS)
      const intervalNs = WINDOW_NS / 1024

      for (let i = 0; i < 1024; i++) {
        assert.strictEqual(tryAdmit(budget, START_NS + i * intervalNs), true)
      }
      assert.strictEqual(tryAdmit(budget, START_NS + 1023 * intervalNs), false)
      // Every event that leaves the window gives its capacity back
      for (let i = 0; i < 1024; i++) {
        assert.strictEqual(tryAdmit(budget, START_NS + WINDOW_NS + i * intervalNs), true)
        assert.strictEqual(tryAdmit(budget, START_NS + WINDOW_NS + i * intervalNs), false)
      }
    })

    for (const limit of [1025, 10_000, 100_000]) {
      it(`should never exceed a limit of ${limit} and withhold less than 0.1% of it`, function () {
        const budget = createProbeBudget(limit, WINDOW_NS)
        const step = Math.ceil(limit / 1024)
        const intervalNs = WINDOW_NS / limit / 2
        /** @type {number[]} */
        const admittedTimes = []
        let oldest = 0
        let withheld = 0

        for (let i = 0, nowNs = START_NS; i < limit * 6; i++, nowNs += intervalNs) {
          while (oldest < admittedTimes.length && nowNs - admittedTimes[oldest] >= WINDOW_NS) oldest++
          if (tryAdmit(budget, nowNs)) {
            admittedTimes.push(nowNs)
            assert.ok(admittedTimes.length - oldest <= limit, 'should not exceed the limit')
          } else {
            withheld = Math.max(withheld, limit - (admittedTimes.length - oldest))
          }
        }

        assert.ok(withheld <= step - 1, `withheld ${withheld} events, more than ${step - 1}`)
        assert.ok(withheld < limit / 1000)
      })
    }

    it('should forget the events it admitted once all of them have left the window', function () {
      const budget = createProbeBudget(2048, WINDOW_NS)

      for (let i = 0; i < 2047; i++) assert.strictEqual(tryAdmit(budget, START_NS), true)
      // Every second event is a checkpoint, so the last one isn't. It would keep counting until the next checkpoint
      // left the window, if the budget didn't forget all the events once the last one has left the window.
      assert.strictEqual(admitAll(budget, START_NS + WINDOW_NS), 2048)
    })
  })
})
