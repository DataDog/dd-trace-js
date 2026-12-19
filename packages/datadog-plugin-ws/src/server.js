'use strict'

const TracingPlugin = require('../../dd-trace/src/plugins/tracing.js')
const tags = require('../../../ext/tags.js')
const { HTTP_HEADERS } = require('../../../ext/formats')
const { getSegment } = require('../../dd-trace/src/util')
const { getQsObfuscator, obfuscateQs } = require('../../dd-trace/src/plugins/util/url')
const {
  INSTRUMENTATION_HTTP_RESOURCE,
  HTTP_RESPONSE_STATUS_CODE,
  NETWORK_PEER_ADDRESS,
  USER_AGENT_ORIGINAL,
  otelHttpResourceName,
  setOtelRequestMethod,
  setOtelServerUrlTags,
} = require('../../dd-trace/src/plugins/util/http-otel-semantics')
const {
  createWebSocketSpanContext,
  hasTraceHeaders,
  initWebSocketMessageCounters,
} = require('./util')

const HTTP_STATUS_CODE = tags.HTTP_STATUS_CODE

class WSServerPlugin extends TracingPlugin {
  static get id () { return 'ws' }
  static get prefix () { return 'tracing:ws:server:connect' }
  static get type () { return 'websocket' }
  static get kind () { return 'request' }

  constructor (...args) {
    super(...args)

    // Bind the setSocket channel so internal ws event handlers (data, close)
    // don't capture their async context.
    this.addBind('tracing:ws:server:connect:setSocket', () => {})
  }

  /**
   * @param {object} config
   */
  configure (config) {
    return super.configure({
      ...config,
      queryStringObfuscation: config.DD_TRACE_OTEL_SEMANTICS_ENABLED && getQsObfuscator(config),
    })
  }

  bindStart (ctx) {
    const req = ctx.req

    const options = {}
    const headers = Object.entries(req.headers)
    options.headers = Object.fromEntries(headers)
    options.method = req.method

    const scheme = getRequestProtocol(req)
    const host = options.headers.host
    const url = req.url
    const indexOfParam = url.indexOf('?')
    const path = indexOfParam === -1 ? url : url.slice(0, indexOfParam)
    const otelSemantics = this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED
    const resourceName = otelSemantics ? otelHttpResourceName(options.method) : `${options.method} ${path}`

    ctx.args = { options }

    // Extract distributed tracing context from request headers
    const childOf = this.tracer.extract(HTTP_HEADERS, req.headers)

    const service = this.serviceName({ pluginConfig: this.config })
    const meta = {
      'span.type': 'websocket',
      'http.upgraded': 'websocket',
      'resource.name': resourceName,
      'span.kind': 'server',
    }
    if (otelSemantics) {
      meta[INSTRUMENTATION_HTTP_RESOURCE] = resourceName
      setOtelRequestMethod(meta, options.method)
      setOtelServerUrlTags(meta, { scheme, host, target: obfuscateQs(this.config, url) })

      const userAgent = options.headers['user-agent']
      if (userAgent !== undefined) meta[USER_AGENT_ORIGINAL] = userAgent

      const peerAddress = req.socket?.remoteAddress
      if (peerAddress) meta[NETWORK_PEER_ADDRESS] = peerAddress
    } else {
      meta['http.method'] = options.method
      meta['http.url'] = `${scheme}://${host}${path}`
    }

    const span = this.startSpan(this.operationName(), {
      service,
      childOf,
      meta,
    }, ctx)
    ctx.span = span

    ctx.socket.spanTags = {
      messageResource: `websocket ${path}`,
      'resource.name': resourceName,
      'service.name': span.context().getTag('service.name'),
    }
    ctx.socket.spanContext = createWebSocketSpanContext(ctx.span._spanContext)
    ctx.socket.hasTraceHeaders = hasTraceHeaders(req.headers)

    // Initialize message counters for span pointers
    initWebSocketMessageCounters(ctx.socket)

    return ctx.currentStore
  }

  bindAsyncStart (ctx) {
    const status = ctx.req.resStatus
    if (this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
      ctx.span.setTag(HTTP_RESPONSE_STATUS_CODE, Number(status))
    } else {
      ctx.span.setTag(HTTP_STATUS_CODE, status)
    }

    return ctx.parentStore
  }

  asyncStart (ctx) {
    ctx.span.finish()
  }
}

function getRequestProtocol (req, fallback = 'ws') {
  // 1. Check if the underlying TLS socket has 'encrypted'
  if (req.socket && req.socket.encrypted) {
    return 'wss'
  }

  // 2. Check for a trusted header set by a proxy
  if (req.headers && req.headers['x-forwarded-proto']) {
    const proto = getSegment(req.headers['x-forwarded-proto'], ',', 0).trim()
    if (proto === 'https') return 'wss'
    if (proto === 'http') return 'ws'
  }

  // 3. Fallback to ws
  return fallback
}

module.exports = WSServerPlugin
