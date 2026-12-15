'use strict'

const dc = require('dc-polyfill')

const log = require('../../../dd-trace/src/log')
const { isAPIGatewayEventV2, isLambdaUrlEvent } = require('../event-type-guards')
const { extractHTTPDataFromEvent } = require('./event-data-extractor')
const { normalizeHeaders } = require('./headers')

/**
 * @typedef {object} ResponseContext
 * @property {import('../../../dd-trace/src/opentracing/span')|undefined} span
 * @property {Record<string, unknown>} event
 * @property {unknown} result
 * @property {string|undefined} statusCode
 * @property {boolean} responseStream
 */
const startInvocationChannel = dc.channel('datadog:lambda:start-invocation')
const endInvocationChannel = dc.channel('datadog:lambda:end-invocation')
/**
 * @param {unknown} event
 * @param {import("../../../dd-trace/src/opentracing/span")|undefined} span
 */
function processAppsecRequest (event, span) {
  if (!span || !startInvocationChannel.hasSubscribers) { return }
  let httpData
  try {
    httpData = extractHTTPDataFromEvent(event)
  } catch (error) {
    log.warn('[ASM] Unable to extract Lambda request data; skipping AppSec inspection', error)
    return
  }
  if (!httpData) {
    span.setTag('_dd.appsec.unsupported_event_type', 1)
    return
  }
  startInvocationChannel.publish({
    span,
    headers: httpData.headers,
    method: httpData.method,
    path: httpData.path,
    query: httpData.query,
    body: httpData.body,
    isBase64Encoded: httpData.isBase64Encoded,
    clientIp: httpData.clientIp,
    pathParams: httpData.pathParams,
    cookies: httpData.cookies,
    route: httpData.route,
  })
}
/**
 * @param {ResponseContext} context
 */
function processAppsecResponse ({ span, event, result, statusCode, responseStream }) {
  if (!span || !endInvocationChannel.hasSubscribers) { return }
  let responseData
  try {
    responseData = extractResponseData(result, event, responseStream)
  } catch {
    log.debug('appsec failed to read the response, publishing the status alone')
    responseData = noResponseData()
  }
  endInvocationChannel.publish({ span, statusCode, ...responseData })
}
/**
 * @param {unknown} result
 * @param {Record<string, unknown>} event
 * @param {boolean} responseStream
 */
function extractResponseData (result, event, responseStream) {
  // Streaming functions write the real status, headers and body to responseStream, so nothing
  // about the response can be derived from the returned value.
  if (responseStream) { return noResponseData() }
  if (carriesStatusCode(result)) {
    // AWS may reject this envelope or infer a body from it; neither outcome is knowable here.
    if (!isServableStatusCode(result.statusCode)) { return noResponseData() }
    return {
      responseHeaders: normalizeResponseHeaders(result),
      responseBody: result.body ?? undefined,
      isBase64Encoded: !!result.isBase64Encoded,
    }
  }
  // The client is answered by the integration error AWS builds, which is not this result.
  // Nothing was returned, so there is no result for the trigger to serve as a JSON body.
  if (!supportsInferredResponse(event) || result === undefined || result === null) { return noResponseData() }
  return {
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: result,
    isBase64Encoded: false,
  }
}
/**
 * @param {unknown} event
 */
function supportsInferredResponse (event) {
  if (!event || typeof event !== 'object') { return false }
  return isLambdaUrlEvent(event) || isAPIGatewayEventV2(event)
}
function noResponseData () {
  return { responseHeaders: undefined, responseBody: undefined, isBase64Encoded: false }
}
/**
 * @param {unknown} result
 */
function carriesStatusCode (result) {
  return typeof result === 'object' && result !== null && result.statusCode !== undefined
}
/**
 * @param {unknown} statusCode
 */
function isServableStatusCode (statusCode) {
  if (typeof statusCode !== 'number' && typeof statusCode !== 'string') { return false }
  if (typeof statusCode === 'string' && !/^\d{3}$/.test(statusCode)) { return false }
  const code = Number(statusCode)
  return Number.isInteger(code) && code >= 100 && code <= 599
}
/**
 * @param {Record<string, unknown>} result
 */
function normalizeResponseHeaders (result) {
  const headers = result.headers
  const multiValueHeaders = result.multiValueHeaders
  if (!headers && !multiValueHeaders) { return }
  return normalizeHeaders(headers, multiValueHeaders)
}

module.exports = { processAppsecRequest, processAppsecResponse }
