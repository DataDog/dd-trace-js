'use strict'

const { createRequire } = require('node:module')
const { join } = require('node:path')
const { isProxy } = require('node:util/types')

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
const finalAppStages = new WeakSet()
const layerBlocks = new WeakMap()
const allowedMethodsOptions = new WeakMap()
const defaultAllowedMethodsOptions = {}
const allowedMethodsErrors = ['notImplemented', 'methodNotAllowed']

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
      const options = allowedMethodsOptions.get(fn)
      if (options !== undefined) allowedMethodsOptions.set(handler, options)
    }

    return result
  }
}

/** @param {Function} allowedMethods */
function wrapAllowedMethods (allowedMethods) {
  return function (options) {
    const handler = allowedMethods.apply(this, arguments)
    allowedMethodsOptions.set(handler, options || defaultAllowedMethodsOptions)
    return handler
  }
}

/**
 * @param {object} options
 * @param {object | null} prototype
 * @param {string} name
 */
function getMethodOption (options, prototype, name) {
  return Object.getOwnPropertyDescriptor(options, name) ??
    (prototype ? Object.getOwnPropertyDescriptor(prototype, name) : undefined)
}

/** @param {unknown} options */
function usesDefaultMethodErrors (options) {
  if (!options || typeof options !== 'object' || isProxy(options)) return false

  const prototype = Object.getPrototypeOf(options)
  if (prototype !== null && prototype !== Object.prototype) return false

  // The options can change after registration. Inspect them without running application getters.
  const throwOption = getMethodOption(options, prototype, 'throw')
  if (!throwOption) return true
  if (!Object.hasOwn(throwOption, 'value')) return false
  if (!throwOption.value) return true

  for (const name of allowedMethodsErrors) {
    const option = getMethodOption(options, prototype, name)
    if (option && (!Object.hasOwn(option, 'value') || typeof option.value === 'function')) return false
  }
  return true
}

/**
 * @param {Function[]} stack
 * @param {Function} handler
 */
function isFinalAppStage (stack, handler) {
  let i = stack.length - 1
  while (stack[i] !== handler && usesDefaultMethodErrors(allowedMethodsOptions.get(stack[i]))) i--
  return stack[i] === handler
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

    let routeSelected = false
    let preserveSamplingRoute = false
    let blockedNext
    if (appStack) {
      if (!customCompositions.has(req) && isFinalAppStage(appStack, handler)) {
        finalAppStages.add(ctx)
        preserveSamplingRoute = usesDefaultMethodErrors(allowedMethodsOptions.get(handler))
      } else {
        finalAppStages.delete(ctx)
      }
    } else if (finalAppStages.has(ctx) && !layerBlocks.has(ctx)) {
      const lastHandler = layer.stack.at(-1) === handler &&
        Array.isArray(ctx.matched) && ctx.matched.at(-1) === layer
      if (lastHandler) {
        routeSelected = typeof route === 'string' && layer.methods?.length > 0
      } else {
        // A nested router must wait for an enclosing layer's remaining handlers.
        blockedNext = next
      }
    }
    enterChannel.publish({ req, name, route, routeSelected, preserveSamplingRoute })

    if (typeof next === 'function') {
      if (blockedNext) layerBlocks.set(ctx, blockedNext)
      arguments[1] = wrapNext(req, next, blockedNext ? ctx : undefined)
    }

    try {
      const result = fn.apply(this, arguments)

      if (result && typeof result.then === 'function') {
        return result.then(
          result => {
            fulfill(ctx, undefined, blockedNext)
            return result
          },
          err => {
            fulfill(ctx, err, blockedNext)
            throw err
          }
        )
      }
      fulfill(ctx, undefined, blockedNext)
      return result
    } catch (e) {
      fulfill(ctx, e, blockedNext)
      throw e
    } finally {
      exitChannel.publish({ req })
    }
  })
  return handler
}

function fulfill (ctx, error, blockedNext) {
  if (blockedNext) clearLayerBlock(ctx, blockedNext)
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

/**
 * @param {object} ctx
 * @param {Function} next
 */
function clearLayerBlock (ctx, next) {
  if (layerBlocks.get(ctx) === next) layerBlocks.delete(ctx)
}

function wrapNext (req, next, ctx) {
  return shimmer.wrapFunction(next, next => function (...args) {
    if (ctx) clearLayerBlock(ctx, next)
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

addHook({ name: '@koa/router', versions: ['>=8'] }, Router => {
  shimmer.wrap(Router.prototype, 'register', wrapRegister)
  shimmer.wrap(Router.prototype, 'use', wrapRouterUse)
  shimmer.wrap(Router.prototype, 'allowedMethods', wrapAllowedMethods)

  return Router
})

addHook({ name: 'koa-router', versions: ['>=7'] }, Router => {
  shimmer.wrap(Router.prototype, 'register', wrapRegister)
  shimmer.wrap(Router.prototype, 'use', wrapRouterUse)
  shimmer.wrap(Router.prototype, 'allowedMethods', wrapAllowedMethods)

  return Router
})
