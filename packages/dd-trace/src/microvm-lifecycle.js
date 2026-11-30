'use strict'

const { channel } = require('dc-polyfill')

const { IS_AWS_LAMBDA_MICROVM } = require('./serverless')

// Loaded on first use. The log module pulls in the async storage, and this module is required by
// span_context.js, so a top-level require would load that storage on import even when tracing is
// disabled.
/** @type {typeof import('./log') | undefined} */
let log
function getLog () {
  log ??= require('./log')
  return log
}

// The /ready hook freezes every transport before the AWS Lambda MicroVM image snapshot, so the
// snapshot holds no send in flight and every restored clone starts frozen. The /run hook drops the
// data buffered before the snapshot under the refreshed identity, then thaws. Outside a MicroVM the
// state never leaves RUNNING.

const freezeChannel = channel('datadog:microvm:freeze')
const thawChannel = channel('datadog:microvm:thaw')

const RUNNING = 'running'
const PAUSED = 'paused'
// After /run. A later freeze is ignored, because no /run would follow it.
const RESTORED = 'restored'

const FROZEN_ERROR_CODE = 'ERR_DD_MICROVM_FROZEN'

let state = RUNNING
let generation = 0

/** @type {Set<() => void> | undefined} */
const cancels = IS_AWS_LAMBDA_MICROVM ? new Set() : undefined

/**
 * Whether transports must refuse to send.
 */
function isFrozen () {
  return state === PAUSED
}

/**
 * Stops every send until `thaw()`. Subscribers abort in-flight requests and pending retries and
 * stop the timers that must be re-armed. Repeated calls are no-ops.
 */
function freeze () {
  if (state !== RUNNING) return
  state = PAUSED
  if (cancels) {
    const pending = [...cancels]
    cancels.clear()
    // A throwing transport callback must not skip the other cancels or escape into the app's
    // /ready or /run request handling.
    for (const cancel of pending) {
      try {
        cancel()
      } catch (error) {
        getLog().error('Error cancelling a send at the MicroVM freeze', error)
      }
    }
  }
  freezeChannel.publish()
}

/**
 * Registers a send in flight or waiting to retry, cancelled by the next `freeze()` so no clone
 * resumes it with data from before the snapshot. A no-op outside a MicroVM.
 * @param {() => void} cancel
 */
function registerCancel (cancel) {
  cancels?.add(cancel)
}

/**
 * Removes a cancel registered with `registerCancel()` once its send settles.
 * @param {(() => void) | undefined} cancel
 */
function unregisterCancel (cancel) {
  cancels?.delete(cancel)
}

/**
 * Lets transports send again and re-arms the timers stopped by `freeze()`. A no-op unless frozen.
 */
function thaw () {
  if (state !== PAUSED) return
  state = RESTORED
  generation++
  thawChannel.publish()
}

/**
 * Counts the identity refreshes. A trace stamped with an older generation started before the
 * MicroVM snapshot and must not be exported. Always 0 outside a MicroVM.
 */
function identityGeneration () {
  return generation
}

/**
 * @returns {Error} The silent error a transport reports for a send it refused or cancelled because
 *   of the freeze. Callers drop the payload: no retry, fallback, error log, or failure metric.
 */
function createFrozenError () {
  const error = new (getLog().NoTransmitError)('Send cancelled while the MicroVM is frozen for a snapshot.')
  error.code = FROZEN_ERROR_CODE
  return error
}

/**
 * Whether `err` is the error from `createFrozenError()`.
 * @param {unknown} err
 */
function isFrozenError (err) {
  return /** @type {{ code?: unknown } | null | undefined} */ (err)?.code === FROZEN_ERROR_CODE
}

module.exports = {
  createFrozenError,
  freeze,
  identityGeneration,
  isFrozen,
  isFrozenError,
  registerCancel,
  thaw,
  unregisterCancel,
}
