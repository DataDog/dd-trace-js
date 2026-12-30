'use strict'

const shimmer = require('../../datadog-shimmer')
const {
  addHook,
  channel,
} = require('./helpers/instrument')

const routeChannel = channel('apm:hono:request:route')
const handleChannel = channel('apm:hono:request:handle')
const errorChannel = channel('apm:hono:request:error')
const nextChannel = channel('apm:hono:middleware:next')
const enterChannel = channel('apm:hono:middleware:enter')
const exitChannel = channel('apm:hono:middleware:exit')
const finishChannel = channel('apm:hono:middleware:finish')
const bunRequests = process.versions.bun ? require('./helpers/bun-requests') : undefined

// Tracks handlers registered via `app.use()` so route-publishing wrappers
// installed by `wrapRouterAdd` can skip middleware-only matches (a request
// matching only middleware should keep the bare HTTP-method resource name).
const middlewareHandlers = new WeakSet()

// Non-Node adapters only have a web context when they were dispatched by Bun.serve.
function wrapFetch (fetch) {
  return function (request, env, executionCtx) {
    const req = env?.incoming || bunRequests?.get(request)
    if (req) {
      handleChannel.publish({ req })
    }
    return fetch.apply(this, arguments)
  }
}

function wrapUse (originalUse) {
  return function (arg1, ...handlers) {
    if (typeof arg1 === 'function') middlewareHandlers.add(arg1)
    for (const h of handlers) middlewareHandlers.add(h)
    return originalUse.call(this, arg1, ...handlers)
  }
}

// `app.basePath()` returns a clone Hono instance built via the library's
// internal class binding, so it never hits our instrumented constructor. The
// clone shares the parent router (so `router.add` stays wrapped), but its
// `use` is a fresh per-instance method that must be wrapped too, otherwise
// middleware registered on the sub-app never lands in `middlewareHandlers`.
function wrapBasePath (originalBasePath) {
  return function (path) {
    const clone = originalBasePath.apply(this, arguments)
    shimmer.wrap(clone, 'use', wrapUse)
    shimmer.wrap(clone, 'basePath', wrapBasePath)
    return clone
  }
}

function wrapRouterAdd (originalAdd) {
  return function (method, path, handlerData) {
    const handler = handlerData?.[0]
    if (typeof handler === 'function' && !middlewareHandlers.has(handler)) {
      const meta = handlerData[1]
      const wrappedHandler = function (context, next) {
        const req = context.env?.incoming || bunRequests?.get(context.req.raw)
        if (req && routeChannel.hasSubscribers) {
          routeChannel.publish({ req, route: meta?.path })
        }
        return handler.apply(this, arguments)
      }
      handlerData = [wrappedHandler, meta]
    }
    return originalAdd.call(this, method, path, handlerData)
  }
}

function instrumentHonoInstance (instance) {
  shimmer.wrap(instance, 'fetch', wrapFetch)
  shimmer.wrap(instance, 'use', wrapUse)
  shimmer.wrap(instance, 'basePath', wrapBasePath)
  shimmer.wrap(instance.router, 'add', wrapRouterAdd)
}

function onErrorFn (error, _context_) {
  throw error
}

function wrapCompose (compose) {
  return function (middlewares, onError, onNotFound) {
    onError ??= onErrorFn

    const instrumentedOnError = (...args) => {
      const [error, context] = args
      const req = context.env?.incoming || bunRequests?.get(context.req.raw)
      if (req) {
        errorChannel.publish({ req, error })
      }
      return onError(...args)
    }

    const instrumentedMiddlewares = middlewares.map(h => {
      const [[fn, meta], params] = h
      return [[wrapMiddleware(fn, meta?.path), meta], params]
    })
    return compose.call(this, instrumentedMiddlewares, instrumentedOnError, onNotFound)
  }
}

function wrapNext (req, route, next) {
  return shimmer.wrapFunction(
    next,
    (next) =>
      function (...args) {
        nextChannel.publish({ req, route })

        return next.apply(this, args)
      }
  )
}

function wrapMiddleware (middleware, route) {
  const name = middleware.name
  return shimmer.wrapFunction(
    middleware,
    (middleware) =>
      function (context, next) {
        const req = context.env?.incoming || bunRequests?.get(context.req.raw)
        if (!req) {
          return middleware.apply(this, arguments)
        }
        enterChannel.publish({ req, name, route })
        if (typeof next === 'function') {
          arguments[1] = wrapNext(req, route, next)
        }
        try {
          const result = middleware.apply(this, arguments)
          if (result && typeof result.then === 'function') {
            return result.then(
              (result) => {
                finishChannel.publish({ req })
                return result
              },
              (error) => {
                errorChannel.publish({ req, error })
                throw error
              }
            )
          }
          finishChannel.publish({ req })
          return result
        } catch (error) {
          errorChannel.publish({ req, error })
          throw error
        } finally {
          exitChannel.publish({ req, route })
        }
      }
  )
}

/** @typedef {new (...args: Array<object | undefined>) => object} HonoConstructor */

// The package entry point re-exports the constructor from the internal module.
/** @type {WeakMap<HonoConstructor, HonoConstructor>} */
const instrumentedConstructors = new WeakMap()

/**
 * @param {{ Hono: HonoConstructor }} hono
 * @param {string} _version
 * @param {boolean} [isIitm]
 * @param {{ moduleName?: string }} [hookMeta]
 */
function wrapHono (hono, _version, isIitm, hookMeta) {
  const OriginalHono = hono.Hono
  let Hono = instrumentedConstructors.get(OriginalHono)
  if (Hono === OriginalHono) {
    return hono
  }

  if (!Hono) {
    if (!isIitm && hookMeta?.moduleName === 'hono') {
      /**
       * @class
       * @param {...(object | undefined)} args
       */
      Hono = function Hono (...args) {
        if (!new.target) return Reflect.apply(OriginalHono, this, args)
        const instance = Reflect.construct(OriginalHono, args, new.target)
        instrumentHonoInstance(instance)
        return instance
      }
      Object.setPrototypeOf(Hono, OriginalHono)
      Object.defineProperty(Hono, 'prototype', { value: OriginalHono.prototype, writable: false })
    } else {
      Hono = class Hono extends OriginalHono {
        /** @param {...(object | undefined)} args */
        constructor (...args) {
          super(...args)
          instrumentHonoInstance(this)
        }
      }
    }
    instrumentedConstructors.set(OriginalHono, Hono)
    instrumentedConstructors.set(Hono, Hono)
  }

  if (isIitm) {
    hono.Hono = Hono
    return hono
  }

  return Object.create(Object.getPrototypeOf(hono), {
    ...Object.getOwnPropertyDescriptors(hono),
    Hono: {
      value: Hono,
      enumerable: true,
    },
  })
}

addHook({
  name: 'hono',
  versions: ['>=4'],
  file: 'dist/hono.js',
}, wrapHono)

addHook({
  name: 'hono',
  versions: ['>=4'],
  file: 'dist/cjs/hono.js',
}, wrapHono)

// require() of Hono 5's ESM entry point only exposes the package exports to the require hook.
addHook({
  name: 'hono',
  versions: ['>=5'],
}, wrapHono)

addHook({
  name: 'hono',
  versions: ['>=4'],
  file: 'dist/cjs/compose.js',
}, Compose => {
  return shimmer.wrap(Compose, 'compose', wrapCompose, { replaceGetter: true })
})

addHook({
  name: 'hono',
  versions: ['>=4'],
  file: 'dist/compose.js',
}, Compose => {
  return shimmer.wrap(Compose, 'compose', wrapCompose)
})
