'use strict'

// Only loaded on Cloudflare Workers.

const dc = require('dc-polyfill')

const { storage } = require('../../datadog-core')
const { runInOwnContext } = require('../../datadog-core/src/cloudflare-workers/storage')
const shimmer = require('../../datadog-shimmer')
const { warn } = require('../../dd-trace/src/log/writer')
const { DIAGNOSTICS_CHANNEL_PATTERN } = require('./helpers/bundler-cloudflare-workers')
const requests = require('./helpers/fetch-requests')
const ResponseAdapter = require('./helpers/fetch-response-adapter')
const { channel } = require('./helpers/instrument')

const start = channel('apm:http:server:request:start')
const exit = channel('apm:http:server:request:exit')
const finish = channel('apm:http:server:request:finish')
const errorChannel = channel('apm:fetch-server:request:error')
const cancelChannel = channel('apm:fetch-server:request:cancel')
const load = channel('dd-trace:instrumentation:load')

const legacyStorage = storage('legacy')

/**
 * Gives libraries the diagnostics channels of the tracer when they get theirs at runtime, as those that don't only run
 * on Node.js do. Bundler plugins can only replace the ones that are imported.
 */
function wrapGetBuiltinModule () {
  shimmer.wrap(process, 'getBuiltinModule', getBuiltinModule => function (name) {
    return DIAGNOSTICS_CHANNEL_PATTERN.test(name) ? dc : getBuiltinModule.apply(this, arguments)
  })
}

/**
 * Finishes a request when its client disconnects, as Node.js servers do. The runtime then cancels all code that still
 * runs for it or, if the application called `waitUntil()`, does so once that work is done. Calls to the function of the
 * same name in `cloudflare:workers` go unnoticed.
 *
 * @param {Request} request
 * @param {{ waitUntil?: (promise: Promise<unknown>) => void } | undefined} executionContext
 * @param {{ req: object, res: ResponseAdapter }} ctx
 */
function trackCancellation (request, executionContext, ctx) {
  if (!request.signal || !executionContext?.waitUntil) return

  let disconnected = false
  let pending = 0
  const onSettled = () => {
    pending--
    if (disconnected && pending === 0) cancelChannel.publish(ctx)
  }

  shimmer.wrap(executionContext, 'waitUntil', waitUntil => function (work) {
    // Query builders start their query whenever `then()` is called, so the runtime must not call it again.
    const promise = Promise.resolve(work)
    pending++
    promise.then(onSettled, onSettled)
    return waitUntil.call(this, promise)
  })
  request.signal.addEventListener('abort', () => {
    disconnected = true
    finish.publish(ctx)
    // Libraries that got the signal from the application finish their own spans first, with an error.
    executionContext.waitUntil(new Promise(resolve => setTimeout(resolve)))
  })
}

/**
 * Instruments the `fetch` handler of a Worker as an HTTP server. The handler of `httpServerHandler()`, which runs a
 * `node:http` server, is one too.
 *
 * @template {{ fetch?: Function }} T
 * @param {T} handler
 * @param {() => void} onRequest Runs before each request is handled.
 * @returns {T}
 */
function wrapWorker (handler, onRequest) {
  if (typeof handler?.fetch !== 'function') {
    // Written like the startup logs, as nothing else tells why there are no traces.
    warn('DATADOG TRACER DIAGNOSTIC - withDatadog() only traces objects with a fetch() handler.')
    return handler
  }

  load.publish({ name: 'http' })
  return shimmer.wrap(handler, 'fetch', fetch => function (request, env, executionContext) {
    onRequest()

    // The runtime calls the handler outside of any context, while applications may call it to reuse their own routes.
    if (!start.hasSubscribers || legacyStorage.getStore()) return fetch.apply(this, arguments)

    return runInOwnContext(() => {
      const url = new URL(request.url)
      const headers = Object.fromEntries(request.headers)
      // Requests from other Workers can lack it.
      headers.host ??= url.host
      const req = {
        method: request.method,
        url: url.pathname + url.search,
        headers,
        socket: { encrypted: url.protocol === 'https:' },
        // As in requests of `node:http` servers, which belong to the same execution context.
        cloudflare: { ctx: executionContext },
      }
      const res = new ResponseAdapter()
      const ctx = { req, res }
      requests.set(request, req)

      const complete = response => {
        if (response instanceof Response) {
          res.headers = response.headers
          res.writeHead(response.status)
        } else {
          res.statusCode = 500
        }
        finish.publish(ctx)
        if (!res.headersChanged) return response
        // Responses can be immutable, and applications may reuse them.
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: res.headers,
        })
      }
      const fail = error => {
        res.statusCode = 500
        errorChannel.publish({ req, error })
        finish.publish(ctx)
        throw error
      }

      start.publish(ctx)
      trackCancellation(request, executionContext, ctx)
      try {
        // The span stays active for the handler and what it awaits, but not for the caller.
        const result = runInOwnContext(() => fetch.apply(this, arguments))
        return typeof result?.then === 'function' ? result.then(complete, fail) : complete(result)
      } catch (error) {
        return fail(error)
      } finally {
        exit.publish(ctx)
      }
    })
  })
}

module.exports = { wrapGetBuiltinModule, wrapWorker }
