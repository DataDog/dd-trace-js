'use strict'

const shimmer = require('../../datadog-shimmer')
const { addHook, channel, tracingChannel } = require('./helpers/instrument')

const routeChannel = channel('apm:find-my-way:request:route')
const lookupChannel = tracingChannel('apm:find-my-way:lookup')

function wrapLookup (lookup, compiled = false) {
  // Older versions accept a function as the handler context.
  const acceptsCallback = lookup.length > 3
  return function (req, res, ctx, done) {
    // Compiled callback lookups delegate to the ordinary lookup method.
    if (!lookupChannel.hasSubscribers || (compiled && (typeof ctx === 'function' || done !== undefined))) {
      return lookup.apply(this, arguments)
    }
    const callback = typeof ctx === 'function' ? 2 : typeof done === 'function' ? 3 : undefined
    if (acceptsCallback && callback !== undefined) {
      return lookupChannel.traceCallback(lookup, callback, { req, callback: true }, this, ...arguments)
    }
    return lookupChannel.traceSync(lookup, { req }, this, ...arguments)
  }
}

function wrapOn (on) {
  return function onWithTrace (method, path, opts) {
    const index = typeof opts === 'function' ? 2 : 3
    const handler = arguments[index]

    if (typeof handler === 'function') {
      const wrapper = shimmer.wrapFunction(handler, handler => function (req) {
        routeChannel.publish({ req, route: path })

        return handler.apply(this, arguments)
      })
      arguments[index] = wrapper
    }

    return on.apply(this, arguments)
  }
}

addHook({ name: 'find-my-way', versions: ['>=1'] }, Router => {
  // No need to wrap the off method as it would not contain the handler function.
  shimmer.wrap(Router.prototype, 'on', wrapOn)
  shimmer.wrap(Router.prototype, 'lookup', wrapLookup)
  if (typeof Router.prototype._lookupCompiled === 'function') {
    shimmer.wrap(Router.prototype, '_lookupCompiled', lookup => wrapLookup(lookup, true))
  }

  return Router
})
