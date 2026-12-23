'use strict'

const HttpClientPlugin = require('../../datadog-plugin-http/src/client')
const { storage } = require('../../datadog-core')
const { dsmBase64Name, readDsmBase64 } = require('../../dd-trace/src/carrier')
const tags = require('../../../ext/tags')
const formats = require('../../../ext/formats')
const HTTP_HEADERS = formats.HTTP_HEADERS
const { getClientStatusValidator } = require('../../dd-trace/src/plugins/util/status-validator')
const { buildClientHttpUrl } = require('../../dd-trace/src/plugins/util/url')
const { clientResourceName } = require('../../dd-trace/src/plugins/util/path-quantization')
const { stripQueryAndFragment } = require('../../dd-trace/src/util')
const { isAwsSdkRequest, setHttpClientCheckpoint } = require('../../dd-trace/src/datastreams')
const { CLIENT_PORT_KEY } = require('../../dd-trace/src/constants')
const {
  HTTP_STATUS_ERROR,
  INSTRUMENTATION_HTTP_RESOURCE,
  otelHttpResourceName,
} = require('../../dd-trace/src/plugins/util/http-otel-semantics')

const {
  HTTP_STATUS_CODE,
  HTTP_REQUEST_HEADERS,
  HTTP_RESPONSE_HEADERS,
} = tags

const UPGRADE_CHANNEL = 'apm:undici:request:upgrade'

// WeakMap to store span context for native undici request objects
const requestContexts = new WeakMap()

class UndiciPlugin extends HttpClientPlugin {
  static id = 'undici'
  static prefix = 'tracing:apm:undici:fetch'

  constructor (...args) {
    super(...args)

    // Subscribe to native undici diagnostic channels for undici >= 4.7.0
    // These channels fire for ALL undici requests (fetch, request, stream, etc.)
    this.addSub('undici:request:create', this.#onNativeRequestCreate.bind(this))
    this.addSub('undici:request:bodySent', this.#onNativeRequestBodySent.bind(this))
    this.addSub('undici:request:headers', this.#onNativeRequestHeaders.bind(this))
    this.addSub('undici:request:trailers', this.#onNativeRequestTrailers.bind(this))
    this.addSub('undici:request:error', this.#onNativeRequestError.bind(this))
    this.addSub(UPGRADE_CHANNEL, this.#onNativeRequestUpgrade.bind(this))
  }

  // ===========================================
  // Native undici diagnostic channel handlers
  // These fire for undici >= 4.7.0 for ALL request types (fetch, request, stream, etc.)
  // ===========================================

  #onNativeRequestCreate ({ request }) {
    if (!request) return

    const store = storage('legacy').getStore()
    if (store?.skipUndici) return

    const { origin = '', path = '/' } = request
    const method = request.method?.toUpperCase() ?? 'GET'

    // Parse origin to extract protocol, hostname, port
    let protocol = 'http:'
    let hostname = 'localhost'
    let port = ''

    try {
      const url = new URL(origin)
      protocol = url.protocol
      hostname = url.hostname
      port = url.port
    } catch {
      // If origin is not a valid URL, use defaults
    }

    const host = port ? `${hostname}:${port}` : hostname
    const base = `${protocol}//${host}`
    const pathname = stripQueryAndFragment(path)
    const uri = `${base}${pathname}`

    const allowed = this.config.filter(uri)
    const otelSemantics = this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED
    let resource = method
    if (otelSemantics) {
      resource = otelHttpResourceName(method)
    } else if (this.config.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE &&
      (method !== 'CONNECT' || request.method !== 'CONNECT' || request.upgrade === 'websocket')) {
      // Undici matches CONNECT case-sensitively. In HTTP/2, only the 'websocket' upgrade uses extended CONNECT.
      resource = clientResourceName(method, pathname, true)
    }
    const childOf = store && allowed ? store.span : null

    const meta = {
      'span.kind': 'client',
      'http.method': method,
      'http.url': otelSemantics ? buildClientHttpUrl(this.config, base, path, uri) : uri,
      'out.host': hostname,
    }
    if (otelSemantics) {
      meta[INSTRUMENTATION_HTTP_RESOURCE] = resource
    }

    const span = this.startSpan(this.operationName(), {
      childOf,
      meta,
      metrics: {
        [CLIENT_PORT_KEY]: port ? Number.parseInt(port, 10) : undefined,
      },
      service: this.serviceName({ pluginConfig: this.config, sessionDetails: { host: hostname, port } }),
      resource,
      type: 'http',
    }, false)

    // Disable recording if not allowed
    if (!allowed) {
      span._spanContext._trace.record = false
    }

    // Capture request headers if configured
    if (request.headers && this.config.headers) {
      addConfiguredHeaders(span, request.headers, this.config.headers, HTTP_REQUEST_HEADERS)
    }

    // Inject trace headers if propagation is allowed
    if (this.config.propagationFilter(uri)) {
      const headers = {}
      this.tracer.inject(span, HTTP_HEADERS, headers)

      // Native requests have no store of their own, so the context only travels in the header.
      if (
        this.config.dsmEnabled &&
        this.config.DD_DATA_STREAMS_HTTP_ENABLED &&
        allowed &&
        !isAwsSdkRequest(store?.span, normalizeHeaders(request.headers))
      ) {
        removeHeader(request, dsmBase64Name)
        setHttpClientCheckpoint(this.tracer, span, store?.dataStreamsContext, headers)
      }

      // Use addHeader if available (undici provides this on the request object)
      if (typeof request.addHeader === 'function') {
        for (const [name, value] of Object.entries(headers)) {
          request.addHeader(name, value)
        }
      }
    }

    // Store span context for request for later retrieval
    requestContexts.set(request, {
      span,
      method,
    })
  }

  #onNativeRequestBodySent ({ request }) {
    const ctx = requestContexts.get(request)
    if (!ctx || ctx.method !== 'CONNECT') return

    this.#finishNativeRequest(request)
  }

  #onNativeRequestHeaders ({ request, response }) {
    const ctx = requestContexts.get(request)
    if (!ctx) return

    const { span } = ctx
    const statusCode = response?.statusCode

    if (statusCode) {
      span.setTag(HTTP_STATUS_CODE, statusCode)

      if (!this.config.validateStatus(statusCode)) {
        span.setTag('error', 1)
        if (this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
          span.setTag(HTTP_STATUS_ERROR, String(statusCode))
        }
      }
    }

    // Add response headers if configured
    if (response?.headers && this.config.headers) {
      addConfiguredHeaders(span, response.headers, this.config.headers, HTTP_RESPONSE_HEADERS)
    }
  }

  #onNativeRequestTrailers ({ request }) {
    this.#finishNativeRequest(request)
  }

  #onNativeRequestError ({ request, error }) {
    this.#finishNativeRequest(request, error)
  }

  /**
   * @param {{ error?: Error, headers: unknown, request: object, statusCode: number }} context
   */
  #onNativeRequestUpgrade ({ error, headers, request, statusCode }) {
    this.#onNativeRequestHeaders({ request, response: { headers, statusCode } })
    this.#finishNativeRequest(request, error)
  }

  /**
   * @param {object} request
   * @param {Error} [error]
   */
  #finishNativeRequest (request, error) {
    const ctx = requestContexts.get(request)
    if (!ctx) return

    const { span } = ctx

    // Don't record AbortError as an error - it's user-initiated cancellation
    if (error && error.name !== 'AbortError') {
      span.setTag('error', error)
    }

    const requestHook = this.config.hooks.request
    if (requestHook !== noop) {
      this.tracer.scope().activate(span, () => {
        requestHook(span, null, null)
      })
    }

    // Finish the span
    span.finish()

    // Clean up
    requestContexts.delete(request)
  }

  // ===========================================
  // Fetch-based tracing channel handlers
  // These handle fetch() for undici < 4.7.0 (before native DC was added)
  // ===========================================

  bindStart (ctx) {
    const req = ctx.req
    const options = new URL(req.url)
    options.headers = Object.fromEntries(req.headers.entries())
    options.method = req.method

    ctx.args = { options }

    const store = super.bindStart(ctx)

    // Undici 5.0 emits native diagnostics even though its fetch needs the legacy wrapper.
    store.skipUndici = true

    // Inject trace headers back into the request
    for (const name of Object.keys(options.headers)) {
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
    // Don't record AbortError as an error - it's user-initiated cancellation
    if (!ctx.error || ctx.error.name !== 'AbortError') {
      return super.error(ctx)
    }
  }

  asyncEnd (ctx) {
    ctx.res = ctx.result
    return this.finish(ctx)
  }

  configure (config) {
    return super.configure(normalizeConfig(config))
  }
}

/**
 * undici's addHeader appends, so a header the caller already set would reach the server twice.
 *
 * @param {{ headers?: string | unknown[] }} request
 * @param {string} name Lowercase header name.
 */
function removeHeader (request, name) {
  const { headers } = request
  if (typeof headers === 'string') {
    request.headers = headers.split('\r\n')
      .filter(line => !line.toLowerCase().startsWith(`${name}:`))
      .join('\r\n')
  } else if (Array.isArray(headers)) {
    for (let i = headers.length - 2; i >= 0; i -= 2) {
      const key = headers[i]
      if (typeof key === 'string' && key.toLowerCase() === name) {
        headers.splice(i, 2)
      }
    }
  }
}

// Add configured headers to span with appropriate tags
function addConfiguredHeaders (span, rawHeaders, configuredHeaders, headerType) {
  const headers = normalizeHeaders(rawHeaders)

  for (const [key, tag] of configuredHeaders) {
    const value = headers[key]
    if (value) {
      span.setTag(tag || `${headerType}.${key}`, value)
    }
  }
}

// Normalize headers to an object, handling different undici formats:
// - Array format: alternating key-value pairs (undici >= 6.0.0)
// - String format: HTTP header lines like "key: value\r\n" (undici 5.x)
// - Object format: already a headers object
function normalizeHeaders (headers) {
  if (!headers) return {}

  // String format (undici 5.x): "key: value\r\nkey2: value2\r\n"
  if (typeof headers === 'string') {
    const result = {}
    const lines = headers.split('\r\n')
    for (const line of lines) {
      if (!line) continue
      const colonIndex = line.indexOf(':')
      if (colonIndex > 0) {
        const key = line.slice(0, colonIndex).toLowerCase().trim()
        addHeader(result, key, line.slice(colonIndex + 1).trim())
      }
    }
    return result
  }

  // Array format (undici >= 6.0.0): alternating key-value pairs
  if (Array.isArray(headers)) {
    const result = {}
    for (let i = 0; i < headers.length; i += 2) {
      const key = headers[i]
      if (typeof key === 'string') {
        addHeader(result, key.toLowerCase(), headers[i + 1])
      } else if (Buffer.isBuffer(key)) {
        addHeader(result, key.toString().toLowerCase(), headers[i + 1]?.toString?.() || headers[i + 1])
      }
    }
    return result
  }

  // Object format: use as-is
  return headers
}

// Repeated headers such as `set-cookie` arrive as separate entries; keep every value.
function addHeader (result, key, value) {
  result[key] = Object.hasOwn(result, key) ? `${result[key]},${value}` : value
}

function normalizeConfig (config) {
  const validateStatus = getClientStatusValidator(config)
  const hooks = getHooks(config)

  return {
    ...config,
    validateStatus,
    hooks,
  }
}

function getHooks (config) {
  const request = config.hooks?.request ?? noop

  return { request }
}

function noop () {}

module.exports = UndiciPlugin
