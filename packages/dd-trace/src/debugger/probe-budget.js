'use strict'

// The most checkpoints a rolling budget keeps. Up to this limit, every admitted event is a checkpoint and the count is
// exact. Above it, the count can be up to `step - 1` events too high, which withholds less than 0.1% of the limit.
const MAX_CHECKPOINTS = 1024

/**
 * The event budget of a probe: the most events it may emit over a rolling window, or over the life of the probe.
 *
 * Callers check {@link ProbeBudget#hasCapacity} for an event that passed the condition and sampling, and call
 * {@link ProbeBudget#consume} once the event is handed over for sending, with no other call for the same budget in
 * between, so the limit is never exceeded.
 *
 * @typedef {RollingProbeBudget | TotalProbeBudget} ProbeBudget
 */

/**
 * Create the budget of a probe.
 *
 * @param {number} limit - The most events the probe may emit. A positive safe integer.
 * @param {number} windowNs - The rolling window in nanoseconds, or `0` to count events over the life of the probe.
 * @returns {ProbeBudget}
 */
function createProbeBudget (limit, windowNs) {
  return windowNs === 0 ? new TotalProbeBudget(limit) : new RollingProbeBudget(limit, windowNs)
}

/**
 * A budget over the life of the probe: a counter that is never reset.
 */
class TotalProbeBudget {
  #limit
  #admitted = 0

  /**
   * @param {number} limit - The most events the probe may emit.
   */
  constructor (limit) {
    this.#limit = limit
  }

  /**
   * Check, without consuming the budget, whether it is known to be exhausted, so a probe hit that can't be emitted
   * can skip its evaluation.
   */
  isExhausted () {
    return this.#admitted >= this.#limit
  }

  /**
   * Check whether an event can be admitted now.
   */
  hasCapacity () {
    return this.#admitted < this.#limit
  }

  /**
   * Count an admitted event against the budget.
   */
  consume () {
    this.#admitted++
  }
}

/**
 * A budget over a rolling window. Instead of the time of every admitted event, it keeps the time of every `step`-th
 * one, called a checkpoint, in a ring of at most {@link MAX_CHECKPOINTS} entries. Once a checkpoint has left the
 * window, so have all the events admitted before it. The events in the window are therefore counted as the admitted
 * events, minus `step` for each checkpoint that has left the window. That count is never too low, so the limit is
 * never exceeded, and it is at most `step - 1` too high.
 */
class RollingProbeBudget {
  #limit
  #windowNs
  /** The number of admitted events per checkpoint */
  #step
  /** The size of the ring: the most checkpoints that can be in the window at once */
  #size
  /**
   * The times of the checkpoints, by checkpoint number modulo the size of the ring. It grows as checkpoints are added,
   * so a probe that emits a few events only keeps a few entries.
   *
   * @type {number[]}
   */
  #checkpoints = []
  #admitted = 0
  #lastAdmittedNs = -Infinity
  /** The number of checkpoints known to have left the window */
  #expired = 0
  /** When the budget was last found exhausted, the earliest time it can admit an event again */
  #retryAtNs = -Infinity

  /**
   * @param {number} limit - The most events the probe may emit in the window.
   * @param {number} windowNs - The length of the window in nanoseconds.
   */
  constructor (limit, windowNs) {
    this.#limit = limit
    this.#windowNs = windowNs
    this.#step = Math.ceil(limit / MAX_CHECKPOINTS)
    this.#size = Math.floor(limit / this.#step)
  }

  /**
   * Check, without consuming the budget, whether it is known to be exhausted, so a probe hit that can't be emitted
   * can skip its evaluation.
   *
   * @param {number} nowNs - The current monotonic time in nanoseconds.
   */
  isExhausted (nowNs) {
    return nowNs < this.#retryAtNs
  }

  /**
   * Check whether an event can be admitted now.
   *
   * @param {number} nowNs - The current monotonic time in nanoseconds.
   */
  hasCapacity (nowNs) {
    if (nowNs - this.#lastAdmittedNs >= this.#windowNs) {
      // Every admitted event has left the window, including those admitted after the last checkpoint, which would
      // otherwise keep counting until the next checkpoint leaves the window
      this.#admitted = 0
      this.#expired = 0
      return true
    }
    const recorded = Math.floor(this.#admitted / this.#step)
    while (this.#expired < recorded && nowNs - this.#checkpoints[this.#expired % this.#size] >= this.#windowNs) {
      this.#expired++
    }
    if (this.#admitted - this.#step * this.#expired < this.#limit) {
      this.#retryAtNs = -Infinity
      return true
    }
    // An exhausted budget always has a checkpoint in the window, because fewer than `step` events, and so fewer than
    // `limit`, are admitted after the last one. Capacity comes back when the oldest of them leaves the window.
    this.#retryAtNs = this.#checkpoints[this.#expired % this.#size] + this.#windowNs
    return false
  }

  /**
   * Count an admitted event against the budget.
   *
   * @param {number} nowNs - The current monotonic time in nanoseconds.
   */
  consume (nowNs) {
    this.#admitted++
    this.#lastAdmittedNs = nowNs
    if (this.#admitted % this.#step === 0) {
      this.#checkpoints[(this.#admitted / this.#step - 1) % this.#size] = nowNs
    }
  }
}

module.exports = { createProbeBudget }
