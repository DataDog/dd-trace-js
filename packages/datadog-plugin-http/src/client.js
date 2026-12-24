'use strict'

const { URL } = require('url')

const ClientPlugin = require('../../dd-trace/src/plugins/client')
const { storage } = require('../../datadog-core')
const { createLegacyScope, forkLegacyMetadata, getLegacyMetadata } = require('../../datadog-core/src/legacy-scope')
const tags = require('../../../ext/tags')
const formats = require('../../../ext/formats')
const HTTP_HEADERS = formats.HTTP_HEADERS
const urlFilter = require('../../dd-trace/src/plugins/util/urlfilter')
const {
  HTTP_STATUS_ERROR,
  INSTRUMENTATION_HTTP_RESOURCE,
  otelHttpResourceName,
} = require('../../dd-trace/src/plugins/util/http-otel-semantics')
const { getClientStatusValidator } = require('../../dd-trace/src/plugins/util/status-validator')
const { buildClientHttpUrl, getQsObfuscator } = require('../../dd-trace/src/plugins/util/url')
const { clientResourceName } = require('../../dd-trace/src/plugins/util/path-quantization')
const { getErrorType, stripQueryAndFragment } = require('../../dd-trace/src/util')
const { isAwsSdkRequest, setHttpClientCheckpoint } = require('../../dd-trace/src/datastreams')
const { CLIENT_PORT_KEY, COMPONENT, ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')

const HTTP_STATUS_CODE = tags.HTTP_STATUS_CODE
const HTTP_REQUEST_HEADERS = tags.HTTP_REQUEST_HEADERS
const HTTP_RESPONSE_HEADERS = tags.HTTP_RESPONSE_HEADERS
const legacyStorage = storage('legacy')
// RFC 9110 `token`, the same header-name check Node.js and undici apply.
const httpHeaderNameExpr = /^[0-9A-Za-z!#$%&'*+\-.^_`|~]+$/

class HttpClientPlugin extends ClientPlugin {
  static id = 'http'
  static prefix = 'apm:http:client:request'

  bindStart (message) {
    const { args, http = {} } = message
    // Fetch and Undici write metadata directly to the returned store.
    const managed = this.constructor === HttpClientPlugin
    const store = managed ? legacyStorage.getActivation() : legacyStorage.getStore()
    const options = args.options
    const agent = options.agent || options._defaultAgent || http.globalAgent || {}
    const protocol = options.protocol || agent.protocol || 'http:'
    const hostname = options.hostname || options.host || 'localhost'
    const host = options.port ? `${hostname}:${options.port}` : hostname
    const base = `${protocol}//${host}`
    // A URL object (e.g. from the fetch integration) carries the query in
    // `options.search`, not `options.path`; keep it so url.full retains the query.
    const pathname = options.path || `${options.pathname || ''}${options.search || ''}`
    const path = pathname ? stripQueryAndFragment(pathname) : '/'
    const uri = `${base}${path}`

    const allowed = this.config.filter(uri)

    const method = (options.method || 'GET').toUpperCase()
    const otelSemantics = this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED
    let otelUrl = uri
    if (otelSemantics) {
      const otelHostname = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname
      const otelHost = options.port ? `${otelHostname}:${options.port}` : otelHostname
      const auth = typeof options.auth === 'string' && options.auth ? 'REDACTED:REDACTED@' : ''
      const otelBase = `${protocol}//${auth}${otelHost}`
      otelUrl = buildClientHttpUrl(this.config, otelBase, pathname, `${otelBase}${path}`)
    }
    const resource = otelSemantics
      ? otelHttpResourceName(method)
      : clientResourceName(method, path, this.config.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE)
    const childOf = store && allowed ? store.span : null
    // TODO delegate to super.startspan
    const meta = {
      [COMPONENT]: this.component,
      'span.kind': 'client',
      'resource.name': resource,
      'span.type': 'http',
      'http.method': method,
      'http.url': otelUrl,
      'out.host': hostname,
    }
    if (otelSemantics) {
      meta[INSTRUMENTATION_HTTP_RESOURCE] = resource
    }

    const span = this.startSpan(this.operationName(), {
      childOf,
      integrationName: this.component,
      service: this.serviceName({ pluginConfig: this.config, sessionDetails: extractSessionDetails(options) }),
      meta,
      metrics: {
        [CLIENT_PORT_KEY]: Number.parseInt(options.port, 10),
      },
    }, false)

    // TODO: Figure out a better way to do this for any span.
    if (!allowed) {
      span._spanContext._trace.record = false
    }

    let dataStreamsContext
    if (this.shouldInjectTraceHeaders(options, uri)) {
      // Clone the headers object in case an upstream lib has a reference to the original headers
      // Implemented due to aws-sdk issue where request signing is broken if we mutate the headers
      // Explained further in:
      // https://github.com/open-telemetry/opentelemetry-js-contrib/issues/1609#issuecomment-1826167348
      options.headers = { ...options.headers }
      this.tracer.inject(span, HTTP_HEADERS, options.headers)

      if (
        this.config.dsmEnabled &&
        this.config.DD_DATA_STREAMS_HTTP_ENABLED &&
        allowed &&
        !isAwsSdkRequest(store?.span, options.headers['amz-sdk-invocation-id'])
      ) {
        const metadata = managed ? getLegacyMetadata(store) : store
        dataStreamsContext = setHttpClientCheckpoint(this.tracer, span, metadata?.dataStreamsContext, options.headers)
      }
    }

    message.span = span
    message.parentStore = store
    if (managed) {
      message.currentStore = dataStreamsContext
        ? forkLegacyMetadata(store, 'dataStreamsContext', dataStreamsContext, span)
        : createLegacyScope(store, span)
    } else {
      message.currentStore = { ...store, span }
      if (dataStreamsContext) message.currentStore.dataStreamsContext = dataStreamsContext
    }

    return message.currentStore
  }

  shouldInjectTraceHeaders (options, uri) {
    return Boolean(this.config.propagationFilter(uri))
  }

  bindAsyncStart ({ parentStore }) {
    return parentStore
  }

  finish (ctx) {
    const { req, res, span, responseError } = ctx
    if (!span) return
    if (responseError) {
      this.error({ span, error: responseError })
    }
    if (res) {
      const status = res.status || res.statusCode

      span.setTag(HTTP_STATUS_CODE, status)

      if (!this.config.validateStatus(status)) {
        span.setTag('error', 1)
        if (this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
          span.setTag(HTTP_STATUS_ERROR, String(status))
        }
      } else if (res.destroyed && res.complete === false) {
        span.setTag('error', 1)
      }

      addResponseHeaders(res, span, this.config)
    }

    if (req) {
      addRequestHeaders(req, span, this.config)
    }

    this.config.hooks.request(span, req, res)

    super.finish(ctx)
  }

  error ({ span, error }) {
    if (!span) return
    if (error) {
      span.addTags({
        [ERROR_TYPE]: getErrorType(error),
        [ERROR_MESSAGE]: error.message || error.code,
        [ERROR_STACK]: error.stack,
      })
    }
  }

  configure (config) {
    return super.configure(normalizeClientConfig(config))
  }
}

function addResponseHeaders (res, span, config) {
  if (!res.headers) return

  for (const [key, tag] of config.headers) {
    const value = getHeaderValue(res.headers, key)

    if (value) {
      span.setTag(tag || `${HTTP_RESPONSE_HEADERS}.${key}`, value)
    }
  }
}

function addRequestHeaders (req, span, config) {
  const headers = req.headers || req.getHeaders()

  for (const [key, tag] of config.headers) {
    const value = getHeaderValue(headers, key)

    if (value) {
      span.setTag(tag || `${HTTP_REQUEST_HEADERS}.${key}`, value)
    }
  }
}

/**
 * Reads a header from a plain object or a Fetch `Headers` instance, joining repeated values with a comma.
 *
 * @param {Record<string, string | string[] | undefined> | Headers} headers
 * @param {string} key
 * @returns {string | undefined}
 */
function getHeaderValue (headers, key) {
  if (typeof headers.get === 'function') {
    // `Headers.get()` merges `set-cookie` with ", ", so read each value on its own.
    if (key === 'set-cookie' && typeof headers.getSetCookie === 'function') {
      return headers.getSetCookie().join(',') || undefined
    }
    return headers.get(key) ?? undefined
  }

  const value = headers[key]
  return Array.isArray(value) ? value.join(',') : value
}

function normalizeClientConfig (config) {
  const validateStatus = getClientStatusValidator(config)
  const filter = getFilter(config)
  const propagationFilter = getFilter({ blocklist: config.propagationBlocklist })
  const headers = getHeaders(config)
  const hooks = getHooks(config)

  return {
    ...config,
    queryStringObfuscation: config.DD_TRACE_OTEL_SEMANTICS_ENABLED && getQsObfuscator(config),
    validateStatus,
    filter,
    propagationFilter,
    headers,
    hooks,
  }
}

function getFilter (config) {
  config = { ...config, blocklist: config.blocklist || [] }

  return urlFilter.getFilter(config)
}

function getHeaders (config) {
  if (!Array.isArray(config.headers)) return []

  const result = []
  for (const header of config.headers) {
    if (typeof header !== 'string') continue

    const separatorIndex = header.indexOf(':')
    const name = (separatorIndex === -1 ? header : header.slice(0, separatorIndex)).toLowerCase()

    // Fetch `Headers.get()` throws on names that are not HTTP tokens, and no request or response can carry one.
    if (!httpHeaderNameExpr.test(name)) continue

    result.push([name, separatorIndex === -1 ? undefined : header.slice(separatorIndex + 1)])
  }
  return result
}

const noop = () => {}

function getHooks (config) {
  const request = config.hooks?.request ?? noop

  return { request }
}

function extractSessionDetails (options) {
  if (typeof options === 'string') {
    return new URL(options).host
  }

  const host = options.hostname || options.host || 'localhost'
  const port = options.port

  return { host, port }
}

module.exports = HttpClientPlugin
