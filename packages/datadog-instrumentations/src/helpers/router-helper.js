'use strict'

const shimmer = require('../../../datadog-shimmer')
const { channel } = require('./instrument')

const routerMountPaths = new WeakMap() // to track mount paths for router instances
const layerMeta = new WeakMap() // per-layer middleware dispatch metadata (resolved name + route matchers)
const appMountedRouters = new WeakSet() // to track routers mounted via app.use()
const legacyMatchKey = 'datadog:router:legacyMatch'

/** @typedef {{ sensitive?: boolean, end: boolean, trailing: boolean }} RouteOptions */
/** @typedef {RegExp | { test: (path: string) => object | boolean }} CompiledRoute */
/** @typedef {(pattern: string, options: RouteOptions) => CompiledRoute} CompileRoute */

/**
 * @typedef {object} RouteMatcher
 * @property {string} [path]
 * @property {CompiledRoute} [regex]
 * @property {CompiledRoute} [rematch]
 */

/**
 * @typedef {Array<RouteMatcher> & {
 *   nativeRouteMatch?: boolean,
 *   legacyRouteMatch?: boolean,
 *   groups?: Array<string | RouteMatcher[] | undefined>,
 *   hasStarPath?: boolean,
 *   hasSlashPath?: boolean
 * }} LayerMatchers
 */

/**
 * @typedef {object} LayerMeta
 * @property {string} [name]
 * @property {string} [captureRoute]
 * @property {boolean} [needMultiMatch]
 * @property {LayerMatchers} [matchers]
 */

const METHODS = [...require('http').METHODS.map(v => v.toLowerCase()), 'all']

const routeAddedChannel = channel('apm:express:route:added')

/**
 * @typedef {{ stack?: Array<{ route?: unknown, handle?: ExpressRouter }> }} ExpressRouter
 */

/**
 * Joins two URL path segments into a single path
 *
 * @param {string} base - The base path
 * @param {string} path - The path to append
 * @returns {string|null} The joined path  or null if the combination would create an invalid route in Express
 */
function joinPath (base, path) {
  if (!base || base === '/') return path || '/'
  if (!path || path === '/') return base

  // Express does not normalize paths without leading slashes.
  // If either path doesn't start with '/', we should skip this combination.
  // Allow only empty string for path
  if (path !== '' && !path.startsWith('/')) return null
  if (!base.startsWith('/')) return null

  // Handle duplicate slashes when base ends with / and path starts with /
  if (base.endsWith('/') && path.startsWith('/')) {
    return base + path.slice(1)
  }

  return base + path
}

// Normalize route definitions coming from Express into a string representation
function normalizeRoutePath (path) {
  if (path == null) return null
  if (typeof path === 'string') return path
  if (path instanceof RegExp) return path.toString()

  return String(path)
}

// Recursively publish every route reachable from the router.
function collectRoutesFromRouter (router, prefix) {
  if (!router?.stack?.length) return

  for (const layer of router.stack) {
    if (layer.route) {
      // This layer has a direct route
      const route = layer.route

      const fullPaths = getRouteFullPaths(route, prefix)

      for (const fullPath of fullPaths) {
        if (route.methods) {
          for (const [method, enabled] of Object.entries(route.methods)) {
            if (!enabled) continue
            routeAddedChannel.publish({
              method: normalizeMethodName(method),
              path: fullPath,
            })
          }
        }
      }
    } else if (layer.handle?.stack?.length) {
      // This layer contains a nested router
      // Extract mount path from layer
      const mountPath = typeof layer.path === 'string'
        ? layer.path
        : getLayerMeta(layer)?.matchers?.[0]?.path || ''

      const nestedPrefix = joinPath(prefix, mountPath)
      if (nestedPrefix === null) continue

      // Set the mount path for the nested router
      setRouterMountPath(layer.handle, nestedPrefix)
      markAppMounted(layer.handle)
      // Recursively collect from nested routers
      collectRoutesFromRouter(layer.handle, nestedPrefix)
    }
  }
}

// Flatten any route definition into an array of normalized path strings.
function normalizeRoutePaths (path) {
  if (path == null) return []

  if (!Array.isArray(path)) {
    const normalized = normalizeRoutePath(path)
    return [normalized]
  }

  const paths = path.flat(Infinity)
  const result = []
  for (const _path of paths) {
    const normalized = normalizeRoutePath(_path)
    if (normalized !== null) {
      result.push(normalized)
    }
  }

  return result
}

function setRouterMountPath (router, mountPath) {
  if (!router || typeof mountPath !== 'string') return
  const existing = routerMountPaths.get(router)
  if (existing) {
    existing.add(mountPath)
  } else {
    routerMountPaths.set(router, new Set([mountPath]))
  }
}

function getRouterMountPaths (router) {
  const paths = routerMountPaths.get(router)
  if (!paths) return []
  return [...paths]
}

/**
 * @param {object} layer
 * @param {LayerMeta} meta
 */
function setLayerMeta (layer, meta) {
  layerMeta.set(layer, meta)
}

/**
 * @param {object} layer
 * @returns {LayerMeta | undefined}
 */
function getLayerMeta (layer) {
  return layerMeta.get(layer)
}

function normalizeMethodName (method) {
  return method === '_all' || method === 'all' ? '*' : method
}

function getRouteFullPaths (route, prefix) {
  if (!route) return []

  const routePaths = normalizeRoutePaths(route.path)
  const pathsToPublish = routePaths.length ? routePaths : ['']

  return pathsToPublish
    .map(routePath => joinPath(prefix, routePath))
    .filter(path => path !== null) // Filter out invalid path combinations
}

function markAppMounted (router) {
  if (router) appMountedRouters.add(router)
}

function isAppMounted (router) {
  return appMountedRouters.has(router)
}

/**
 * Normalise the optional mount argument provided to app.use()/router.use().
 * Express accepts strings, regex, arrays (possibly nested), or
 * no mount path at all; this helper returns the flattened set of paths along
 * with the index where actual middleware arguments start.
 *
 * @param {unknown} path First `use()` argument, which may be a mount path or already a middleware.
 */
function extractMountPaths (path) {
  const hasMount = typeof path === 'string' || path instanceof RegExp || Array.isArray(path)

  if (!hasMount) {
    return { mountPaths: ['/'], startIdx: 0 }
  }

  const paths = normalizeRoutePaths(path)
  return {
    mountPaths: paths.length ? paths : ['/'],
    startIdx: 1,
  }
}

/**
 * Detect cycle router graphs.
 *
 * @param {ExpressRouter | undefined} router
 * @param {Set<ExpressRouter>} [stack]
 */
function hasRouterCycle (router, stack = new Set()) {
  if (!router?.stack?.length) return false
  if (stack.has(router)) return true

  stack.add(router)

  for (const layer of router.stack) {
    if (!layer?.route && layer?.handle?.stack?.length) {
      const hasCycle = hasRouterCycle(layer.handle, stack)
      if (hasCycle) {
        return true
      }
    }
  }

  stack.delete(router)
  return false
}

function wrapRouteMethodsAndPublish (route, paths, publish) {
  if (!route || !paths.length) return

  const filteredPaths = paths.filter(Boolean)
  if (!filteredPaths.length) return

  const uniquePaths = new Set(filteredPaths)

  for (const method of METHODS) {
    if (typeof route[method] !== 'function') continue

    shimmer.wrap(route, method, (originalMethod) => function wrappedRouteMethod (...args) {
      const normalizedMethod = normalizeMethodName(method)

      for (const path of uniquePaths) {
        publish({
          method: normalizedMethod,
          path,
        })
      }

      return originalMethod.apply(this, args)
    })
  }
}

module.exports = {
  legacyMatchKey,
  setRouterMountPath,
  getRouterMountPaths,
  joinPath,
  setLayerMeta,
  getLayerMeta,
  markAppMounted,
  isAppMounted,
  normalizeRoutePath,
  normalizeRoutePaths,
  getRouteFullPaths,
  wrapRouteMethodsAndPublish,
  extractMountPaths,
  hasRouterCycle,
  collectRoutesFromRouter,
}
