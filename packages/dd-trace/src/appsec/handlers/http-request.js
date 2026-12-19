'use strict'

const { HTTP_CLIENT_IP } = require('../../../../../ext/tags')
const { CLIENT_ADDRESS } = require('../../plugins/util/http-otel-semantics')
const log = require('../../log')
const web = require('../../plugins/util/web')
const { extractIp } = require('../../plugins/util/ip_extractor')
const { isEmpty } = require('../../util')
const addresses = require('../addresses')
const apiSecurity = require('../api_security')
const { normalizeRoute } = require('../api_security/normalized-route')
const { handleResults } = require('../blocking')
const Reporter = require('../reporter')
const { getActiveRequest } = require('../store')
const waf = require('../waf')
const { storedResponseHeaders, copyHeadersOmitting } = require('./http-shared')

const analyzedBodies = new WeakSet()
const analyzedCookies = new WeakSet()
const storedBodies = new WeakMap()

let config

/**
 * @param {import('../../config/config-base')|undefined} _config
 */
function setConfig (_config) {
  config = _config
}

function onRequestBodyParsed ({ req, res, body, abortController }) {
  if (body === undefined || body === null) return

  if (!req) {
    req = getActiveRequest()
    res ??= web.getContext(req)?.res
  }

  const rootSpan = web.root(req)
  if (!rootSpan) return

  if (!req.body) {
    // do not store body if it is in req.body
    storedBodies.set(req, body)
  }

  if (typeof body === 'object') {
    if (isEmpty(body)) return
    analyzedBodies.add(body)
  }

  const results = waf.run({
    [addresses.HTTP_INCOMING_BODY]: body,
  }, req)

  handleResults(results?.actions, req, res, rootSpan, abortController)
}

function onRequestCookieParser ({ req, res, abortController, cookies }) {
  if (!cookies || typeof cookies !== 'object') return

  const rootSpan = web.root(req)
  if (!rootSpan || isEmpty(cookies)) return
  analyzedCookies.add(cookies)

  const results = waf.run({
    [addresses.HTTP_INCOMING_COOKIES]: cookies,
  }, req)

  handleResults(results?.actions, req, res, rootSpan, abortController)
}

function incomingHttpStartTranslator ({ req, res, abortController }) {
  const rootSpan = web.root(req)
  if (!rootSpan) return

  const clientIp = extractIp(config.tracing.DD_TRACE_CLIENT_IP_HEADER, req)

  rootSpan.addTags({
    '_dd.appsec.enabled': 1,
    '_dd.runtime_family': 'nodejs',
    [config.DD_TRACE_OTEL_SEMANTICS_ENABLED ? CLIENT_ADDRESS : HTTP_CLIENT_IP]: clientIp,
  })

  if (config.tracing.DD_TRACE_INFERRED_PROXY_SERVICES_ENABLED) {
    const context = web.getContext(req)
    if (context?.inferredProxySpan) {
      context.inferredProxySpan.setTag('_dd.appsec.enabled', 1)
    }
  }

  const requestData = {
    [addresses.HTTP_INCOMING_URL]: req.url,
    [addresses.HTTP_INCOMING_HEADERS]: copyHeadersOmitting(req.headers, 'cookie'),
    [addresses.HTTP_INCOMING_METHOD]: req.method,
  }

  if (clientIp) {
    requestData[addresses.HTTP_CLIENT_IP] = clientIp
  }

  const results = waf.run(requestData, req)

  handleResults(results?.actions, req, res, rootSpan, abortController)
}

function incomingHttpEndTranslator ({ req, res }) {
  try {
    const requestData = {}

    // we need to keep this to support other body parsers
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === 'object') {
        if (!isEmpty(req.body) && !analyzedBodies.has(req.body)) {
          requestData[addresses.HTTP_INCOMING_BODY] = req.body
        }
      } else {
        requestData[addresses.HTTP_INCOMING_BODY] = req.body
      }
    }

    // we need to keep this to support other cookie parsers
    if (
      req.cookies !== null &&
      typeof req.cookies === 'object' &&
      !isEmpty(req.cookies) &&
      !analyzedCookies.has(req.cookies)
    ) {
      requestData[addresses.HTTP_INCOMING_COOKIES] = req.cookies
    }

    // we need to keep this to support nextjs
    const query = req.query
    if (
      query !== null &&
      typeof query === 'object' &&
      !isEmpty(query)
    ) {
      requestData[addresses.HTTP_INCOMING_QUERY] = query
    }

    // This hook runs before span finish, so ensure route/endpoint tags are available before API Security sampling runs.
    web.setRouteOrEndpointTag(req)

    if (config.appsec.DD_API_SECURITY_ENABLED) {
      try {
        const normalized = normalizeRoute(req)
        if (normalized !== null) {
          web.root(req)?.setTag('_dd.appsec.normalized_route', normalized)
        }
      } catch (e) {
        log.debug('[ASM] Unable to compute normalized route: %s', e.message)
      }
    }

    const apiSecSamplingDecision = apiSecurity.sampleRequest(req, res, true)
    if (apiSecSamplingDecision === apiSecurity.SamplingDecision.SAMPLE) {
      requestData[addresses.WAF_CONTEXT_PROCESSOR] = { 'extract-schema': true }
    }

    let wafResult
    if (!isEmpty(requestData)) {
      wafResult = waf.run(requestData, req)
    }

    apiSecurity.reportRequest(req, apiSecSamplingDecision, wafResult)
  } finally {
    waf.disposeContext(req)
  }

  const storedHeaders = storedResponseHeaders.get(req) || {}

  const body = req.body || storedBodies.get(req)
  Reporter.finishRequest(req, res, storedHeaders, body)

  if (storedHeaders) {
    storedResponseHeaders.delete(req)
  }
  storedBodies.delete(req)
}

function onRequestQueryParsed ({ req, res, query, abortController }) {
  if (!query || typeof query !== 'object') return

  if (!req) {
    req = getActiveRequest()
  }

  const rootSpan = web.root(req)
  if (!rootSpan || isEmpty(query)) return

  const results = waf.run({
    [addresses.HTTP_INCOMING_QUERY]: query,
  }, req)

  handleResults(results?.actions, req, res, rootSpan, abortController)
}

function onRequestProcessParams ({ req, res, abortController, params }) {
  const rootSpan = web.root(req)
  if (!rootSpan || !params || typeof params !== 'object' || isEmpty(params)) return

  const results = waf.run({
    [addresses.HTTP_INCOMING_PARAMS]: params,
  }, req)

  handleResults(results?.actions, req, res, rootSpan, abortController)
}

module.exports = {
  setConfig,
  onRequestBodyParsed,
  onRequestCookieParser,
  incomingHttpStartTranslator,
  incomingHttpEndTranslator,
  onRequestQueryParsed,
  onRequestProcessParams,
}
