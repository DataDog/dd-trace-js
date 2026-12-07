'use strict'

const { HTTP_ROUTE } = require('../../../ext/tags')

/** @typedef {import('./opentracing/span_context')} DatadogSpanContext */
/**
 * @typedef {{
 *   req: { method: string },
 *   paths: Array<string | false | undefined>,
 *   samplingRouteSelected?: boolean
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
  if (!source?.samplingRouteSelected) return

  const route = context.hasTag(HTTP_ROUTE) ? context.getTag(HTTP_ROUTE) : joinRoute(source.paths)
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
