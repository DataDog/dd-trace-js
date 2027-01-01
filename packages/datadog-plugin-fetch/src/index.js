'use strict'

/* eslint n/no-unsupported-features/node-builtins: ['error', { ignores: ['stream.isErrored', 'stream.isReadable'] }] */

const { isErrored, isReadable } = require('node:stream')

const HttpClientPlugin = require('../../datadog-plugin-http/src/client')
const { storage } = require('../../datadog-core')
const { dsmBase64Name, readDsmBase64 } = require('../../dd-trace/src/carrier')

const legacyStorage = storage('legacy')

/**
 * @typedef {object} FetchStore
 * @property {import('../../..').Span} span
 * @property {boolean} [skipUndici]
 *
 * @typedef {object} FetchResponseSnapshot
 * @property {number} status
 * @property {string} statusText
 * @property {boolean} ok
 * @property {string} url
 * @property {boolean} redirected
 * @property {string} type
 * @property {Headers} headers
 *
 * @typedef {object} FetchContext
 * @property {FetchStore} currentStore
 * @property {unknown} [error]
 * @property {FetchCall} [nativeCall]
 * @property {unknown} [res]
 * @property {WeakRef<Response>} [responseRef]
 * @property {WeakRef<import('node:stream').Readable>} [responseBodyRef]
 * @property {unknown} [result]
 * @property {AbortSignal | null} [signal]
 * @property {import('../../..').Span} span
 * @property {FetchCall} [waitingForCall]
 *
 * @typedef {object} FetchCall
 * @property {FetchContext} ctx
 * @property {boolean} done
 * @property {boolean} finished
 * @property {Error | string} [error]
 *
 * @typedef {object} FetchRequest
 * @property {string} [method]
 *
 * @typedef {object} FetchRequestEvent
 * @property {FetchRequest} [request]
 *
 * @typedef {object} FetchRequestErrorEvent
 * @property {FetchRequest} [request]
 * @property {Error | string} [error]
 */

const ABANDONED_RESPONSE_ERROR = 'Response object has been garbage collected'

class FetchPlugin extends HttpClientPlugin {
  static id = 'fetch'
  static prefix = 'tracing:apm:fetch:request'

  #callsByStore
  #callsByRequest

  /**
   * @param {object} tracer Tracer instance or wrapper containing it under `_tracer`.
   * @param {import('../../dd-trace/src/config/config-base')} tracerConfig Global tracer configuration object.
   */
  constructor (tracer, tracerConfig) {
    super(tracer, tracerConfig)

    // fetch() resolves when the response headers arrive, before the body has been read. Native undici
    // diagnostics report when the underlying request finishes, so the span can cover the response body.
    this.#callsByStore = new WeakMap()
    this.#callsByRequest = new WeakMap()

    this.addSub('undici:request:create', this.#onNativeRequestCreate.bind(this))
    // Terminal events are published from the socket's async context. A connection opened by an earlier fetch
    // under a noop store emits them in that store, so correlate these events by request instead of store.
    this.addSub('undici:request:trailers', this.#onNativeRequestTrailers.bind(this), { allowNoop: true })
    this.addSub('undici:request:error', this.#onNativeRequestError.bind(this), { allowNoop: true })
  }

  bindStart (ctx) {
    const req = ctx.req
    const options = new URL(req.url)
    options.headers = Object.fromEntries(req.headers.entries())

    options.method = req.method

    ctx.args = { options }
    ctx.signal = ctx.init?.signal ?? req.signal

    const store = super.bindStart(ctx)

    // Native undici diagnostics also fire for requests already traced by this wrapper.
    store.skipUndici = true
    this.#callsByStore.set(store, ctx)

    for (const name in options.headers) {
      if (!req.headers.has(name)) {
        req.headers.set(name, options.headers[name])
      }
    }

    // A pathway header the caller forwards describes an upstream hop, so this request's own one replaces it.
    const pathway = readDsmBase64(options.headers)
    if (pathway !== undefined) {
      req.headers.set(dsmBase64Name, pathway)
    }

    return store
  }

  error (ctx) {
    this.#callsByStore.delete(ctx.currentStore)
    if (isCancellation(ctx, ctx.error)) {
      // Drop the native call context so a late terminal diagnostic does not try to
      // finish an already-cancelled fetch (e.g. a queued fetch aborted with a falsy
      // reason whose terminal undici event is delayed behind another response).
      if (ctx.nativeCall) {
        this.#callsByRequest.delete(ctx.nativeCall.request)
        ctx.nativeCall.ctx = undefined
        ctx.nativeCall = undefined
      }
      return
    }
    return super.error(ctx)
  }

  asyncEnd (ctx) {
    const res = ctx.result
    // The request is already selected once fetch() settles, so late diagnostic events don't need this lookup.
    this.#callsByStore.delete(ctx.currentStore)

    // A rejected fetch ends here. A fulfilled one may still be receiving its response body.
    // Use !== undefined because ctx.error can be a falsy value (e.g. controller.abort(false)).
    if (ctx.error !== undefined) {
      ctx.res = res
      return this.finish(ctx)
    }

    const call = ctx.nativeCall
    // Some fetch implementations and older runtimes do not emit undici diagnostics. Keep ending at the headers there.
    if (!call) {
      ctx.res = res
      return this.finish(ctx)
    }

    if (call.done) {
      ctx.res = res
      return this.#finishNativeCall(call)
    }

    // The caller may drop an unread response while its body is still streaming. Keep only lightweight metadata and
    // a weak reference so the abandoned response can be collected and undici can cancel its request.
    ctx.res = snapshotResponse(res)
    ctx.responseRef = createResponseRef(res)
    // Keep a weak reference to the response body so cancellation can be detected
    // even after the public Response is released and its WeakRef clears. Using a
    // WeakRef (not a strong reference) avoids retaining the body beyond the fetch.
    ctx.responseBodyRef = res.body ? new WeakRef(res.body) : undefined
    ctx.result = undefined
    ctx.waitingForCall = call
  }

  /**
   * @param {FetchRequestEvent} event
   */
  #onNativeRequestCreate (event) {
    const { request } = event
    // Proxy tunnels emit an auxiliary CONNECT request under the same store. It is not the fetch request itself.
    if (!request || request.method?.toUpperCase() === 'CONNECT') return

    const store = legacyStorage.getStore()
    const ctx = store && this.#callsByStore.get(store)
    if (!ctx) return

    // Redirects create several requests for one fetch call. The last one starts before fetch() resolves.
    const call = { ctx, done: false, error: undefined, finished: false, request }
    this.#callsByRequest.set(request, call)
    ctx.nativeCall = call
  }

  /**
   * @param {FetchRequestEvent} event
   */
  #onNativeRequestTrailers (event) {
    this.#onNativeRequestFinished(event.request)
  }

  /**
   * @param {FetchRequestErrorEvent} event
   */
  #onNativeRequestError (event) {
    this.#onNativeRequestFinished(event.request, event.error)
  }

  /**
   * @param {FetchRequest} [request]
   * @param {Error | string} [error]
   */
  #onNativeRequestFinished (request, error) {
    if (!request) return

    const call = this.#callsByRequest.get(request)
    if (!call || !call.ctx) return

    this.#callsByRequest.delete(request)
    call.done = true
    call.error = error

    if (call.ctx.waitingForCall === call) {
      this.#finishNativeCall(call)
    }
  }

  /**
   * @param {FetchCall} call
   */
  #finishNativeCall (call) {
    if (call.finished) return
    call.finished = true

    const { ctx, error } = call
    // Native diagnostics may run under another request's store. Finish with the fetch span active for hooks and
    // processors.
    legacyStorage.run(ctx.currentStore, () => {
      // Cancelling a response body is user-initiated, like aborting fetch, so it is not recorded as an error.
      // Undici also takes this path when it cancels an abandoned response after garbage collection.
      if (error && !isCancellation(ctx, error)) {
        ctx.span.setTag('error', error)
      }

      const res = ctx.responseRef?.deref()
      if (res) ctx.res = res

      this.finish(ctx)
    })
  }
}

/**
 * @param {FetchContext} ctx
 * @param {unknown} error
 */
function isCancellation (ctx, error) {
  if (error === ABANDONED_RESPONSE_ERROR) return true
  if (error !== null && typeof error === 'object' && /** @type {{ name?: string }} */ (error).name === 'AbortError') {
    return true
  }

  const signal = ctx.signal
  if (signal?.aborted && signal.reason === error) {
    // A deadline timeout (AbortSignal.timeout) is a failed request, not a cancellation.
    const isDeadlineTimeout =
      error !== null && typeof error === 'object' && /** @type {{ name?: string }} */ (error).name === 'TimeoutError'
    if (!isDeadlineTimeout) {
      return true
    }
  }

  // A SocketError (server disconnect / network failure) is a failed request, not cancellation, even when one
  // exposed branch of a teed response body has been closed by the caller. Determine cancellation from the shared
  // request state rather than the state of one response branch.
  if (error !== null && typeof error === 'object' && /** @type {{ name?: string }} */ (error).name === 'SocketError') {
    return false
  }

  // Use the weak body reference first so cancellation can be detected after the public
  // Response is released and its WeakRef clears. Fall back to the response's WeakRef for
  // responses that are still reachable.
  const body = ctx.responseBodyRef?.deref() ?? ctx.responseRef?.deref()?.body
  if (!body) return false

  // A caller-cancelled response stream is already closed when undici aborts its request. A network failure leaves the
  // stream readable until undici forwards the error to it, so this distinguishes explicit cancellation from failure.
  const stream = /** @type {import('node:stream').Readable} */ (/** @type {unknown} */ (body))
  return !isReadable(stream) && !isErrored(stream)
}

/**
 * @param {unknown} res
 * @returns {unknown}
 */
function snapshotResponse (res) {
  if (!res || typeof res !== 'object') return res

  const response = /** @type {Response} */ (res)
  return {
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
    url: response.url,
    redirected: response.redirected,
    type: response.type,
    headers: response.headers,
  }
}

/**
 * @param {unknown} res
 */
function createResponseRef (res) {
  if (!res || (typeof res !== 'object' && typeof res !== 'function')) return

  return new WeakRef(/** @type {Response} */ (res))
}

module.exports = FetchPlugin
