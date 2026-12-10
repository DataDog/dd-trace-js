'use strict'

const { URL } = require('node:url')

const { storage } = require('../../datadog-core')
const ClientPlugin = require('../../dd-trace/src/plugins/client')
const tags = require('../../../ext/tags')
const kinds = require('../../../ext/kinds')
const formats = require('../../../ext/formats')
const { COMPONENT, CLIENT_PORT_KEY } = require('../../dd-trace/src/constants')
const urlFilter = require('../../dd-trace/src/plugins/util/urlfilter')
const {
  HTTP_STATUS_ERROR,
  INSTRUMENTATION_HTTP_RESOURCE,
  otelHttpResourceName,
} = require('../../dd-trace/src/plugins/util/http-otel-semantics')
const { getClientStatusValidator } = require('../../dd-trace/src/plugins/util/status-validator')
const { buildClientHttpUrl, getQsObfuscator } = require('../../dd-trace/src/plugins/util/url')
const { clientResourceName } = require('../../dd-trace/src/plugins/util/path-quantization')
const { stripQueryAndFragment } = require('../../dd-trace/src/util')

const HTTP_HEADERS = formats.HTTP_HEADERS
const HTTP_STATUS_CODE = tags.HTTP_STATUS_CODE
const HTTP_REQUEST_HEADERS = tags.HTTP_REQUEST_HEADERS
const HTTP_RESPONSE_HEADERS = tags.HTTP_RESPONSE_HEADERS
const SPAN_KIND = tags.SPAN_KIND
const CLIENT = kinds.CLIENT

const HTTP2_HEADER_METHOD = ':method'
const HTTP2_HEADER_PATH = ':path'
const HTTP2_HEADER_STATUS = ':status'
const HTTP2_METHOD_GET = 'GET'

class Http2ClientPlugin extends ClientPlugin {
  static id = 'http2'
  static prefix = 'apm:http2:client:request'

  bindStart (message) {
    const { authority, options, headers = {} } = message
    const otelSemantics = this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED
    const sessionDetails = extractSessionDetails(authority, options, otelSemantics)
    const hasRawHeaders = Array.isArray(headers)
    const requestHeaders = hasRawHeaders ? undefined : headers
    const requestPath = requestHeaders?.[HTTP2_HEADER_PATH]
    const observedPath = getHeaderText(requestPath)
    const path = observedPath || '/'
    const pathname = stripQueryAndFragment(path)
    const requestMethod = requestHeaders?.[HTTP2_HEADER_METHOD]
    const method = requestMethod || HTTP2_METHOD_GET
    const base = `${sessionDetails.protocol}//${sessionDetails.host}:${sessionDetails.port}`
    const filterUri = `${base}${pathname}`
    const allowed = this.config.filter(filterUri)
    const urlPath = path === '*' ? '/' : pathname
    const uri = path === '*' ? `${base}/` : filterUri
    const otelBase = sessionDetails.hasAuth
      ? `${sessionDetails.protocol}//REDACTED:REDACTED@${sessionDetails.host}:${sessionDetails.port}`
      : base
    const otelUri = sessionDetails.hasAuth ? `${otelBase}${urlPath}` : uri
    let resource = method
    if (otelSemantics) {
      resource = otelHttpResourceName(method)
    } else if (this.config.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE) {
      resource = hasRawHeaders
        ? getRawResourceName(headers)
        : getQuantizedResourceName(requestMethod, observedPath ? pathname : undefined, requestPath === undefined)
    }

    const store = storage('legacy').getStore()
    const childOf = store && allowed ? store.span : null
    const meta = {
      [COMPONENT]: this.constructor.id,
      [SPAN_KIND]: CLIENT,
      'resource.name': resource,
      'span.type': 'http',
      'http.method': method,
      'http.url': otelSemantics ? buildClientHttpUrl(this.config, otelBase, path, otelUri) : uri,
      'out.host': sessionDetails.host,
    }
    if (otelSemantics) {
      meta[INSTRUMENTATION_HTTP_RESOURCE] = resource
    }

    const span = this.startSpan(this.operationName(), {
      childOf,
      integrationName: this.constructor.id,
      service: this.serviceName({ pluginConfig: this.config, sessionDetails }),
      meta,
      metrics: {
        [CLIENT_PORT_KEY]: Number.parseInt(sessionDetails.port, 10),
      },
    }, false)

    // TODO: Figure out a better way to do this for any span.
    if (!allowed) {
      span._spanContext._trace.record = false
    }

    addHeaderTags(span, headers, HTTP_REQUEST_HEADERS, this.config)

    // An opaque target could carry a signature in its query.
    if ((requestPath === undefined || observedPath !== undefined) && !hasAmazonSignature(headers, path)) {
      this.tracer.inject(span, HTTP_HEADERS, headers)
    }

    message.parentStore = store
    message.currentStore = { ...store, span }

    return message.currentStore
  }

  bindAsyncStart (ctx) {
    const { eventName, eventData, currentStore, parentStore } = ctx

    // Plugin wasn't enabled when the request started.
    if (!currentStore) return storage('legacy').getStore()

    switch (eventName) {
      case 'response':
        this._onResponse(currentStore, eventData)
        return parentStore
      case 'error':
        this._onError(currentStore, eventData, ctx)
        return parentStore
      case 'close':
        this._onClose(ctx)
        return parentStore
    }

    return storage('legacy').getStore()
  }

  configure (config) {
    return super.configure(normalizeConfig(config))
  }

  _onResponse (store, headers) {
    const status = headers && headers[HTTP2_HEADER_STATUS]

    store.span.setTag(HTTP_STATUS_CODE, status)

    if (!this.config.validateStatus(status)) {
      storage('legacy').run(store, () => this.addError())
      if (this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED) {
        store.span.setTag(HTTP_STATUS_ERROR, String(status))
      }
    }

    addHeaderTags(store.span, headers, HTTP_RESPONSE_HEADERS, this.config)
  }

  _onError ({ span }, error, ctx) {
    span.setTag('error', error)
    super.finish(ctx)
  }

  _onClose (ctx) {
    super.finish(ctx)
  }
}

/**
 * @param {(import('node:http').OutgoingHttpHeader | undefined)[]} headers
 */
function getRawResourceName (headers) {
  let methodHeader
  let pathHeader
  for (let i = 0; i < headers.length; i += 2) {
    const key = headers[i]
    if (typeof key !== 'string' || key[0] !== ':') {
      continue
    }

    const name = key.toLowerCase()
    if (name === HTTP2_HEADER_METHOD) {
      methodHeader = headers[i + 1]
    } else if (name === HTTP2_HEADER_PATH) {
      pathHeader = headers[i + 1]
    }
  }

  const path = getHeaderText(pathHeader)
  const pathname = path ? stripQueryAndFragment(path) : undefined
  return getQuantizedResourceName(methodHeader, pathname, pathHeader === undefined)
}

/**
 * @param {import('node:http').OutgoingHttpHeader | undefined} methodHeader
 * @param {string | undefined} pathname
 * @param {boolean} pathMissing
 */
function getQuantizedResourceName (methodHeader, pathname, pathMissing) {
  const method = methodHeader === undefined ? HTTP2_METHOD_GET : getHeaderText(methodHeader)
  if (method === undefined) {
    return HTTP2_METHOD_GET
  }
  const target = pathMissing && method !== 'CONNECT' ? '/' : pathname
  return target === undefined ? method : clientResourceName(method, target, true)
}

/**
 * @param {import('node:http').OutgoingHttpHeader | undefined} headerValue
 */
function getHeaderText (headerValue) {
  if (typeof headerValue === 'string') {
    return headerValue
  }
  if (Array.isArray(headerValue) && headerValue.length === 1) {
    headerValue = headerValue[0]
  }
  if (typeof headerValue === 'string' || typeof headerValue === 'number') {
    return String(headerValue)
  }
}

/**
 * @param {string | URL | import('node:http2').ClientSessionOptions} authority
 * @param {import('node:http2').SecureClientSessionOptions} options
 * @param {boolean} otelSemantics
 */
function extractSessionDetails (authority, options, otelSemantics) {
  if (typeof authority === 'string') {
    authority = new URL(authority)
  }

  const protocol = authority.protocol || options.protocol || 'https:'
  let port = authority.port === ''
    ? authority.protocol === 'http:' ? '80' : '443'
    : String(authority.port)
  let host = authority.hostname || authority.host || 'localhost'

  if (protocol === 'https:' && options) {
    port = options.port || port
    host = options.host || host
  }

  const hasAuth = otelSemantics && Boolean(authority.username || authority.password)
  return { protocol, port, host, hasAuth }
}

function hasAmazonSignature (headers, path) {
  if (path?.toLowerCase().includes('x-amz-signature=')) {
    return true
  }

  if (headers) {
    for (const key of Object.keys(headers)) {
      const lowerCaseKey = key.toLowerCase()
      if (lowerCaseKey === 'x-amz-signature' && headers[key]) {
        return true
      }
      if (lowerCaseKey === 'authorization') {
        const value = headers[key]
        if (!value) {
          continue
        }
        const authorization = Array.isArray(value) ? value : [value]
        if (authorization.some((val) => val.startsWith('AWS4-HMAC-SHA256'))) {
          return true
        }
      }
    }
  }

  return false
}

function normalizeConfig (config) {
  const validateStatus = getClientStatusValidator(config)
  const filter = getFilter(config)
  const headers = getHeaders(config)

  return {
    ...config,
    queryStringObfuscation: config.DD_TRACE_OTEL_SEMANTICS_ENABLED && getQsObfuscator(config),
    validateStatus,
    filter,
    headers,
  }
}

function getFilter (config) {
  config = { ...config, blocklist: config.blocklist || [] }

  return urlFilter.getFilter(config)
}

function addHeaderTags (span, headers, prefix, config) {
  if (!headers) return

  for (const key of config.headers) {
    const value = Array.isArray(headers[key]) ? headers[key].join(',') : headers[key]

    if (value) {
      span.setTag(`${prefix}.${key}`, value)
    }
  }
}

function getHeaders (config) {
  if (!Array.isArray(config.headers)) return []

  return config.headers
    .filter(key => typeof key === 'string')
    .map(key => key.toLowerCase())
}

module.exports = Http2ClientPlugin
