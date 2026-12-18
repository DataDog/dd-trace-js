'use strict'

const { HTTP_ROUTE } = require('../../../ext/tags')

/** @typedef {import('./opentracing/span_context')} DatadogSpanContext */
/** @typedef {{ req: { method: string } }} RouteContext */
/** @typedef {(context: RouteContext, route: string) => string | undefined} RouteReader */
/** @typedef {{ context: WeakRef<RouteContext>, route: string, readRoute: RouteReader }} HttpResourceSource */

/** @type {WeakMap<DatadogSpanContext, HttpResourceSource>} */
const samplingSources = new WeakMap()

/**
 * @param {DatadogSpanContext} context
 * @param {RouteContext} routeContext
 * @param {string} route
 * @param {RouteReader} readRoute
 */
function trackPendingResource (context, routeContext, route, readRoute) {
  const source = samplingSources.get(context)
  if (source?.context.deref() === routeContext) {
    source.route = route
    source.readRoute = readRoute
  } else {
    samplingSources.set(context, { context: new WeakRef(routeContext), route, readRoute })
  }
}

/** @param {DatadogSpanContext} context */
function clearPendingResource (context) {
  samplingSources.delete(context)
}

/** @param {DatadogSpanContext} context */
function getSpanResource (context) {
  return context.getTag('resource') || context.getTag('resource.name')
}

/** @param {DatadogSpanContext} context */
function getPendingResource (context) {
  const source = samplingSources.get(context)
  const routeContext = source?.context.deref()
  if (!routeContext || getSpanResource(context) !== undefined) return

  const route = context.hasTag(HTTP_ROUTE) ? context.getTag(HTTP_ROUTE) : source.readRoute(routeContext, source.route)
  if (typeof route === 'string' && route) return httpResourceName(routeContext.req.method, route)
}

/**
 * @param {string} method
 * @param {string | false | null} [route]
 */
function httpResourceName (method, route) {
  return route ? `${method} ${route}` : method
}

module.exports = {
  clearPendingResource,
  getPendingResource,
  getSpanResource,
  httpResourceName,
  trackPendingResource,
}
