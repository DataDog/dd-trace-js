'use strict'

const id = require('../../id')
const { AUTO_KEEP } = require('../../../../../ext/priority')
const { findHeader, getHeaderValue, setHeaderValue } = require('./response-headers')

const SERVER_TIMING = 'server-timing'
const NO_TRACE_METRIC = 'dd-trace-time;desc="0"'

function isDocumentNavigation ({ method, headers }) {
  if (method !== 'GET' || headers['sec-fetch-dest'] !== 'document' || headers['sec-fetch-mode'] !== 'navigate') {
    return false
  }
  const purpose = headers['sec-purpose'] ?? headers.purpose
  return typeof purpose !== 'string' || !purpose.includes('prefetch')
}

function readHeader (res, headers, name) {
  const values = []
  if (Array.isArray(headers)) {
    const tuples = Array.isArray(headers[0])
    for (let i = 0; i < headers.length; i += tuples ? 1 : 2) {
      const [key, value] = tuples ? headers[i] : [headers[i], headers[i + 1]]
      if (typeof key === 'string' && key.toLowerCase() === name) values.push(value)
    }
  } else if (headers) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name) values.push(headers[key])
    }
  }
  return values.length === 0 ? res.getHeader(name) : values.join(', ')
}

function isPrivateResponse (res, headers) {
  if (readHeader(res, headers, 'surrogate-control') !== undefined ||
    readHeader(res, headers, 'cdn-cache-control') !== undefined) {
    return false
  }

  const cacheControl = readHeader(res, headers, 'cache-control')
  if (cacheControl === undefined) return false

  let isPrivate = false
  for (const directive of String(cacheControl).toLowerCase().split(',')) {
    const name = directive.trim()
    if (name.startsWith('s-maxage')) return false
    if (name === 'private' || name === 'no-store' || name === 'no-cache') isPrivate = true
  }
  return isPrivate
}

function isHtml (res, headers) {
  const contentType = readHeader(res, headers, 'content-type')
  return contentType !== undefined && String(contentType).toLowerCase().includes('text/html')
}

function appendServerTiming (res, headers, metrics) {
  const key = findHeader(headers, SERVER_TIMING)
  const existing = key === undefined ? res.getHeader(SERVER_TIMING) : getHeaderValue(headers, key)
  let value = metrics
  if (Array.isArray(existing)) {
    value = [...existing, metrics]
  } else if (existing != null) {
    value = `${existing}, ${metrics}`
  }

  if (!headers) res.setHeader(SERVER_TIMING, value)
  return headers ? setHeaderValue(headers, key, SERVER_TIMING, value) : undefined
}

function addRumServerTiming (context, statusCode, headers) {
  const { req, res, span } = context
  if (!span || res.headersSent || !isDocumentNavigation(req) ||
    (statusCode !== 304 && !isHtml(res, headers)) || !isPrivateResponse(res, headers)) {
    return
  }

  const spanContext = span.context()
  const parentId = spanContext._parentId
  const startsTrace = spanContext._trace.started[0] === span && (!parentId || parentId.toString(10) === '0')
  if (startsTrace) spanContext._ensureSamplingPriority()

  if (!startsTrace || !(spanContext._sampling.priority >= AUTO_KEEP)) {
    return statusCode === 304 ? appendServerTiming(res, headers, NO_TRACE_METRIC) : undefined
  }

  const rumSpanId = id()
  spanContext._parentId = rumSpanId
  spanContext._isRumDocumentChild = true

  const traceparent = `00-${spanContext.toTraceId(true)}-${rumSpanId.toString(16).padStart(16, '0')}-01`
  return appendServerTiming(res, headers, `traceparent;desc="${traceparent}", dd-trace-time;desc="${Date.now()}"`)
}

module.exports = { addRumServerTiming, isDocumentNavigation, isPrivateResponse }
