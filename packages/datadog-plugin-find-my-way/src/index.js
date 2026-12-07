'use strict'

const Plugin = require('../../dd-trace/src/plugins/plugin')
const web = require('../../dd-trace/src/plugins/util/web')

/** @type {import('../../dd-trace/src/http-resource').RouteReader} */
const selectedRoute = {
  readSamplingRoute (route) {
    return route
  },
}

/** @type {import('../../dd-trace/src/http-resource').RouteReader} */
const pendingRoute = {
  readSamplingRoute () {
    return false
  },
}

/**
 * @typedef {import('../../dd-trace/src/http-resource').RouteReader & { activeLookups: number }} PendingReader
 * @typedef {{
 *   req: import('node:http').IncomingMessage,
 *   callback?: boolean,
 *   reader?: PendingReader,
 * }} LookupContext
 */

class FindMyWayPlugin extends Plugin {
  static id = 'find-my-way'

  constructor (...args) {
    super(...args)

    this.addSub('tracing:apm:fastify:routing:start', this.#beginLookup)
    this.addSub('tracing:apm:fastify:routing:end', this.#finishLookup)
    this.addSub('tracing:apm:find-my-way:lookup:start', this.#beginLookup)
    this.addSub('tracing:apm:find-my-way:lookup:end', this.#finishSyncLookup)
    this.addSub('tracing:apm:find-my-way:lookup:asyncStart', this.#finishLookup)
    this.addSub('tracing:apm:find-my-way:lookup:error', this.#finishLookup)

    this.addSub('apm:find-my-way:request:route', ({ req, route }) => {
      web.setRoute(req, route, selectedRoute)
    })
  }

  /** @param {LookupContext} lookup */
  #beginLookup (lookup) {
    const context = web.getContext(lookup.req)
    let reader = context?.samplingRouteReader
    if (reader === selectedRoute) {
      reader = { ...pendingRoute, activeLookups: 0 }
      context.samplingRouteReader = reader
    }
    if (reader?.readSamplingRoute !== pendingRoute.readSamplingRoute) return

    reader.activeLookups++
    lookup.reader = reader
  }

  /** @param {LookupContext} lookup */
  #finishSyncLookup (lookup) {
    if (!lookup.callback) this.#finishLookup(lookup)
  }

  /** @param {LookupContext} lookup */
  #finishLookup (lookup) {
    const { reader } = lookup
    if (!reader) return

    lookup.reader = undefined
    if (--reader.activeLookups !== 0) return
    const context = web.getContext(lookup.req)
    if (context?.samplingRouteReader === reader) context.samplingRouteReader = selectedRoute
  }
}

module.exports = FindMyWayPlugin
