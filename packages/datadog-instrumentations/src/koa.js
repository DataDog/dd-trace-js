'use strict'

const { createRequire } = require('node:module')
const { join } = require('node:path')

const shimmer = require('../../datadog-shimmer')
const { addHook, channel, createErrorPublisher } = require('./helpers/instrument')

const enterChannel = channel('apm:koa:middleware:enter')
const exitChannel = channel('apm:koa:middleware:exit')
const errorChannel = channel('apm:koa:middleware:error')
const nextChannel = channel('apm:koa:middleware:next')
const finishChannel = channel('apm:koa:middleware:finish')
const handleChannel = channel('apm:koa:request:handle')
const routeChannel = channel('apm:koa:request:route')
const publishError = createErrorPublisher(errorChannel)

const originals = new WeakMap()
const unknownComposer = Symbol('unknown Koa composer')
const customCompositions = new WeakSet()
const finalHandlers = new WeakMap()
const defaultMethodHandlers = new WeakSet()

/** @type {{ router: object, ctx: object } | undefined} */
let pendingDispatch

function wrapCallback (callback, defaultCompose) {
  return function callbackWithTrace (...args) {
    const customCompose = 'compose' in this &&
      Object.getOwnPropertyDescriptor(this, 'compose')?.value !== defaultCompose
    const handleRequest = callback.apply(this, args)

    if (typeof handleRequest !== 'function') return handleRequest

    return function handleRequestWithTrace (req, res) {
      if (customCompose) customCompositions.add(req)
      handleChannel.publish({ req, res })

      return handleRequest.apply(this, arguments)
    }
  }
}

function wrapUse (use) {
  return function useWithTrace (...args) {
    const result = use.apply(this, args)

    if (Array.isArray(this.middleware)) {
      const stack = this.middleware
      const fn = stack.pop()
      const handler = wrapMiddleware(fn, undefined, stack)
      stack.push(handler)
      if (defaultMethodHandlers.has(fn)) defaultMethodHandlers.add(handler)
    }

    return result
  }
}

/** @param {Function} allowedMethods */
function wrapAllowedMethods (allowedMethods) {
  return function (options) {
    const handler = allowedMethods.apply(this, arguments)
    if (options === undefined) defaultMethodHandlers.add(handler)
    return handler
  }
}

/**
 * @param {Function[]} stack
 * @param {Function} handler
 */
function isFinalAppStage (stack, handler) {
  let i = stack.length - 1
  while (stack[i] !== handler && defaultMethodHandlers.has(stack[i])) i--
  return stack[i] === handler
}

/** @param {() => Function} middleware */
function wrapRouterMiddleware (middleware) {
  return function () {
    const router = this
    const dispatch = middleware.apply(router, arguments)
    const handler = shimmer.wrapFunction(dispatch, dispatch => function (ctx) {
      if (finalHandlers.get(ctx) !== handler) return dispatch.apply(this, arguments)

      finalHandlers.delete(ctx)
      const previousDispatch = pendingDispatch
      pendingDispatch = { router, ctx }
      try {
        return dispatch.apply(this, arguments)
      } finally {
        pendingDispatch = previousDispatch
      }
    })
    return handler
  }
}

/**
 * @template Result
 * @param {(...args: unknown[]) => Result} method
 * @param {(result: Result) => Function | undefined} getLastHandler
 */
function wrapDispatchSelection (method, getLastHandler) {
  return function () {
    const dispatch = pendingDispatch
    if (!dispatch || dispatch.router !== this) return method.apply(this, arguments)

    // Router dispatch resolves the chain synchronously before invoking application middleware.
    pendingDispatch = undefined
    const result = method.apply(this, arguments)
    const handler = getLastHandler(result)
    if (handler) finalHandlers.set(dispatch.ctx, handler)
    return result
  }
}

function wrapRegister (register) {
  return function registerWithTrace (path, methods, middleware, opts) {
    const route = register.apply(this, arguments)

    if (!Array.isArray(path) && route && Array.isArray(route.stack)) {
      wrapStack(route)
    }

    return route
  }
}

function wrapRouterUse (use) {
  return function useWithTrace (...args) {
    const router = use.apply(this, args)

    for (const layer of router.stack) {
      wrapStack(layer)
    }

    return router
  }
}

function wrapStack (layer) {
  layer.stack = layer.stack.map(middleware => {
    if (typeof middleware !== 'function') return middleware

    const original = originals.get(middleware)

    middleware = original || middleware

    const handler = shimmer.wrapFunction(middleware, middleware => wrapMiddleware(middleware, layer))

    originals.set(handler, middleware)

    return handler
  })
}

function wrapMiddleware (fn, layer, appStack) {
  if (typeof fn !== 'function') return fn

  const name = fn.name

  const handler = shimmer.wrapFunction(fn, fn => function (ctx, next) {
    if (!ctx || !enterChannel.hasSubscribers) return fn.apply(this, arguments)

    const req = ctx.req

    const path = layer && layer.path
    const route = typeof path === 'string' && !path.endsWith('(.*)') && !path.endsWith('([^/]*)') &&
      !path.includes('(?:') && path

    let routeContext
    let preserveSamplingRoute = false
    if (appStack) {
      if (!customCompositions.has(req) && ctx.app?.middleware === appStack && isFinalAppStage(appStack, handler)) {
        // A router invoked by arbitrary application middleware can have more work after it returns.
        finalHandlers.set(ctx, fn)
        preserveSamplingRoute = defaultMethodHandlers.has(handler)
      } else {
        finalHandlers.delete(ctx)
      }
    } else if (finalHandlers.get(ctx) === handler && typeof route === 'string' && layer.methods?.length > 0) {
      routeContext = ctx
    }
    enterChannel.publish({ req, name, route, routeContext, preserveSamplingRoute })

    if (typeof next === 'function') {
      arguments[1] = wrapNext(req, next)
    }

    try {
      const result = fn.apply(this, arguments)

      if (result && typeof result.then === 'function') {
        return result.then(
          result => {
            fulfill(ctx)
            return result
          },
          err => {
            fulfill(ctx, err)
            throw err
          }
        )
      }
      fulfill(ctx)
      return result
    } catch (e) {
      fulfill(ctx, e)
      throw e
    } finally {
      exitChannel.publish({ req })
    }
  })
  return handler
}

function fulfill (ctx, error) {
  const req = ctx.req
  const route = ctx.routePath

  if (error) {
    publishError({ req, error })
  }

  // TODO: make sure that the parent class cannot override this in `enter`
  if (route) {
    routeChannel.publish({ req, route })
  }

  finishChannel.publish({ req })
}

function wrapNext (req, next) {
  return shimmer.wrapFunction(next, next => function (...args) {
    nextChannel.publish({ req })

    return next.apply(this, args)
  })
}

addHook({ name: 'koa', versions: ['>=2'] }, (Koa, version, isIitm, { moduleBaseDir } = {}) => {
  let defaultCompose = unknownComposer
  if (moduleBaseDir) {
    const requireFromKoa = createRequire(join(moduleBaseDir, 'package.json'))
    defaultCompose = requireFromKoa('koa-compose')
  }
  shimmer.wrap(Koa.prototype, 'callback', callback => wrapCallback(callback, defaultCompose))
  shimmer.wrap(Koa.prototype, 'use', wrapUse)

  return Koa
})

/** @param {{ prototype: Record<string, Function> }} Router */
function wrapRouter (Router) {
  const { prototype } = Router
  shimmer.wrap(prototype, 'register', wrapRegister)
  shimmer.wrap(prototype, 'use', wrapRouterUse)
  shimmer.wrap(prototype, 'allowedMethods', wrapAllowedMethods)

  if (prototype.routes === prototype.middleware) shimmer.wrap(prototype, 'routes', wrapRouterMiddleware)
  shimmer.wrap(prototype, 'middleware', wrapRouterMiddleware)

  if (typeof prototype._buildMiddlewareChain === 'function') {
    shimmer.wrap(prototype, '_buildMiddlewareChain', build => wrapDispatchSelection(build, handlers => handlers.at(-1)))
  } else {
    shimmer.wrap(prototype, 'match', match => wrapDispatchSelection(match, ({ route, pathAndMethod }) => {
      if (route) return pathAndMethod.at(-1)?.stack.at(-1)
    }))
  }

  return Router
}

addHook({ name: '@koa/router', versions: ['>=8'] }, wrapRouter)
addHook({ name: 'koa-router', versions: ['>=7'] }, wrapRouter)
