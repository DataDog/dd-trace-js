'use strict'

const { extractPathFromUrl, obfuscateQs } = require('./url')

// OpenTelemetry HTTP semantic-convention attribute names, emitted in place of
// the Datadog ones when `DD_TRACE_OTEL_SEMANTICS_ENABLED` is set.
// See https://opentelemetry.io/docs/specs/semconv/http/http-spans/
const HTTP_REQUEST_METHOD = 'http.request.method'
const HTTP_RESPONSE_STATUS_CODE = 'http.response.status_code'
const URL_FULL = 'url.full'
const URL_PATH = 'url.path'
const URL_SCHEME = 'url.scheme'
const URL_QUERY = 'url.query'
const SERVER_ADDRESS = 'server.address'
const SERVER_PORT = 'server.port'
const USER_AGENT_ORIGINAL = 'user_agent.original'
const CLIENT_ADDRESS = 'client.address'
const NETWORK_PEER_ADDRESS = 'network.peer.address'
const HTTP_REQUEST_METHOD_ORIGINAL = 'http.request.method_original'
const INSTRUMENTATION_HTTP_RESOURCE = '_dd.otel.instrumentation_http_resource'
const HTTP_STATUS_ERROR = '_dd.otel.status_error'

// Known HTTP methods (RFC 9110 + PATCH RFC 5789 + QUERY httpbis draft). A verb
// outside this set is reported as `_OTHER` with the raw value preserved on
// `http.request.method_original`, per the OTel HTTP semantic conventions.
const KNOWN_METHODS = new Set([
  'CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'QUERY', 'TRACE',
])

/**
 * The OTel HTTP span name: `{method} {target}`, or the bare method with no target. An unknown
 * verb uses the literal `HTTP`, never the URL path.
 *
 * @param {string} method
 * @param {string} [route]
 */
function otelHttpResourceName (method, route) {
  const normalizedMethod = KNOWN_METHODS.has(method) ? method : 'HTTP'
  if (typeof route === 'string' && route.length > 0) return `${normalizedMethod} ${route}`
  return normalizedMethod
}

/**
 * Record the generated resource so later passes do not overwrite an application change.
 *
 * @param {import('../../opentracing/span')} span
 * @param {string} resource
 */
function setInstrumentationHttpResource (span, resource) {
  span.context().setTag(INSTRUMENTATION_HTTP_RESOURCE, resource)
  span.setTag('resource.name', resource)
}

// Datadog HTTP meta keys replaced by OTel names — omitted when rebuilding meta.
// `http.endpoint` stays: it has no OTel equivalent and ASM plus endpoint aggregation read it.
const DD_HTTP_META_KEYS = new Set([
  'http.method', 'http.status_code', 'http.useragent', 'http.client_ip', 'http.url', 'out.host',
  INSTRUMENTATION_HTTP_RESOURCE, HTTP_STATUS_ERROR,
])
const NETWORK_DESTINATION_PORT = 'network.destination.port'

/**
 * Treat a resource that differs from the recorded instrumentation value as application-owned.
 *
 * @param {string | undefined} currentResource
 * @param {string | undefined} instrumentationResource
 */
function isInstrumentationOwnedResource (currentResource, instrumentationResource) {
  return !currentResource || currentResource === instrumentationResource
}

// IPv6 literals arrive bracketed (URL.hostname / out.host = `[::1]`); OTel
// `server.address` is the bare address.
function stripIpv6Brackets (host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * @typedef {object} ServerUrlParts
 * @property {string} [scheme] value for `url.scheme`
 * @property {string} [address] value for `server.address`
 * @property {number} [port] value for `server.port`
 * @property {string} path value for `url.path`
 * @property {string} [query] value for `url.query` (omitted when empty)
 */

/**
 * Decompose an already-obfuscated server request URL into OpenTelemetry `url.*` / `server.*` parts.
 *
 * @param {string} url full request URL (`scheme://host[:port]/path?query`)
 * @returns {ServerUrlParts}
 */
function decomposeServerUrl (url) {
  let scheme
  let address
  let port
  let path

  try {
    const parsed = new URL(url)
    scheme = parsed.protocol.length > 1 ? parsed.protocol.slice(0, -1) : undefined
    // `extractURL` builds `http://undefined/...` when the Host header is absent; skip that.
    const hostname = parsed.hostname
    if (hostname && hostname !== 'undefined') {
      address = stripIpv6Brackets(hostname)
      port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPortForUrl(url)
      if (port === 0) port = undefined
    }
    path = parsed.pathname || '/'
  } catch {
    // Malformed or relative URL: fall back to a best-effort path only.
    path = extractPathFromUrl(url)
  }

  let query
  const queryIndex = url.indexOf('?')
  if (queryIndex !== -1) {
    const rawQuery = url.slice(queryIndex + 1)
    if (rawQuery) query = rawQuery
  }

  return { scheme, address, port, path, query }
}

const ERROR_TYPE = 'error.type'

// OTel attributes that a server span derives from `http.url` at span start. A client span records
// the destination separately (`server.address`, `server.port`), so only `url.full` is derived there.
const SERVER_URL_DERIVED_META_KEYS = new Set([URL_PATH, URL_QUERY, URL_SCHEME, SERVER_ADDRESS])

function toHttpScheme (scheme) {
  if (scheme === 'ws') return 'http'
  if (scheme === 'wss') return 'https'
  return scheme
}

/**
 * Redact any userinfo embedded in a URL's authority, since `url.full` must not
 * leak credentials. Any userinfo becomes `REDACTED:REDACTED@host`, matching OpenTelemetry HTTP
 * instrumentation. Returns the URL unchanged when no userinfo is present.
 *
 * @param {string} url
 */
function redactUrlCredentials (url) {
  const schemeEnd = url.indexOf('://')
  if (schemeEnd === -1) return url
  const authorityStart = schemeEnd + 3

  let authorityEnd = url.length
  for (let i = authorityStart; i < url.length; i++) {
    const char = url[i]
    if (char === '/' || char === '?' || char === '#') {
      authorityEnd = i
      break
    }
  }

  // userinfo runs to the LAST '@' in the authority (WHATWG); using the first
  // '@' would leak the remainder, e.g. `user:p@ss@host`.
  const at = url.lastIndexOf('@', authorityEnd - 1)
  if (at < authorityStart) return url

  return url.slice(0, authorityStart) + 'REDACTED:REDACTED' + url.slice(at)
}

/**
 * Return the required client `server.port` when the URL omits its default port.
 *
 * @param {string} [url]
 */
function defaultPortForUrl (url) {
  if (url === undefined) return
  if (url.startsWith('https:') || url.startsWith('wss:')) return 443
  if (url.startsWith('http:') || url.startsWith('ws:')) return 80
}

/**
 * Record `http.request.method`, plus `http.request.method_original` when the verb is not a known
 * HTTP method (the value becomes `_OTHER`), as the OTel HTTP semantic conventions require.
 *
 * @param {Record<string, unknown>} tags
 * @param {string} method
 */
function setOtelRequestMethod (tags, method) {
  if (KNOWN_METHODS.has(method)) {
    tags[HTTP_REQUEST_METHOD] = method
  } else {
    tags[HTTP_REQUEST_METHOD] = '_OTHER'
    tags[HTTP_REQUEST_METHOD_ORIGINAL] = method
  }
}

/**
 * Split a `Host` header (or `:authority`) value into `server.address` and `server.port`
 * without parsing a URL. Returns an empty object when the host is missing.
 *
 * @param {string | undefined} host
 * @param {string | undefined} scheme
 * @returns {{ address?: string, port?: number }}
 */
function splitHost (host, scheme) {
  if (typeof host !== 'string' || host === '' || host === 'undefined') return {}

  let address = host
  let rawPort
  if (host.charCodeAt(0) === 91 /* [ */) {
    const close = host.indexOf(']')
    if (close === -1) return {}
    address = host.slice(1, close)
    if (host.charCodeAt(close + 1) === 58 /* : */) rawPort = host.slice(close + 2)
  } else {
    const colon = host.lastIndexOf(':')
    if (colon !== -1) {
      address = host.slice(0, colon)
      rawPort = host.slice(colon + 1)
    }
  }
  if (address === '') return {}

  let port
  if (rawPort) {
    port = Number.parseInt(rawPort, 10)
    if (!Number.isFinite(port)) port = undefined
  } else {
    port = defaultPortForUrl(`${scheme}:`)
  }
  // Port 0 is not a usable server port; leave `server.port` unset.
  if (port === 0) port = undefined
  return { address, port }
}

/**
 * Record `url.path`, `url.query`, `url.scheme`, `server.address` and `server.port` for a server
 * request from data that is already at hand. Never parses a URL, so it is cheap enough for the
 * request hot path. The target's query must already be obfuscated.
 *
 * @param {Record<string, unknown>} tags
 * @param {{ scheme?: string, host?: string, target: string }} parts `target` is the request target
 *   (`req.originalUrl || req.url`).
 */
function setOtelServerUrlTags (tags, { scheme, host, target }) {
  const queryIndex = target.indexOf('?')
  const path = queryIndex === -1 ? target : target.slice(0, queryIndex)
  tags[URL_PATH] = path || '/'
  if (queryIndex !== -1 && queryIndex < target.length - 1) tags[URL_QUERY] = target.slice(queryIndex + 1)

  if (scheme !== undefined) tags[URL_SCHEME] = toHttpScheme(scheme)

  const { address, port } = splitHost(host, scheme)
  if (address !== undefined) tags[SERVER_ADDRESS] = address
  if (port !== undefined) tags[SERVER_PORT] = port
}

const HTTP2_HEADER_AUTHORITY = ':authority'
const HTTP2_HEADER_PATH = ':path'
const HTTP2_HEADER_SCHEME = ':scheme'

/**
 * Record the URL attributes of an incoming HTTP/1 or HTTP/2 server request (see
 * {@link setOtelServerUrlTags}). HTTP/2 requests carry the parts in pseudo-headers; HTTP/1 requests
 * in the socket, the `Host` header and the request target. The query is obfuscated per `config`.
 *
 * @param {Record<string, unknown>} tags
 * @param {object} config Plugin config holding the query string obfuscation settings.
 * @param {import('http').IncomingMessage | import('http2').Http2ServerRequest} req
 */
function setOtelServerRequestUrlTags (tags, config, req) {
  const headers = req.headers
  // `req.stream` only exists on HTTP/2 compatibility requests.
  if (/** @type {import('http2').Http2ServerRequest} */ (req).stream) {
    setOtelServerUrlTags(tags, {
      scheme: headers[HTTP2_HEADER_SCHEME],
      host: headers[HTTP2_HEADER_AUTHORITY],
      target: obfuscateQs(config, headers[HTTP2_HEADER_PATH] ?? ''),
    })
  } else {
    const httpReq = /** @type {import('http').IncomingMessage & { originalUrl?: string }} */ (req)
    setOtelServerUrlTags(tags, {
      scheme: httpReq.socket?.encrypted ? 'https' : 'http',
      host: headers.host,
      target: obfuscateQs(config, httpReq.originalUrl || httpReq.url || ''),
    })
  }
}

/**
 * Record `url.full` (credentials redacted), `server.address` and `server.port` for a client
 * request. `server.port` falls back to the scheme default when the request names no port.
 *
 * @param {Record<string, unknown>} tags
 * @param {{ url: string, hostname?: string, port?: number | string }} parts
 */
function setOtelClientUrlTags (tags, { url, hostname, port }) {
  tags[URL_FULL] = redactUrlCredentials(url)
  if (hostname !== undefined) tags[SERVER_ADDRESS] = stripIpv6Brackets(hostname)
  let serverPort = typeof port === 'string' ? Number.parseInt(port, 10) : port
  if (serverPort === undefined || !Number.isFinite(serverPort)) serverPort = defaultPortForUrl(url)
  if (serverPort !== undefined) tags[SERVER_PORT] = serverPort
}

/**
 * @typedef {object} FormattedHttpSpan
 * @property {Record<string, string>} meta
 * @property {Record<string, number>} metrics
 * @property {number} error
 */

/**
 * Normalize a formatted span's HTTP tags to OpenTelemetry HTTP semantic-convention names, in
 * place. Called at serialization time (from `span_format`) when `DD_TRACE_OTEL_SEMANTICS_ENABLED`
 * is set. No-op for non-HTTP spans.
 *
 * Integrations that record OTel names when they create the span pass through unchanged. This
 * is also a fallback for spans that still carry Datadog names (integrations not yet migrated,
 * manual spans, hooks): a Datadog key, when present, is converted and wins over a captured
 * OTel value.
 *
 * @param {FormattedHttpSpan} formattedSpan
 */
function applyHttpOtelSemantics (formattedSpan) {
  const meta = formattedSpan.meta
  const metrics = formattedSpan.metrics
  const method = meta['http.method']
  const url = meta['http.url']
  const otelMethod = meta[HTTP_REQUEST_METHOD]
  // Hooks can remove the method and URL; the resource marker still identifies HTTP spans whose
  // remaining tags need renaming.
  if (
    method === undefined && url === undefined && otelMethod === undefined &&
    meta[INSTRUMENTATION_HTTP_RESOURCE] === undefined
  ) {
    // Rebuild to remove an orphaned internal marker without demoting `meta` to V8 dictionary mode.
    if (Object.hasOwn(meta, HTTP_STATUS_ERROR)) {
      const cleanMeta = {}
      for (const key of Object.keys(meta)) {
        if (key !== HTTP_STATUS_ERROR) cleanMeta[key] = meta[key]
      }
      formattedSpan.meta = cleanMeta
    }
    return
  }

  // Rebuild meta/metrics as fresh objects that omit the renamed Datadog HTTP
  // keys. Deleting them in place demotes the formatted span to V8 dictionary
  // mode (~40% slower than this rebuild, measured); a fresh object keeps fast
  // properties and can't leak a renamed key as `undefined` on the OTLP path.
  // A Datadog key wins over the OTel value recorded at span start: when a hook sets `http.url` or
  // `http.method`, the OTel attributes derived from them are recomputed below, so the recorded ones
  // would be stale (for example a query the hook removed).
  const kind = meta['span.kind']
  const isServer = kind === 'server'
  const newMeta = {}
  for (const key of Object.keys(meta)) {
    if (DD_HTTP_META_KEYS.has(key)) continue
    if (url !== undefined && (isServer ? SERVER_URL_DERIVED_META_KEYS.has(key) : key === URL_FULL)) continue
    if (method !== undefined && key === HTTP_REQUEST_METHOD_ORIGINAL) continue
    newMeta[key] = meta[key]
  }

  const newMetrics = {}
  for (const key of Object.keys(metrics)) {
    if (key === NETWORK_DESTINATION_PORT || (url !== undefined && isServer && key === SERVER_PORT)) continue
    newMetrics[key] = metrics[key]
  }

  if (method !== undefined) setOtelRequestMethod(newMeta, method)
  // An already-recorded OTel method is `_OTHER` for unknown verbs and names the span `HTTP`.
  const resourceMethod = method ?? otelMethod
  // Comparing against the recorded value keeps a manual resource shaped like "GET /custom".
  if (
    resourceMethod !== undefined &&
    isInstrumentationOwnedResource(formattedSpan.resource, meta[INSTRUMENTATION_HTTP_RESOURCE])
  ) {
    formattedSpan.resource = otelHttpResourceName(resourceMethod, kind === 'server' ? meta['http.route'] : undefined)
  }

  let status = meta['http.status_code']
  let statusCode
  if (status === undefined) {
    // Recorded under the OTel name when the span was created; the tag bag stores it as a metric.
    const recorded = metrics[HTTP_RESPONSE_STATUS_CODE]
    if (recorded !== undefined) {
      statusCode = recorded
      status = String(recorded)
    }
  } else {
    statusCode = Number.parseInt(status, 10)
    if (Number.isFinite(statusCode)) newMetrics[HTTP_RESPONSE_STATUS_CODE] = statusCode
  }

  const userAgent = meta['http.useragent']
  if (userAgent !== undefined) newMeta[USER_AGENT_ORIGINAL] = userAgent

  const clientIp = meta['http.client_ip']
  if (clientIp !== undefined) newMeta[CLIENT_ADDRESS] = clientIp

  if (kind === 'server') {
    if (url !== undefined) {
      // The query in `http.url` is already obfuscated per config, so it is preserved.
      const { scheme, address, port, path, query } = decomposeServerUrl(url)
      if (path !== undefined) newMeta[URL_PATH] = path
      if (scheme !== undefined) newMeta[URL_SCHEME] = toHttpScheme(scheme)
      if (query !== undefined) newMeta[URL_QUERY] = query
      if (address !== undefined) newMeta[SERVER_ADDRESS] = address
      if (port !== undefined) newMetrics[SERVER_PORT] = port
    }
  } else {
    if (url !== undefined) {
      newMeta[URL_FULL] = redactUrlCredentials(url)
    }
    const outHost = meta['out.host']
    if (outHost !== undefined) newMeta[SERVER_ADDRESS] = stripIpv6Brackets(outHost)
    const clientPort = metrics[NETWORK_DESTINATION_PORT]
    if (clientPort === undefined) {
      // server.port is required for client spans; keep a recorded one, else fall back to the scheme default.
      const defaultPort = newMetrics[SERVER_PORT] === undefined ? defaultPortForUrl(url) : undefined
      if (defaultPort !== undefined) newMetrics[SERVER_PORT] = defaultPort
    } else {
      newMetrics[SERVER_PORT] = clientPort
    }
  }

  // Configured validators, not a fixed status range, decide whether status caused the error.
  // Match the recorded status so a hook replacement is not blamed, and keep exception-derived types.
  const statusCausedError = status !== undefined && meta[HTTP_STATUS_ERROR] === status
  if (formattedSpan.error && newMeta[ERROR_TYPE] === undefined && statusCausedError && Number.isFinite(statusCode)) {
    newMeta[ERROR_TYPE] = status
  }

  formattedSpan.meta = newMeta
  formattedSpan.metrics = newMetrics
}

module.exports = {
  HTTP_STATUS_ERROR,
  INSTRUMENTATION_HTTP_RESOURCE,
  NETWORK_PEER_ADDRESS, // imported by web.js (set from req.socket, not at serialization)
  HTTP_REQUEST_METHOD,
  HTTP_RESPONSE_STATUS_CODE,
  URL_FULL,
  URL_PATH,
  URL_SCHEME,
  URL_QUERY,
  SERVER_ADDRESS,
  SERVER_PORT,
  USER_AGENT_ORIGINAL,
  CLIENT_ADDRESS,
  HTTP_REQUEST_METHOD_ORIGINAL,
  isInstrumentationOwnedResource,
  otelHttpResourceName,
  setInstrumentationHttpResource,
  setOtelRequestMethod,
  setOtelServerUrlTags,
  setOtelServerRequestUrlTags,
  setOtelClientUrlTags,
  applyHttpOtelSemantics,
}
