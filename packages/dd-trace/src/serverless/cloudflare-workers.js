'use strict'

const log = require('../log')

/** @type {((promise: Promise<unknown>) => void) | undefined} */
let waitUntil

/**
 * Keeps each request alive until the telemetry it sent has been delivered: Cloudflare Workers cancel whatever a
 * request still has pending once its response is out, unless `waitUntil()` was told about it.
 *
 * Deliveries are never joined. A request can only wait for its own I/O; waiting for that of another one fails.
 */
class WorkersDeliveryTracker {
  /**
   * @param {(done: () => void) => void} deliver
   * @param {() => void} [done]
   */
  track (deliver, done) {
    /** @type {Promise<void>} */
    const delivery = new Promise(resolve => {
      deliver(() => {
        done?.()
        resolve()
      })
    })

    try {
      waitUntil?.(delivery)
    } catch (error) {
      log.warn('Unable to keep the request alive for its telemetry:', error)
    }
  }

  /**
   * There is nothing to wait for: `track()` already retains every delivery.
   *
   * @param {() => void} [done]
   */
  waitForIdle (done) {
    done?.()
  }
}

/**
 * @param {(promise: Promise<unknown>) => void} fn The `waitUntil()` of the `cloudflare:workers` module, which applies
 *   to the current request.
 */
function setWaitUntil (fn) {
  waitUntil = fn
}

module.exports = { WorkersDeliveryTracker, setWaitUntil }
