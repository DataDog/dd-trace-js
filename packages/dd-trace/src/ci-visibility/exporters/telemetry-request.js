'use strict'

const log = require('../../log')
const exporterRequest = require('./request')

/**
 * @typedef {{ pending: number, waiters: Set<() => void> }} ActiveTelemetryRequest
 */

/** @type {Set<ActiveTelemetryRequest>} */
const activeRequests = new Set()

/** @type {ActiveTelemetryRequest | undefined} */
let currentParentRequest

/**
 * Marks one tracked telemetry attempt complete and notifies waiters once the request
 * and any synchronous fallback requests it spawned have all settled.
 *
 * @param {ActiveTelemetryRequest} entry
 */
function completeEntry (entry) {
  if (--entry.pending > 0) return

  activeRequests.delete(entry)
  const waiters = [...entry.waiters]
  entry.waiters.clear()
  for (const notify of waiters) {
    try {
      notify()
    } catch (error) {
      log.error('Error completing Test Optimization telemetry flush waiter', error)
    }
  }
}

/**
 * Sends a Test Optimization telemetry request through the Test Optimization exporter transport
 * and tracks it (including synchronous fallback requests started inside its callback) so final
 * exporter flush can await completion.
 *
 * @param {string} data
 * @param {object} options
 * @param {(error: Error | null, result?: string | null, statusCode?: number,
 *   headers?: import('node:http').IncomingHttpHeaders) => void} callback
 */
function sendRequest (data, options, callback) {
  const entry = currentParentRequest ?? { pending: 0, waiters: new Set() }
  entry.pending += 1
  if (entry !== currentParentRequest) {
    activeRequests.add(entry)
  }

  let settled = false
  const onComplete = (error, result, statusCode, headers) => {
    if (settled) return
    settled = true

    const previousParent = currentParentRequest
    currentParentRequest = entry
    try {
      callback(error, result, statusCode, headers)
    } finally {
      currentParentRequest = previousParent
      completeEntry(entry)
    }
  }

  try {
    // Disable exporterRequest retries by default so an Agent telemetry failure (including 5xx)
    // triggers agentless fallback immediately instead of sleeping past TELEMETRY_FLUSH_TIMEOUT.
    exporterRequest(data, { retry: false, ...options }, onComplete)
  } catch (error) {
    if (!settled) {
      settled = true
      completeEntry(entry)
    }
    throw error
  }
}

/**
 * Invokes `onDone` once every Test Optimization telemetry request currently in flight
 * (including any synchronous fallback requests they trigger) has settled.
 *
 * @param {() => void} onDone
 */
function waitForPendingRequests (onDone) {
  if (typeof onDone !== 'function') return
  if (activeRequests.size === 0) {
    onDone()
    return
  }

  let remaining = activeRequests.size
  const completeOne = () => {
    if (--remaining === 0) {
      onDone()
    }
  }

  for (const entry of activeRequests) {
    entry.waiters.add(completeOne)
  }
}

module.exports = {
  sendRequest,
  waitForPendingRequests,
}
