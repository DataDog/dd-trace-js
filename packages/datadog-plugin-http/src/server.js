'use strict'

const ServerPlugin = require('../../dd-trace/src/plugins/server')
const { storage } = require('../../datadog-core')
const { IS_CLOUDFLARE_WORKERS } = require('../../datadog-core/src/cloudflare-workers')
const { withRequest } = require('../../dd-trace/src/appsec/store')
const { setHttpServerCheckpoint } = require('../../dd-trace/src/datastreams')
const web = require('../../dd-trace/src/plugins/util/web')
const { incomingHttpRequestStart, incomingHttpRequestEnd } = require('../../dd-trace/src/appsec/channels')
const { COMPONENT, SVC_SRC_KEY } = require('../../dd-trace/src/constants')

const legacyStorage = storage('legacy')

class HttpServerPlugin extends ServerPlugin {
  static id = 'http'

  static prefix = 'apm:http:server:request'

  /** @type {string | undefined} */
  #operationName

  /** @type {object | undefined} */
  #startConfig

  /** @type {string | undefined} */
  #serviceSource

  constructor (...args) {
    super(...args)
    this.addTraceSub('exit', message => this.exit(message))
    if (process.versions.bun || IS_CLOUDFLARE_WORKERS) {
      this.addSub('apm:fetch-server:request:cancel', ({ req }) => this.#cancel(req))
      this.addSub('apm:fetch-server:request:error', ({ req, error }) => web.addError(req, error))
      this.addSub('apm:fetch-server:request:route', ({ req, route }) => web.setRoute(req, route))
    }
  }

  start (ctx) {
    const { req, res } = ctx
    let store = legacyStorage.getStore()
    if (this.#startConfig === undefined) {
      this.#refreshStartCache()
    }
    // A fresh request has no span yet; web.startSpan creates and enters one.
    // A reused context (HTTP/2 stream, serverless re-entry, `node:http` server
    // in a Cloudflare Worker) returns the existing span without entering, so the
    // explicit enter below is the only one in that case.
    const spanCreated = !web.patch(req).span
    const span = web.startSpan(
      this.tracer,
      this.#startConfig,
      req,
      res,
      this.#operationName
    )
    if (this.#serviceSource !== undefined) {
      span.setTag(SVC_SRC_KEY, this.#serviceSource)
    }
    span.setTag(COMPONENT, this.constructor.id)
    span._integrationName = this.constructor.id

    const context = web.getContext(req)
    context.parentStore = store
    if (IS_CLOUDFLARE_WORKERS && req.cloudflare?.ctx) web.linkContext(req.cloudflare.ctx, context)

    const appsecActive = incomingHttpRequestStart.hasSubscribers
    if (appsecActive) {
      // AppSec, IAST, and AI Guard need req on the store so downstream
      // subscribers can access them from the async context.
      store = withRequest(store, req)
    }

    // A reused context (HTTP/2 stream, serverless re-entry) is not a new inbound hop.
    const dsmCheckpoint = spanCreated && this.config.dsmEnabled && this.config.DD_DATA_STREAMS_HTTP_ENABLED
    if (dsmCheckpoint) {
      const dataStreamsContext = setHttpServerCheckpoint(this.tracer, span, req.headers)
      store = { ...store, dataStreamsContext }
    }

    // Skip the re-enter when web.startSpan already entered { ...store, span }
    // and neither AppSec nor DSM rebuilt the store: the bind would be
    // identical to the one startSpan just made.
    if (!spanCreated || appsecActive || dsmCheckpoint) {
      this.enter(span, store)
    }

    if (!context.instrumented) {
      context.res.writeHead = web.wrapWriteHead(context)
      context.instrumented = true
    }

    if (appsecActive) {
      // Reuse the ctx allocated by the HTTP server instrumentation rather
      // than a fresh `{ req, res, abortController }` per request; the AppSec
      // subscriber only reads from the message.
      incomingHttpRequestStart.publish(ctx)
    }
  }

  error (error) {
    web.addError(error)
  }

  finish ({ req, res }) {
    const context = web.getContext(req)

    if (!context || !context.res) return // Not created by a http.Server instance.
    // The `node:http` server that handled the request in the fetch handler of a Cloudflare Worker finishes the span.
    if (IS_CLOUDFLARE_WORKERS && res && context.res !== res) return

    if (incomingHttpRequestEnd.hasSubscribers) {
      incomingHttpRequestEnd.publish({ req, res: context.res })
    }

    web.finishAll(context)
  }

  /**
   * Finishes all spans of a request whose code won't continue. A trace is only sent once it has no open spans.
   *
   * @param {object} req
   */
  #cancel (req) {
    const context = web.getContext(req)
    if (!context) return

    for (const span of context.span.context()._trace.started) {
      if (span !== context.span) span.finish()
    }
    web.finishAll(context)
  }

  exit ({ req }) {
    const context = web.getContext(req)
    const parentStore = context?.parentStore

    if (parentStore) {
      this.enter(parentStore.span, parentStore)
    } else {
      // Without AsyncContextFrame this store stays on the connection's async resource, where the request's body
      // callbacks and the next request of a keep-alive connection run. They keep the request's other fields, such as
      // AppSec's request, but must not inherit its data streams context.
      legacyStorage.enterWith({ ...legacyStorage.getStore(), span: undefined, dataStreamsContext: undefined })
    }

    if (context) {
      context.parentStore = undefined
    }
  }

  configure (config) {
    const result = super.configure(web.normalizeConfig(config))
    // Invalidate the start-cache; the next `start` refills it. Resolving
    // service / operation eagerly here would pin nomenclature lookups to
    // the order plugins and tracer initialise.
    this.#startConfig = undefined
    return result
  }

  #refreshStartCache () {
    const { name: schemaServiceName, source: schemaServiceSource } = this.serviceName()
    const tracerService = this.tracer._service
    const configService = this.config.service
    const service = configService || schemaServiceName
    this.#serviceSource = (configService && service !== tracerService)
      ? 'opt.plugin'
      : (service === tracerService ? undefined : schemaServiceSource)
    this.#operationName = this.operationName()
    this.#startConfig = { ...this.config, service }
  }
}

module.exports = HttpServerPlugin
