'use strict'

const { Readable } = require('node:stream')
const { constants: { Z_BEST_SPEED }, gzipSync } = require('node:zlib')

const commonRequest = require('../../exporters/common/request')
const {
  RATE_LIMIT_MAX_WAIT_MS,
  getMaxAttempts,
  getRequestEndpointKey,
  getRetryDelay,
  isRetriableNetworkError,
} = require('../../exporters/common/retry')
const { FINAL_FLUSH_TIMEOUT_CODE } = require('../final-flush')
const { getRateLimitResetDelay } = require('../requests/rate-limit')
const { MAX_REQUEST_BUFFERED_BYTES } = require('./limits')

// Capture the real scheduler at module load time, before any test can install fake timers.
const realQueueMicrotask = queueMicrotask

const BACKPRESSURE_RETRY_MS = 50
const MIN_GZIP_BYTES = 1024
const REQUEST_BUFFER_FULL_CODE = 'ERR_DD_REQUEST_BUFFER_FULL'

let bufferedBytes = 0
/** @type {number | undefined} Queued bytes when the current synchronous run submitted its first payload. */
let runStartBufferedBytes
const resetRunStart = () => {
  runStartBufferedBytes = undefined
}
let backpressureTimer
let backpressureTimerDue
let ownedBackpressureWaiters = 0

/**
 * @typedef {object} BackpressureWaiter
 * @property {(attemptIndex: number) => void} attempt
 * @property {number} attemptIndex
 * @property {number} due
 * @property {boolean} keepProcessAlive
 */

/** @type {Set<BackpressureWaiter>} */
const backpressureWaiters = new Set()

/**
 * Attempts handed to one origin's socket pool in an HTTP agent, and the attempts waiting for one of its sockets.
 *
 * @typedef {object} SocketSlots
 * @property {number} active
 * @property {boolean} draining
 * @property {number} limit
 * @property {Set<() => void>} waiting
 */

/** @type {WeakMap<import('node:http').Agent, Map<string, SocketSlots>>} */
const agentSocketSlots = new WeakMap()

/**
 * Returns the socket accounting shared by every request to one origin through an agent with a bounded pool.
 * Node.js applies `maxSockets` to each origin separately.
 *
 * @param {import('../../exporters/common/retry').EndpointOptions & { agent?: import('node:http').Agent }} options
 * @returns {SocketSlots | undefined}
 */
function getSocketSlots (options) {
  const { agent } = options
  if (!Number.isFinite(agent?.maxSockets)) return

  let origin
  try {
    origin = getRequestEndpointKey(options)
  } catch {
    // The transport reports the invalid target.
    return
  }

  let origins = agentSocketSlots.get(agent)
  if (origins === undefined) {
    origins = new Map()
    agentSocketSlots.set(agent, origins)
  }
  let slots = origins.get(origin)
  if (slots === undefined) {
    slots = { active: 0, draining: false, limit: agent.maxSockets, waiting: new Set() }
    origins.set(origin, slots)
  }
  return slots
}

/**
 * Hands a finished attempt's socket to the oldest attempt waiting for one.
 *
 * @param {SocketSlots} slots
 */
function releaseSocketSlot (slots) {
  slots.active--
  // An attempt that fails synchronously releases its socket inside the loop below, which hands it on.
  if (slots.draining) return

  slots.draining = true
  try {
    // A woken request can settle or wait for exporter backpressure instead, leaving the socket to the next one.
    while (slots.active < slots.limit && slots.waiting.size > 0) {
      const [next] = slots.waiting
      slots.waiting.delete(next)
      next()
    }
  } finally {
    slots.draining = false
  }
}

/**
 * Keeps the shared polling timer alive only while an owned request is waiting.
 *
 */
function updateBackpressureTimerRef () {
  if (ownedBackpressureWaiters > 0) backpressureTimer.ref?.()
  else backpressureTimer.unref?.()
}

/**
 * Schedules the next shared backpressure poll.
 *
 * @param {number} due
 */
function setBackpressureTimer (due) {
  clearTimeout(backpressureTimer)
  backpressureTimerDue = due
  backpressureTimer = setTimeout(runBackpressureWaiters, Math.max(0, due - Date.now()))
  updateBackpressureTimerRef()
}

/**
 * Adds a request to the shared backpressure poll.
 *
 * @param {BackpressureWaiter} waiter
 * @param {number} delay
 * @param {number} attemptIndex
 */
function scheduleBackpressureRetry (waiter, delay, attemptIndex) {
  waiter.attemptIndex = attemptIndex
  waiter.due = Date.now() + delay

  backpressureWaiters.add(waiter)
  if (waiter.keepProcessAlive) ownedBackpressureWaiters++

  if (backpressureTimer === undefined || waiter.due < backpressureTimerDue) {
    setBackpressureTimer(waiter.due)
  } else {
    updateBackpressureTimerRef()
  }
}

/**
 * Removes a settled request from the shared backpressure poll.
 *
 * @param {BackpressureWaiter} waiter
 */
function removeBackpressureWaiter (waiter) {
  if (!backpressureWaiters.delete(waiter)) return
  if (waiter.keepProcessAlive) ownedBackpressureWaiters--

  if (backpressureWaiters.size === 0) {
    clearTimeout(backpressureTimer)
    backpressureTimer = undefined
    backpressureTimerDue = undefined
  } else {
    updateBackpressureTimerRef()
  }
}

/**
 * Retries every request whose shared backpressure delay has elapsed.
 *
 */
function runBackpressureWaiters () {
  const now = Date.now()
  const ready = []
  backpressureTimer = undefined
  backpressureTimerDue = undefined

  for (const waiter of backpressureWaiters) {
    if (waiter.due > now) continue
    backpressureWaiters.delete(waiter)
    if (waiter.keepProcessAlive) ownedBackpressureWaiters--
    ready.push(waiter)
  }

  let nextDue = Infinity
  for (const waiter of backpressureWaiters) {
    if (waiter.due < nextDue) nextDue = waiter.due
  }
  if (nextDue !== Infinity) setBackpressureTimer(nextDue)

  for (const waiter of ready) waiter.attempt(waiter.attemptIndex)
}

/**
 * @param {Buffer|string|Array<Buffer|string>|(() => Readable)} data
 */
function getPayloadSize (data) {
  // Factory-backed payloads are streamed by their custom transport and enforce their own concurrency limit.
  if (typeof data === 'function') return 0
  if (!Array.isArray(data)) return Buffer.byteLength(data)

  let size = 0
  for (const chunk of data) size += Buffer.byteLength(chunk)
  return size
}

/**
 * @returns {Error & { code: string }}
 */
function createQueueFullError () {
  const error = new Error('Test Optimization request queue reached its payload limit')
  error.code = 'ERR_DD_TEST_OPTIMIZATION_QUEUE_FULL'
  return error
}

/**
 * @returns {Error & { code: string }}
 */
function createBurstTooLargeError () {
  return Object.assign(
    new Error('Test Optimization payloads submitted together exceeded the request queue limit'),
    { code: 'ERR_DD_TEST_OPTIMIZATION_BURST_TOO_LARGE' }
  )
}

/**
 * @returns {Error & { code: string }}
 */
function createBackpressureTimeoutError () {
  const error = new Error('Test Optimization request remained blocked by exporter backpressure')
  error.code = 'ERR_DD_TEST_OPTIMIZATION_BACKPRESSURE_TIMEOUT'
  return error
}

/**
 * @returns {Error & { code: string }}
 */
function createRequestTimeoutError () {
  const error = new Error('Test Optimization transport attempt timed out')
  error.code = 'ERR_DD_TEST_OPTIMIZATION_REQUEST_TIMEOUT'
  return error
}

/**
 * @param {number} statusCode
 */
function isRetriableHttpStatusCode (statusCode) {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599)
}

/**
 * @param {AbortSignal} signal
 * @returns {Error}
 */
function getAbortError (signal) {
  return signal.reason || Object.assign(new Error('Request aborted'), { code: 'ABORT_ERR' })
}

/**
 * @returns {Error}
 */
function createStreamClosedError () {
  const error = new Error('Test Optimization request stream closed before completing')
  error.code = 'ERR_STREAM_PREMATURE_CLOSE'
  return error
}

/**
 * Buffers a stream once so a Test Optimization exporter request can safely retry it.
 *
 * @param {Readable} data
 * @param {AbortSignal} [signal]
 * @param {(error: Error|null, data?: Buffer, payloadSize?: number) => void} callback
 */
function bufferReadable (data, signal, callback) {
  const chunks = []
  let payloadSize = 0
  let settled = false

  const release = () => {
    bufferedBytes -= payloadSize
    payloadSize = 0
  }
  const cleanup = (keepErrorListener = false) => {
    data.removeListener('data', onData)
    data.removeListener('end', onEnd)
    data.removeListener('close', onClose)
    if (!keepErrorListener) data.removeListener('error', onError)
    signal?.removeEventListener('abort', onAbort)
  }
  const onData = chunk => {
    const chunkSize = Buffer.byteLength(chunk)
    if (chunkSize > MAX_REQUEST_BUFFERED_BYTES - bufferedBytes) {
      settled = true
      cleanup(true)
      release()
      data.once('close', () => data.removeListener('error', onError))
      data.destroy()
      callback(createQueueFullError())
      return
    }
    bufferedBytes += chunkSize
    payloadSize += chunkSize
    chunks.push(chunk)
  }
  const onEnd = () => {
    if (settled) return
    settled = true
    cleanup()
    callback(null, chunks, payloadSize)
  }
  const onError = error => {
    if (settled) return
    settled = true
    cleanup()
    release()
    callback(error)
  }
  const onClose = () => {
    if (settled) return
    settled = true
    cleanup()
    release()
    callback(data.errored || createStreamClosedError())
  }
  const onAbort = () => {
    if (settled) return
    settled = true
    cleanup(true)
    release()
    data.once('close', () => data.removeListener('error', onError))
    data.destroy()
    callback(getAbortError(signal))
  }

  data.on('data', onData)
  data.once('end', onEnd)
  data.once('error', onError)
  data.once('close', onClose)
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) {
    onAbort()
  } else if (data.destroyed) {
    settled = true
    cleanup(true)
    release()
    data.once('close', () => data.removeListener('error', onError))
    callback(data.errored || createStreamClosedError())
  }
}

/**
 * Sends Test Optimization exporter data through the common single-attempt transport while
 * keeping retry and finalization policy scoped to Test Optimization. Returns true when the body
 * was compressed.
 *
 * @param {Buffer|string|Readable|Array<Buffer|string>|(() => Readable)} data
 * @param {object} options
 * @param {(error: Error|null, result?: string|null, statusCode?: number,
 *   headers?: import('node:http').IncomingHttpHeaders) => void} callback
 */
function request (data, options, callback) {
  const { signal } = options
  if (signal?.aborted) {
    callback(getAbortError(signal))
    return false
  }

  if (data instanceof Readable) {
    bufferReadable(data, signal, (error, bufferedData, payloadSize) => {
      if (error) return callback(error)
      requestBuffered(bufferedData, options, callback, payloadSize)
    })
    return false
  }

  return requestBuffered(data, options, callback)
}

/**
 * Applies the Test Optimization retry policy to replayable request data. Returns true when the body
 * was compressed.
 *
 * @param {Buffer|string|Array<Buffer|string>|(() => Readable)} data
 * @param {object} options
 * @param {(error: Error|null, result?: string|null, statusCode?: number,
 *   headers?: import('node:http').IncomingHttpHeaders) => void} callback
 * @param {number} [reservedPayloadSize]
 */
function requestBuffered (data, options, callback, reservedPayloadSize) {
  const { signal } = options
  const transport = options.transport || commonRequest
  const timeout = options.timeout || 2000
  const availableBytes = MAX_REQUEST_BUFFERED_BYTES - bufferedBytes
  let payloadSize = reservedPayloadSize ?? getPayloadSize(data)
  let gzipped = false

  if (options.gzip && Buffer.isBuffer(data) && payloadSize >= MIN_GZIP_BYTES) {
    const maxOutputLength = Math.min(availableBytes, payloadSize - 1)
    if (maxOutputLength > 0) {
      try {
        const compressed = gzipSync(data, { level: Z_BEST_SPEED, maxOutputLength })
        const { buffer, byteOffset, length } = compressed
        // zlib can return a view over a larger allocation; charge the queue for the bytes the body retains.
        data = buffer.byteLength === length ? compressed : Buffer.from(buffer.slice(byteOffset, byteOffset + length))
        payloadSize = length
        gzipped = true
      } catch {
        // Gzip stops early if the output cannot save space or fit in the queue.
      }
    }
  }

  let retryTimer
  let attemptTimer
  let attemptTimerImmediate
  let attemptController
  let settled = false
  let lastError
  let waitingForBackpressure = false
  let socketWaiter
  const slots = getSocketSlots(options)

  const backpressureWaiter = {
    attempt,
    attemptIndex: 1,
    due: 0,
    keepProcessAlive: options.keepProcessAlive === true,
  }

  if (reservedPayloadSize === undefined) {
    if (runStartBufferedBytes === undefined) {
      runStartBufferedBytes = bufferedBytes
      realQueueMicrotask(resetRunStart)
    }
    if (payloadSize > availableBytes) {
      // It is a burst when this run, including the rejected payload, would hold more than earlier requests do.
      const runBytes = bufferedBytes - runStartBufferedBytes + payloadSize
      callback(runBytes > runStartBufferedBytes ? createBurstTooLargeError() : createQueueFullError())
      return gzipped
    }
    bufferedBytes += payloadSize
  }

  const complete = (error, result, statusCode, headers) => {
    if (settled) return
    settled = true
    clearTimeout(retryTimer)
    clearTimeout(attemptTimer)
    clearImmediate(attemptTimerImmediate)
    removeBackpressureWaiter(backpressureWaiter)
    if (socketWaiter) slots.waiting.delete(socketWaiter)
    signal?.removeEventListener('abort', onAbort)
    bufferedBytes -= payloadSize
    callback(error, result, statusCode, headers)
  }
  const onAbort = () => {
    const abortError = getAbortError(signal)
    const controller = attemptController
    let error = lastError || abortError

    if (abortError.code === FINAL_FLUSH_TIMEOUT_CODE) {
      if (waitingForBackpressure) error = createBackpressureTimeoutError()
      else if (controller) error = createRequestTimeoutError()
    }

    try {
      complete(error, null, error.status)
    } finally {
      controller?.abort(abortError)
    }
  }

  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) {
    onAbort()
    return gzipped
  }

  /**
   * @param {number} attemptIndex
   */
  function attempt (attemptIndex) {
    if (settled) return
    if (signal?.aborted) return onAbort()

    const deadline = options.deadline
    const remaining = deadline === undefined ? Infinity : deadline - Date.now()
    if (remaining <= 0) {
      if (waitingForBackpressure) {
        complete(createBackpressureTimeoutError())
      } else if (lastError) {
        complete(lastError, null, lastError.status)
      } else {
        const error = new Error('Test Optimization request reached its finalization deadline')
        error.code = FINAL_FLUSH_TIMEOUT_CODE
        complete(error)
      }
      return
    }

    if (!transport.writable) {
      waitingForBackpressure = true
      scheduleBackpressureRetry(
        backpressureWaiter,
        Math.min(BACKPRESSURE_RETRY_MS, remaining),
        attemptIndex
      )
      return
    }
    waitingForBackpressure = false

    // Hold the attempt until one of the agent's sockets is free. Otherwise its timeout also counts the wait behind
    // other requests, and an attempt that times out after sending its body is uploaded again by the retry.
    if (slots) {
      if (slots.active >= slots.limit) {
        waitingForBackpressure = true
        socketWaiter = () => {
          socketWaiter = undefined
          attempt(attemptIndex)
        }
        slots.waiting.add(socketWaiter)
        return
      }
      slots.active++
    }

    const headers = options.headers || gzipped ? { ...options.headers } : undefined
    if (gzipped) headers['Content-Encoding'] = 'gzip'
    const attemptOptions = {
      ...options,
      bypassInterceptors: true,
      deferTimeoutAbort: true,
      headers,
      retry: false,
    }
    delete attemptOptions.transport
    if (deadline !== undefined) attemptOptions.timeout = Math.max(1, Math.min(timeout, remaining))

    let attemptData
    try {
      attemptData = typeof data === 'function' ? data() : data
    } catch (error) {
      if (slots) releaseSocketSlot(slots)
      complete(error)
      return
    }

    const controller = new AbortController()
    const attemptTimeout = attemptOptions.timeout || timeout
    let attemptTimedOut = false

    attemptController = controller
    attemptOptions.signal = controller.signal
    if (options.timeoutFromCreation !== false) {
      attemptTimer = setTimeout(() => {
        // Let a response that became ready while the event loop was blocked win before aborting it.
        attemptTimerImmediate = setImmediate(() => {
          if (settled || attemptController !== controller) return
          attemptTimedOut = true
          controller.abort(createRequestTimeoutError())
        })
        if (!options.keepProcessAlive) attemptTimerImmediate.unref?.()
      }, attemptTimeout)
      if (!options.keepProcessAlive) attemptTimer.unref?.()
    }

    transport(attemptData, attemptOptions, (error, result, statusCode, headers) => {
      if (slots) releaseSocketSlot(slots)
      clearTimeout(attemptTimer)
      clearImmediate(attemptTimerImmediate)
      if (attemptController === controller) attemptController = undefined
      if (settled) return
      if (!error) {
        complete(null, result, statusCode, headers)
        return
      }

      if (error.code === REQUEST_BUFFER_FULL_CODE) {
        const retryRemaining = deadline === undefined ? Infinity : deadline - Date.now()
        if (retryRemaining <= 0) {
          complete(createBackpressureTimeoutError())
          return
        }
        waitingForBackpressure = true
        scheduleBackpressureRetry(
          backpressureWaiter,
          Math.min(BACKPRESSURE_RETRY_MS, retryRemaining),
          attemptIndex
        )
        return
      }

      const requestError = attemptTimedOut ? createRequestTimeoutError() : error
      lastError = requestError

      const responseStatus = statusCode ?? error.status
      const isUnknownNetworkError = responseStatus === undefined && error.code === undefined
      const isRetriableError = error.retryable !== false &&
        (attemptTimedOut || isRetriableNetworkError(error) || isUnknownNetworkError ||
          isRetriableHttpStatusCode(responseStatus))
      const retryUntilDeadline = options.deadline !== undefined && options.retryUntilDeadline !== false
      const reachedUnknownNetworkAttemptLimit = isUnknownNetworkError && attemptIndex >= 2
      if (
        options.retry === false ||
        !isRetriableError ||
        reachedUnknownNetworkAttemptLimit ||
        (!retryUntilDeadline && attemptIndex >= getMaxAttempts(attemptOptions))
      ) {
        complete(requestError, result, statusCode, headers)
        return
      }

      let retryDelay
      if (responseStatus === 429) {
        const resetDelay = getRateLimitResetDelay(headers)
        if (Number.isFinite(resetDelay)) {
          if (options.deadline !== undefined) {
            const retryRemaining = options.deadline - Date.now()
            if (resetDelay >= retryRemaining) {
              complete(requestError, result, statusCode, headers)
              return
            }
          } else if (resetDelay > RATE_LIMIT_MAX_WAIT_MS) {
            complete(requestError, result, statusCode, headers)
            return
          }
          retryDelay = resetDelay
        }
      }

      let delay = retryDelay ?? getRetryDelay(attemptOptions, attemptIndex)
      if (options.deadline !== undefined && retryDelay === undefined) {
        const retryRemaining = options.deadline - Date.now()
        if (retryRemaining <= 0) {
          complete(requestError, result, statusCode, headers)
          return
        }
        const retryAttemptTimeout = timeout < retryRemaining ? timeout : Math.ceil(retryRemaining / 2)
        delay = Math.min(delay, Math.max(0, retryRemaining - retryAttemptTimeout))
      }

      retryTimer = setTimeout(attempt, delay, attemptIndex + 1)
      if (!options.keepProcessAlive) retryTimer.unref?.()
    })
  }

  attempt(1)
  return gzipped
}

module.exports = request
