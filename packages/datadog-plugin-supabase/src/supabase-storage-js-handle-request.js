'use strict'

const StoragePlugin = require('../../dd-trace/src/plugins/storage')
const {
  HTTP_RESPONSE_STATUS_CODE,
  INSTRUMENTATION_HTTP_RESOURCE,
  otelHttpResourceName,
  setOtelClientUrlTags,
  setOtelRequestMethod,
} = require('../../dd-trace/src/plugins/util/http-otel-semantics')
const {
  buildClientHttpUrl,
  extractPathFromUrl,
  getQsObfuscator,
} = require('../../dd-trace/src/plugins/util/url')
const { stripQueryAndFragment } = require('../../dd-trace/src/util')
const getHostAndPort = require('./url')

/**
 * @typedef {{
 *   arguments: { [index: number]: unknown, length: number, 1: string, 2: string | URL },
 *   currentStore?: { span: import('../../..').Span },
 *   result?: unknown,
 *   error?: Error & { status?: number }
 * }} StorageContext
 */

const storageRoutes = [
  'object/upload/sign',
  'object/list-v2',
  'object/list',
  'object/sign',
  'object/info',
  'object/copy',
  'object/move',
  'render/image',
  'bucket',
  'object',
  'cdn',
]

/**
 * Returns a low-cardinality storage route for a request URL.
 *
 * @param {string|URL} url Request URL.
 */
function getStorageRoute (url) {
  const path = extractPathFromUrl(stripQueryAndFragment(String(url)))
  const marker = '/storage/v1/'
  const markerIndex = path.indexOf(marker)
  const storagePath = markerIndex === -1 ? path.replace(/^\/+/, '') : path.slice(markerIndex + marker.length)

  for (const route of storageRoutes) {
    if (storagePath === route || storagePath.startsWith(`${route}/`)) return route
  }

  return 'storage'
}

class SupabaseStorageHandleRequestPlugin extends StoragePlugin {
  static id = 'supabase'
  static prefix = 'tracing:orchestrion:@supabase/storage-js:handleRequest'

  configure (config) {
    if (typeof config === 'boolean') return super.configure(config)
    return super.configure({
      ...config,
      queryStringObfuscation: config.DD_TRACE_OTEL_SEMANTICS_ENABLED && getQsObfuscator(config),
    })
  }

  /** @param {StorageContext} ctx */
  bindStart (ctx) {
    const method = String(ctx.arguments?.[1] || 'GET').toUpperCase()
    const url = ctx.arguments?.[2]
    const rawUrl = String(url)
    const otelSemantics = this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED
    const resource = otelSemantics ? otelHttpResourceName(method) : `${method} ${getStorageRoute(url)}`
    const meta = {
      component: 'supabase',
      'span.kind': 'client',
    }
    if (otelSemantics) {
      meta[INSTRUMENTATION_HTTP_RESOURCE] = resource
      setOtelRequestMethod(meta, method)
      setOtelClientUrlTags(meta, {
        url: buildClientHttpUrl(this.config, '', rawUrl, rawUrl),
        ...getHostAndPort(url),
      })
    } else {
      meta['http.method'] = method
      meta['http.url'] = stripQueryAndFragment(rawUrl)
      meta['out.host'] = getHostAndPort(url).hostname
    }

    this.startSpan('supabase.storage.request', {
      service: { name: this.tracer._service },
      type: 'storage',
      resource,
      meta,
    }, ctx)

    return ctx.currentStore
  }

  /** @param {StorageContext} ctx */
  error (ctx) {
    const status = ctx.error?.status
    if (status) {
      ctx.currentStore?.span.setTag(
        this.config.DD_TRACE_OTEL_SEMANTICS_ENABLED ? HTTP_RESPONSE_STATUS_CODE : 'http.status_code',
        status
      )
    }
    super.error(ctx)
  }

  /** @param {StorageContext} ctx */
  asyncEnd (ctx) {
    this.finish(ctx)
  }

  /** @param {StorageContext} ctx */
  finish (ctx) {
    if (!ctx.hasOwnProperty('result') && !ctx.hasOwnProperty('error')) return
    super.finish(ctx)
  }
}

module.exports = SupabaseStorageHandleRequestPlugin
