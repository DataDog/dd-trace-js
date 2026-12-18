'use strict'

const { exceedsUtf8ByteLimit } = require('../../../dd-trace/src/util')
const eventType = require('../event-type-guards')
const { normalizeHeaders } = require('./headers')

// Bound eager parser allocations in low-memory functions before the WAF can limit its input.
const MAX_REQUEST_BODY_BYTES = 1024 * 1024
const MAX_BASE64_BODY_LENGTH = 4 * Math.ceil(MAX_REQUEST_BODY_BYTES / 3)
// Use the same depth budget as AppSec reporter request-body collection, before allocating JSON containers.
const MAX_JSON_DEPTH = 20

/**
 * @typedef {object} ExtractedHTTPData
 * @property {Record<string, string>} headers
 * @property {string} method
 * @property {string} path
 * @property {Record<string, string|string[]>} [query]
 * @property {unknown} [body]
 * @property {boolean} isBase64Encoded
 * @property {string} [clientIp]
 * @property {Record<string, string>} [pathParams]
 * @property {Record<string, string>} [cookies]
 * @property {string} [route]
 */
/**
 * @param {unknown} event
 * @returns {ExtractedHTTPData|undefined}
 */
function extractHTTPDataFromEvent (event) {
  // Lambda also accepts arbitrary JSON for direct and non-HTTP invocations.
  if (event === null || typeof event !== 'object' ||
    event.requestContext === null || typeof event.requestContext !== 'object') { return }
  if (eventType.isLambdaUrlEvent(event)) {
    return extractFromLambdaUrl(event)
  }
  if (eventType.isAPIGatewayEvent(event)) {
    return extractFromApiGatewayV1(event)
  }
  if (eventType.isAPIGatewayEventV2(event)) {
    return extractFromApiGatewayV2(event)
  }
  if (eventType.isALBEvent(event)) {
    return extractFromALB(event)
  }
}
/**
 * @param {Record<string, unknown>} event
 * @returns {ExtractedHTTPData}
 */
function extractFromApiGatewayV1 (event) {
  const headers = normalizeHeaders(event.headers, event.multiValueHeaders)
  const { cookies, headersNoCookies } = separateCookies(headers)
  const result = {
    headers: headersNoCookies,
    method: event.httpMethod || '',
    path: event.requestContext?.path || event.path || '/',
    query: mergeQueryParams(event.queryStringParameters, event.multiValueQueryStringParameters),
    body: decodeBody(event.body, event.isBase64Encoded),
    isBase64Encoded: !!event.isBase64Encoded,
    clientIp: event.requestContext?.identity?.sourceIp,
    pathParams: event.pathParameters || undefined,
  }
  if (cookies) { result.cookies = cookies }
  if (event.resource) { result.route = event.resource }
  return result
}
/**
 * @param {Record<string, unknown>} event
 * @returns {ExtractedHTTPData}
 */
function extractFromApiGatewayV2 (event) {
  const headers = normalizeHeaders(event.headers)
  const { headersNoCookies } = separateCookies(headers)
  const cookies = parseCookieArray(event.cookies) || parseCookieHeader(headers.cookie)
  let route
  if (event.routeKey) {
    const parts = event.routeKey.split(' ')
    const candidate = parts.length > 1 ? parts.at(-1) : parts[0]
    if (candidate) { route = candidate }
  }
  const result = {
    headers: headersNoCookies,
    method: event.requestContext?.http?.method || '',
    path: event.rawPath || event.requestContext?.http?.path || '/',
    query: event.queryStringParameters || undefined,
    body: decodeBody(event.body, event.isBase64Encoded),
    isBase64Encoded: !!event.isBase64Encoded,
    clientIp: event.requestContext?.http?.sourceIp,
    pathParams: event.pathParameters || undefined,
  }
  if (cookies) { result.cookies = cookies }
  if (route) { result.route = route }
  return result
}
/**
 * @param {Record<string, unknown>} event
 * @returns {ExtractedHTTPData}
 */
function extractFromALB (event) {
  const headers = normalizeHeaders(event.headers, event.multiValueHeaders)
  const { cookies, headersNoCookies } = separateCookies(headers)
  const forwardedFor = headers['x-forwarded-for']
  const clientIp = forwardedFor ? forwardedFor.split(',')[0].trim() : undefined
  const result = {
    headers: headersNoCookies,
    method: event.httpMethod || '',
    path: event.path || '/',
    query: mergeQueryParams(event.queryStringParameters, event.multiValueQueryStringParameters),
    body: decodeBody(event.body, event.isBase64Encoded),
    isBase64Encoded: !!event.isBase64Encoded,
    clientIp,
  }
  if (cookies) { result.cookies = cookies }
  return result
}
/**
 * @param {Record<string, unknown>} event
 * @returns {ExtractedHTTPData}
 */
function extractFromLambdaUrl (event) {
  const headers = normalizeHeaders(event.headers)
  const { headersNoCookies } = separateCookies(headers)
  const cookies = parseCookieArray(event.cookies) || parseCookieHeader(headers.cookie)
  const result = {
    headers: headersNoCookies,
    method: event.requestContext?.http?.method || '',
    path: event.rawPath || event.requestContext?.http?.path || '/',
    query: event.queryStringParameters || undefined,
    body: decodeBody(event.body, event.isBase64Encoded),
    isBase64Encoded: !!event.isBase64Encoded,
    clientIp: event.requestContext?.http?.sourceIp,
  }
  if (cookies) { result.cookies = cookies }
  return result
}
/**
 * @param {Record<string, string>} headers
 */
function separateCookies (headers) {
  const cookies = parseCookieHeader(headers.cookie)
  const headersNoCookies = { ...headers }
  delete headersNoCookies.cookie
  return { cookies, headersNoCookies }
}
/**
 * @param {string|undefined} cookieHeader
 */
function parseCookieHeader (cookieHeader) {
  if (!cookieHeader) { return }
  const result = {}
  for (const pair of cookieHeader.split(';')) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1) { continue }
    const name = pair.slice(0, eqIdx).trim()
    const value = pair.slice(eqIdx + 1).trim()
    if (name) {
      result[name] = value
    }
  }
  // eslint-disable-next-line no-restricted-syntax -- Preserve source own-key emptiness and prototype-key behavior.
  return Object.keys(result).length > 0 ? result : undefined
}
/**
 * @param {string[]|undefined} cookies
 */
function parseCookieArray (cookies) {
  if (!cookies || !Array.isArray(cookies) || cookies.length === 0) { return }
  const result = {}
  for (const cookie of cookies) {
    const eqIdx = cookie.indexOf('=')
    if (eqIdx === -1) { continue }
    const name = cookie.slice(0, eqIdx).trim()
    const value = cookie.slice(eqIdx + 1).trim()
    if (name) {
      result[name] = value
    }
  }
  // eslint-disable-next-line no-restricted-syntax -- Preserve source own-key emptiness and prototype-key behavior.
  return Object.keys(result).length > 0 ? result : undefined
}
/**
 * @param {Record<string, string>|null} [single]
 * @param {Record<string, string[]>|null} [multi]
 */
function mergeQueryParams (single, multi) {
  if (!single && !multi) { return }
  // Define own properties so query keys such as __proto__ remain data for the WAF.
  const result = {}
  if (multi) {
    for (const [key, values] of Object.entries(multi)) {
      if (values && values.length > 0) {
        Object.defineProperty(result, key, {
          value: values.length === 1 ? values[0] : values,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
    }
  } else if (single) {
    for (const [key, value] of Object.entries(single)) {
      if (value !== undefined && value !== null) {
        Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true })
      }
    }
  }
  // eslint-disable-next-line no-restricted-syntax -- Preserve own-key emptiness and the plain-object result.
  return Object.keys(result).length > 0 ? result : undefined
}
/**
 * @param {string|null|undefined} body
 * @param {boolean} isBase64Encoded
 */
function decodeBody (body, isBase64Encoded) {
  if (body === undefined || body === null) { return }
  let decoded = body
  if (isBase64Encoded) {
    if (body.length > MAX_BASE64_BODY_LENGTH) { return }
    try {
      const buffer = Buffer.from(body, 'base64')
      if (buffer.length > MAX_REQUEST_BODY_BYTES) { return }
      decoded = buffer.toString('utf8')
    } catch {
      return body
    }
  }
  if (typeof decoded === 'string' &&
    (exceedsUtf8ByteLimit(decoded, MAX_REQUEST_BODY_BYTES) || exceedsJsonDepth(decoded))) { return }
  try {
    return JSON.parse(decoded)
  } catch {
    return decoded
  }
}

/** @param {string} body */
function exceedsJsonDepth (body) {
  let depth = 0
  let inString = false
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i)
    if (inString) {
      if (code === 92) {
        i++ // Skip an escaped character, including quotes and backslashes.
      } else if (code === 34) {
        inString = false
      }
    } else if (code === 34) {
      inString = true
    } else if (code === 91 || code === 123) {
      if (++depth > MAX_JSON_DEPTH) { return true }
    } else if (code === 93 || code === 125) {
      depth--
    }
  }
  return false
}

module.exports = { extractHTTPDataFromEvent }
