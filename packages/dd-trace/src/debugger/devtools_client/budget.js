'use strict'

const { WORKER_ERROR_REASON } = require('../constants')
const WorkerError = require('./worker-error')

const DEFAULT_LIMIT = 10_000
const DEFAULT_UNIT = 'HOUR'
const HOUR_NS = 60 * 60 * 1e9

/** The rolling window of each budget unit in nanoseconds. `TOTAL` has no window. */
const WINDOW_NS_BY_UNIT = new Map([
  ['HOUR', HOUR_NS],
  ['DAY', 24 * HOUR_NS],
  ['TOTAL', 0],
])

module.exports = { parseBudget }

/**
 * Validate the budget of a log probe and resolve its defaults. A probe without a budget gets the default budget.
 *
 * @param {{ id: string, version: number, budget?: unknown }} probe - The probe as received.
 * @returns {{ limit: number, unit: string, windowNs: number }} The budget to enforce.
 */
function parseBudget ({ id, version, budget }) {
  if (budget === undefined || budget === null) {
    return { limit: DEFAULT_LIMIT, unit: DEFAULT_UNIT, windowNs: HOUR_NS }
  }
  if (typeof budget !== 'object' || Array.isArray(budget)) {
    throw invalidBudget(`Invalid budget ${JSON.stringify(budget)}: it must be an object`, id, version)
  }

  const attributes = /** @type {{ limit?: unknown, unit?: unknown }} */ (budget)
  // Like the budget itself, an attribute that is null falls back to its default
  const limit = attributes.limit ?? DEFAULT_LIMIT
  const unit = attributes.unit ?? DEFAULT_UNIT
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    throw invalidBudget(`Invalid budget limit ${JSON.stringify(limit)}: it must be an integer above 0`, id, version)
  }
  const windowNs = typeof unit === 'string' ? WINDOW_NS_BY_UNIT.get(unit) : undefined
  if (windowNs === undefined) {
    throw invalidBudget(`Invalid budget unit ${JSON.stringify(unit)}: it must be HOUR, DAY or TOTAL`, id, version)
  }

  return { limit, unit: /** @type {string} */ (unit), windowNs }
}

/**
 * @param {string} message - What is wrong with the budget.
 * @param {string} id - The probe id.
 * @param {number} version - The probe version.
 */
function invalidBudget (message, id, version) {
  return new WorkerError(`${message} (probe: ${id}, version: ${version})`, WORKER_ERROR_REASON.INVALID_BUDGET)
}
