'use strict'

const { workerData: { budgetPort } } = require('node:worker_threads')

const log = require('./log')
const { samplingIndexToProbe } = require('./state')
const { ackBudgetEmitting, ackBudgetExceeded } = require('./status')

// A probe hit more often than its budget allows has its budget exhausted again soon after the window gives some of it
// back. Reporting each of these changes would flood the diagnostics, so a probe reports at most one per interval. A
// change that happens sooner is reported at the end of the interval, unless the budget changed back in the meantime.
const MIN_REPORT_INTERVAL_MS = 60_000

/**
 * @typedef {object} BudgetStatus
 * @property {boolean} exhausted - Whether the budget is exhausted, according to the last change received.
 * @property {boolean} reportedExhausted - Whether the budget was last reported as exhausted.
 * @property {number} reportedAt - The monotonic time in milliseconds when a change was last reported, or failed to be.
 * @property {ReturnType<typeof setTimeout> | undefined} timer - Reports the last change at the end of the interval.
 */

/** @type {WeakMap<object, BudgetStatus>} */
const budgetStatusByProbe = new WeakMap()

// The probe sampler on the instrumented thread reports when the budget of a probe becomes exhausted, and when the probe
// emits again afterwards.
budgetPort.on('message', ({ probeIndex, exhausted }) => {
  const probe = samplingIndexToProbe.get(probeIndex)
  // The probe may have been removed since its budget changed
  if (probe === undefined) return

  let status = budgetStatusByProbe.get(probe)
  if (status === undefined) {
    status = { exhausted: false, reportedExhausted: false, reportedAt: -Infinity, timer: undefined }
    budgetStatusByProbe.set(probe, status)
  }
  status.exhausted = exhausted
  if (status.timer === undefined) report(probe, status)
})
budgetPort.on(
  'messageerror',
  (err) => log.error('[debugger:devtools_client] received "messageerror" on budget port', err)
)

/**
 * Report the budget of a probe if it changed since it was last reported, or at the end of the interval if that is too
 * soon. A report that can't be queued because the diagnostics queue is full is tried again at the end of the interval.
 *
 * @param {{ id: string, version: number, samplingIndex: number, budget: { limit: number, unit: string } }} probe - The
 *   probe.
 * @param {BudgetStatus} status - The budget status of the probe.
 */
function report (probe, status) {
  if (status.exhausted === status.reportedExhausted) return

  const delay = status.reportedAt + MIN_REPORT_INTERVAL_MS - performance.now()
  if (delay > 0) {
    status.timer = setTimeout(() => {
      status.timer = undefined
      if (samplingIndexToProbe.get(probe.samplingIndex) === probe) report(probe, status)
    }, delay)
    status.timer.unref?.()
    return
  }

  status.reportedAt = performance.now()
  if (status.exhausted ? ackBudgetExceeded(probe) : ackBudgetEmitting(probe)) {
    status.reportedExhausted = status.exhausted
  } else {
    report(probe, status)
  }
}
