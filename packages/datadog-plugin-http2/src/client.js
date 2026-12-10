'use strict'

const { Buffer } = require('node:buffer')
const { URL } = require('node:url')
const { TextDecoder, types: { isProxy, isUint8Array } } = require('node:util')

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
const HTTP2_HEADER_PROTOCOL = ':protocol'
const HTTP2_HEADER_STATUS = ':status'
const HTTP2_METHOD_GET = 'GET'
const UNOBSERVABLE_HEADER = Symbol('unobservable HTTP/2 header')
const bufferToString = Object.getOwnPropertyDescriptor(Buffer.prototype, 'toString')?.value
const bufferUtf8Slice = Object.getOwnPropertyDescriptor(Buffer.prototype, 'utf8Slice')?.value
let bufferHeaderDecoder

class Http2ClientPlugin extends ClientPlugin {
  static id = 'http2'
  static prefix = 'apm:http2:client:request'

  bindStart (message) {
    const { authority, options, headers = {} } = message
    const otelSemantics = this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED
    const quantize = !otelSemantics && this.config.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE && !isProxy(headers)
    const readRaw = quantize && Array.isArray(headers)
    const requestHeaders = readRaw ? getRequestPseudoHeaders(headers) : headers
    const sessionDetails = extractSessionDetails(authority, options, otelSemantics)
    const requestPath = requestHeaders?.[HTTP2_HEADER_PATH]
    const observedPath = getPseudoHeaderValue(requestPath)
    const path = observedPath || '/'
    const pathname = stripQueryAndFragment(path)
    const requestMethod = requestHeaders?.[HTTP2_HEADER_METHOD]
    let resourceMethod
    let resourceTarget
    if (quantize && requestHeaders) {
      const methodHeader = readRaw ? requestMethod : getHeaderData(requestHeaders, HTTP2_HEADER_METHOD)
      const pathHeader = readRaw ? requestPath : getHeaderData(requestHeaders, HTTP2_HEADER_PATH)
      resourceMethod = getPseudoHeaderValue(methodHeader === undefined ? HTTP2_METHOD_GET : methodHeader)

      if (pathHeader === undefined) {
        resourceTarget = '/'
        if (methodHeader === 'CONNECT') {
          const protocol = getHeaderData(requestHeaders, HTTP2_HEADER_PROTOCOL)
          if (protocol === undefined || protocol === UNOBSERVABLE_HEADER) {
            resourceTarget = ''
          }
        }
      } else if (pathHeader === requestPath && observedPath !== undefined) {
        resourceTarget = pathname
      }
    }
    const method = (readRaw ? resourceMethod : requestMethod) || HTTP2_METHOD_GET
    const base = `${sessionDetails.protocol}//${sessionDetails.host}:${sessionDetails.port}`
    const filterPath = readRaw ? '/' : pathname
    const filterUri = `${base}${filterPath}`
    const allowed = this.config.filter(filterUri)
    const urlPath = path === '*' ? '/' : pathname
    const uri = filterPath === urlPath ? filterUri : `${base}${urlPath}`
    const otelBase = sessionDetails.hasAuth
      ? `${sessionDetails.protocol}//REDACTED:REDACTED@${sessionDetails.host}:${sessionDetails.port}`
      : base
    const otelUri = sessionDetails.hasAuth ? `${otelBase}${urlPath}` : uri
    let resource = resourceMethod ?? method
    if (otelSemantics) {
      resource = otelHttpResourceName(method)
    } else if (resourceMethod !== undefined && resourceTarget !== undefined) {
      resource = clientResourceName(resourceMethod, resourceTarget, true)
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

    if (!hasAmazonSignature(headers, readRaw ? '/' : path)) {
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
 * @param {(import('node:http').OutgoingHttpHeader | undefined)[]} headers flat request header names and values
 */
function getRequestPseudoHeaders (headers) {
  const pseudoHeaders = { __proto__: null }
  for (let i = 0; i < headers.length; i += 2) {
    const key = getHeaderData(headers, i)
    if (typeof key !== 'string') {
      return
    }
    if (key[0] !== ':') {
      continue
    }

    const name = key.toLowerCase()
    if (name !== HTTP2_HEADER_METHOD && name !== HTTP2_HEADER_PATH && name !== HTTP2_HEADER_PROTOCOL) {
      continue
    }

    pseudoHeaders[name] = getHeaderData(headers, i + 1)
  }
  return pseudoHeaders
}

/**
 * @param {object} headers
 * @param {string | number} key
 */
function getHeaderData (headers, key) {
  // Node reads raw array slots directly and copies enumerable properties from header objects.
  const descriptor = Object.getOwnPropertyDescriptor(headers, key)
  if (!descriptor) {
    if (typeof key === 'number' && (Object.getPrototypeOf(headers) !== Array.prototype ||
      Object.getPrototypeOf(Array.prototype) !== Object.prototype || Object.hasOwn(Array.prototype, key) ||
      Object.hasOwn(Object.prototype, key))) {
      return UNOBSERVABLE_HEADER
    }
    return
  }
  if (typeof key === 'string' && !descriptor.enumerable) {
    return
  }
  return Object.hasOwn(descriptor, 'value') ? descriptor.value : UNOBSERVABLE_HEADER
}

/**
 * @param {import('node:http').OutgoingHttpHeader | Buffer | undefined} headerValue
 */
function getPseudoHeaderValue (headerValue) {
  if (typeof headerValue === 'string' || headerValue === undefined) {
    return headerValue
  }
  if (isProxy(headerValue)) {
    return
  }

  const value = Array.isArray(headerValue) && headerValue.length === 1 ? getHeaderData(headerValue, 0) : headerValue
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value)
  }

  // Leave custom conversions to Node's serializer.
  if (isUint8Array(value) && Object.getPrototypeOf(value) === Buffer.prototype &&
    !Object.hasOwn(value, Symbol.toPrimitive) && !Object.hasOwn(value, 'toString') &&
    !Object.hasOwn(value, 'utf8Slice') && !Object.hasOwn(value, 'length') &&
    !Object.hasOwn(Buffer.prototype, Symbol.toPrimitive) && !Object.hasOwn(Buffer.prototype, 'length') &&
    Object.getOwnPropertyDescriptor(Buffer.prototype, 'toString')?.value === bufferToString &&
    Object.getOwnPropertyDescriptor(Buffer.prototype, 'utf8Slice')?.value === bufferUtf8Slice) {
    bufferHeaderDecoder ??= new TextDecoder('utf-8', { ignoreBOM: true })
    return bufferHeaderDecoder.decode(value)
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
