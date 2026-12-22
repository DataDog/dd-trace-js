'use strict'

// React Router route rules, kept apart from the plugin so that runtimes which can't load the tracer's
// Node.js core (for example a Cloudflare Workers tracer) can share them. Keep this module free of
// `require()` calls, Node.js globals and tracer state.

/**
 * @typedef {{ route?: { path?: string } }} RouteMatch
 */

/**
 * Returns the route template React Router matched, such as `/users/:id`, when a `matchServerRoutes`
 * call matched the request's own path. React Router also calls `matchServerRoutes` for other paths,
 * such as each path a lazy route discovery (`/__manifest`) request asks about; those return `undefined`.
 *
 * @param {RouteMatch[] | null | undefined} matches The `matchServerRoutes` result.
 * @param {unknown[]} args The `matchServerRoutes` arguments.
 * @param {string} requestPathname The pathname of the request URL.
 */
function getRoute (matches, args, requestPathname) {
  if (!matches?.length || !isRequestPathname(requestPathname, getMatchedPathname(args))) return
  return joinRoutePaths(matches)
}

/**
 * The pathname React Router matched. Its position in the arguments depends on the React Router version.
 *
 * @param {unknown[]} args The `matchServerRoutes` arguments.
 */
function getMatchedPathname (args) {
  return typeof args[1] === 'string' ? args[1] : args[3] ?? args[2]
}

/**
 * Whether React Router matched the request's own path, after the same normalization React Router applies
 * to single fetch data requests: `/path.data`, `/_root.data` for the root, and `/path/_.data` with
 * trailing slash aware data requests.
 *
 * @param {string} requestPathname
 * @param {unknown} matchedPathname
 */
function isRequestPathname (requestPathname, matchedPathname) {
  let pathname = requestPathname
  if (pathname.endsWith('/_root.data') && typeof matchedPathname === 'string' &&
    pathname.toLowerCase() === ((matchedPathname.endsWith('/')
      ? matchedPathname.slice(0, -1)
      : matchedPathname) + '/_root.data').toLowerCase()) {
    pathname = matchedPathname
  } else if (pathname.endsWith('.data')) {
    pathname = pathname.slice(0, -'.data'.length)
  }
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1)

  return pathname === matchedPathname || pathname + '/' === matchedPathname ||
    (pathname.endsWith('/_') && pathname.slice(0, -1) === matchedPathname)
}

/**
 * Joins the paths of the matched routes. A path that starts with `/` is absolute.
 *
 * @param {RouteMatch[]} matches
 */
function joinRoutePaths (matches) {
  let route = ''
  for (const match of matches) {
    const path = match.route?.path
    if (path) route = path.startsWith('/') ? path : route + '/' + path
  }
  return route.replaceAll(/\/+/g, '/') || '/'
}

module.exports = { getRoute }
