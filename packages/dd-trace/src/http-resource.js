'use strict'

const { HTTP_ROUTE } = require('../../../ext/tags')

/** @typedef {import('./opentracing/span_context')} DatadogSpanContext */
/**
 * @typedef {{
 *   req: { method: string },
 *   paths: Array<string | false | undefined>,
 *   samplingRouteContext?: WeakRef<object>
 * }} HttpResourceSource
 */

/** @type {WeakMap<DatadogSpanContext, WeakRef<HttpResourceSource>>} */
const samplingSources = new WeakMap()

/**
 * @param {string} method
 * @param {string | false | null} [route]
 */
function httpResourceName (method, route) {
  return route ? `${method} ${route}` : method
}

/** @param {Array<string | false | undefined>} paths */
function joinRoute (paths) {
  return paths.length > 1 ? paths.join('') : paths[0]
}

/** @param {DatadogSpanContext} context */
function getSamplingResource (context) {
  const source = samplingSources.get(context)?.deref()
  if (!source?.samplingRouteContext) return

  let route
  if (context.hasTag(HTTP_ROUTE)) {
    route = context.getTag(HTTP_ROUTE)
  } else {
    const routeContext = source.samplingRouteContext.deref()
    if (routeContext && 'routePath' in routeContext) {
      // Legacy Koa routing can set the finish-time route from inside the handler.
      route = Object.getOwnPropertyDescriptor(routeContext, 'routePath')?.value
      if (typeof route !== 'string') return
    }
    route ||= joinRoute(source.paths)
  }
  return httpResourceName(source.req.method, route)
}

/**
 * @param {DatadogSpanContext} context
 * @param {HttpResourceSource} source
 */
function trackSamplingContext (context, source) {
  if (!samplingSources.has(context)) {
    samplingSources.set(context, new WeakRef(source))
  }
}

module.exports = { getSamplingResource, httpResourceName, joinRoute, trackSamplingContext }
