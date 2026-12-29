'use strict'

const HttpClientPlugin = require('../../datadog-plugin-http/src/client')
const { storage } = require('../../datadog-core')
const { dsmBase64Name, readDsmBase64 } = require('../../dd-trace/src/carrier')

const legacyStorage = storage('legacy')

/**
 * @typedef {object} FetchStore
 * @property {import('../../..').Span} span
 * @property {boolean} [skipUndici]
 *
 * @typedef {object} FetchContext
 * @property {FetchStore} currentStore
 * @property {unknown} [error]
 * @property {FetchCall} [nativeCall]
 * @property {unknown} [result]
 * @property {import('../../..').Span} span
 * @property {FetchCall} [waitingForCall]
 *
 * @typedef {object} FetchCall
 * @property {FetchContext} ctx
 * @property {boolean} done
 * @property {boolean} finished
 * @property {Error} [error]
 *
 * @typedef {object} FetchRequest
 * @property {string} [method]
 *
 * @typedef {object} FetchRequestEvent
 * @property {FetchRequest} [request]
 *
 * @typedef {object} FetchRequestErrorEvent
 * @property {FetchRequest} [request]
 * @property {Error} [error]
 */

class FetchPlugin extends HttpClientPlugin {
  static id = 'fetch'
  static prefix = 'tracing:apm:fetch:request'

  #callsByStore
  #callsByRequest

  constructor (...args) {
    super(...args)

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
    if (ctx.error.name === 'AbortError') return
    return super.error(ctx)
  }

  asyncEnd (ctx) {
    ctx.res = ctx.result
    // The request is already selected once fetch() settles, so late diagnostic events don't need this lookup.
    this.#callsByStore.delete(ctx.currentStore)

    // A rejected fetch ends here. A fulfilled one may still be receiving its response body.
    if (ctx.error) return this.finish(ctx)

    const call = ctx.nativeCall
    // Some fetch implementations and older runtimes do not emit undici diagnostics. Keep ending at the headers there.
    if (!call) return this.finish(ctx)

    if (call.done) return this.#finishNativeCall(call)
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
    const call = { ctx, done: false, error: undefined, finished: false }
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
   * @param {Error} [error]
   */
  #onNativeRequestFinished (request, error) {
    if (!request) return

    const call = this.#callsByRequest.get(request)
    if (!call) return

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
      if (error && error.name !== 'AbortError') {
        ctx.span.setTag('error', error)
      }

      this.finish(ctx)
    })
  }
}

module.exports = FetchPlugin
