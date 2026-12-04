'use strict'

const assert = require('node:assert/strict')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').preserveCache()
const sinon = require('sinon')

const { matchesInstrumentation } = require('../src/helpers/instrumentation-utils')
const { createWrapRouterMethod, createLayerDispatchWrappers } = require('../src/router')
const { assertObjectContains } = require('../../../integration-tests/helpers')

// `createWrapRouterMethod` annotates each layer with dispatch metadata;
// `createLayerDispatchWrappers` wraps the host's `Layer.prototype` dispatch to
// emit the middleware spans, without ever replacing `layer.handle`. The express
// and router plugin specs exercise this end-to-end over real HTTP, but only ever
// dispatch 3-arg request handlers with a single matcher path. The arity gate,
// the multi-matcher loop, the no-subscriber fast paths, the host-converted error
// path, and the `name` resolution chain need explicit unit coverage so a
// regression shows up here, not in a downstream tracer test.

/**
 * Build an express/router-shaped `Layer` whose prototype dispatch is wrapped by
 * the tracer. The `handle_request` / `handle_error` bodies mirror express 4 /
 * router 1.x: the arity gate and the host-owned try/catch that turns a thrown
 * handler into `next(error)`. The user handler stays on `this.handle`.
 *
 * @param {(original: Function) => Function} wrapLayerRequest
 * @param {(original: Function) => Function} wrapLayerError
 * @returns {new (handle: Function, options?: { path?: string, regexp?: object, name?: string }) => object}
 */
function makeLayerClass (wrapLayerRequest, wrapLayerError) {
  function FakeLayer (handle, { path = '/some-path', regexp = {}, name } = {}) {
    this.handle = handle
    this.path = path
    this.regexp = regexp
    if (name !== undefined) this.name = name
  }

  FakeLayer.prototype.handle_request = wrapLayerRequest(function hostHandleRequest (req, res, next) {
    const fn = this.handle
    if (fn.length > 3) return next()
    try {
      fn(req, res, next)
    } catch (error) {
      next(error)
    }
  })

  FakeLayer.prototype.handle_error = wrapLayerError(function hostHandleError (error, req, res, next) {
    const fn = this.handle
    if (fn.length !== 4) return next(error)
    try {
      fn(error, req, res, next)
    } catch (caught) {
      next(caught)
    }
  })

  return FakeLayer
}

describe('createWrapRouterMethod', () => {
  let counter = 0
  let namespace
  let FakeLayer
  let enterChannel
  let exitChannel
  let nextChannel
  let finishChannel
  let errorChannel
  let repeatChannel
  let events
  let subscriptions

  beforeEach(() => {
    namespace = `router-spec-${++counter}`
    enterChannel = dc.channel(`apm:${namespace}:middleware:enter`)
    exitChannel = dc.channel(`apm:${namespace}:middleware:exit`)
    nextChannel = dc.channel(`apm:${namespace}:middleware:next`)
    finishChannel = dc.channel(`apm:${namespace}:middleware:finish`)
    errorChannel = dc.channel(`apm:${namespace}:middleware:error`)
    repeatChannel = dc.channel(`apm:${namespace}:middleware:repeat`)
    const { wrapLayerRequest, wrapLayerError } = createLayerDispatchWrappers(namespace)
    FakeLayer = makeLayerClass(wrapLayerRequest, wrapLayerError)
    events = []
    subscriptions = []
  })

  afterEach(() => {
    for (const [channel, listener] of subscriptions) {
      channel.unsubscribe(listener)
    }
  })

  // Subscribe to the per-request middleware channels only. `apm:*:route:added`
  // publishes during the wrap step, before any request fires, so leaving it
  // unsubscribed keeps the recorded `events` ordering aligned with the
  // per-request lifecycle the assertions below check.
  function subscribeAll () {
    const all = [
      ['enter', enterChannel],
      ['exit', exitChannel],
      ['next', nextChannel],
      ['finish', finishChannel],
      ['error', errorChannel],
      ['repeat', repeatChannel],
    ]
    for (const [label, channel] of all) {
      const listener = (data) => events.push({ label, data })
      channel.subscribe(listener)
      subscriptions.push([channel, listener])
    }
  }

  /**
   * Build a fake `.use`-shaped router method whose body appends one `FakeLayer`
   * per handler to `this.stack`. `wrapMethod` then annotates each new layer.
   *
   * @param {object} [options]
   * @param {string} [options.layerPath] Request path the layer reports.
   * @param {object} [options.regexp]    `{ fast_star, fast_slash }` overrides.
   * @returns {Function} The fake `.use` implementation.
   */
  function makeFakeUse ({ layerPath = '/some-path', regexp = {} } = {}) {
    return function use (...args) {
      // Mirror the host shape: the first arg is a path or array of paths, the
      // rest are middleware. Plain handlers (`use(handler)`) start at index 0.
      const startIdx = typeof args[0] === 'function' ? 0 : 1
      for (let i = startIdx; i < args.length; i++) {
        const handler = args[i]
        if (typeof handler !== 'function') continue
        this.stack.push(new FakeLayer(handler, { path: layerPath, regexp }))
      }
    }
  }

  function compileRegex (pattern) {
    if (pattern instanceof RegExp) return pattern
    if (typeof pattern !== 'string') return undefined
    return new RegExp(`^${pattern.replace(/\//g, '\\/')}$`)
  }

  describe('request handler (3-arg) dispatch', () => {
    it('publishes enter/next/finish/exit and captures the single-pattern route', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function namedHandler (req, res, next) {
        next()
      })

      const req = { url: '/' }
      const res = {}
      const layer = router.stack[0]
      const downstreamNext = () => events.push({ label: 'downstream-next' })

      layer.handle_request(req, res, downstreamNext)

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'downstream-next', 'exit',
      ])
      assertObjectContains(events[0].data, {
        name: 'namedHandler',
        req,
        route: '/foo',
        layer,
      })
    })

    it('matches a multi-pattern path against layer.path and captures the matching route', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/users' }))
      wrappedUse.call(router, ['/users', '/products'], function pickedFromList (req, res, next) {
        next()
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.route, '/users')
    })

    it('leaves route undefined when no multi-pattern matcher matches', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/unrelated' }))
      wrappedUse.call(router, ['/users', '/products'], function noMatch (req, res, next) {
        next()
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.route, undefined)
    })

    it('forwards a multi-pattern matcher failure through next(error)', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const failure = new Error('matcher failed')
      const matcher = /users/
      matcher.test = () => { throw failure }
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/users' }))
      wrappedUse.call(router, [matcher, /products/], function shouldNotRun () {
        assert.fail('handler should not run')
      })

      let forwardedError
      router.stack[0].handle_request({}, {}, (error) => { forwardedError = error })

      assert.strictEqual(forwardedError, failure)
      assert.strictEqual(events.length, 0)
    })

    it('skips matcher analysis when the host passes a handler with no mount path', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      // `.use(handler)` with no mount path produces an empty matchers list.
      const wrappedUse = wrapMethod(makeFakeUse())
      wrappedUse.call(router, function rootHandler (req, res, next) {
        next()
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.route, undefined)
    })

    it('short-circuits the matcher loop on a fast-star (`*`) layer', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ regexp: { fast_star: true } }))
      wrappedUse.call(router, '*', function starHandler (req, res, next) {
        next()
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.route, undefined)
    })

    it('short-circuits the matcher loop on a fast-slash (`/`) layer', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ regexp: { fast_slash: true } }))
      wrappedUse.call(router, '/', function slashHandler (req, res, next) {
        next()
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.route, undefined)
    })

    it('forwards the raw next and publishes nothing when enterChannel has no subscribers', () => {
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      // With no subscriber the wrapped dispatch forwards `req`, `res` and the
      // raw `next` straight through — no allocation, no wrapNext, no publish.
      const captured = { args: /** @type {unknown[]} */ ([]) }
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function (req, res, next) {
        captured.args = [req, res, next]
      })

      const req = {}
      const res = {}
      const next = () => {}

      router.stack[0].handle_request(req, res, next)

      assert.deepStrictEqual(captured.args, [req, res, next])
      assert.strictEqual(events.length, 0)
    })

    it('passes a non-function next through unchanged', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const captured = { next: /** @type {unknown} */ (undefined) }
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function (req, res, next) {
        captured.next = next
      })

      router.stack[0].handle_request({}, {}, 'not-a-function')

      assert.strictEqual(captured.next, 'not-a-function')
    })

    it('forwards through without a span when the layer was never annotated', () => {
      subscribeAll()

      // A layer the host created but dd-trace never ran through `.use` has no
      // side-table metadata, so the dispatch forwards straight through.
      const layer = new FakeLayer(function (req, res, next) { next() }, { path: '/foo' })

      let forwardedNext = false
      layer.handle_request({}, {}, () => { forwardedNext = true })

      assert.strictEqual(forwardedNext, true)
      assert.strictEqual(events.length, 0)
    })

    it('forwards a 4-arg error handler reached via the request path without a span', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function errorHandler (error, req, res, next) {
        next()
      })

      // The host dispatches every matching layer through `handle_request`; the
      // arity gate forwards a 4-arg error handler on without a span.
      let forwardedNext = false
      router.stack[0].handle_request({}, {}, () => { forwardedNext = true })

      assert.strictEqual(forwardedNext, true)
      assert.strictEqual(events.length, 0)
    })

    it('routes a synchronous throw through next(error) and publishes error/next/finish/exit', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const failure = new Error('boom')
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function thrower (req, res, next) {
        throw failure
      })

      // The host dispatch catches the throw and converts it to next(error); the
      // tracer observes it through wrappedNext, never a re-thrown error.
      const req = {}
      let downstreamError
      router.stack[0].handle_request(req, {}, (error) => { downstreamError = error })

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'error', 'next', 'finish', 'exit',
      ])
      assert.strictEqual(events[1].data.error, failure)
      assert.strictEqual(events[1].data.req, req)
      assert.strictEqual(downstreamError, failure)
    })
  })

  describe('error handler (4-arg) dispatch', () => {
    it('publishes enter/next/finish/exit and forwards error/req/res/next to the handler', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      const received = /** @type {{ error?: Error, req?: object, res?: object }} */ ({})
      wrappedUse.call(router, '/foo', function errorHandler (error, req, res, next) {
        received.error = error
        received.req = req
        received.res = res
        next()
      })

      const failure = new Error('upstream')
      const req = {}
      const res = {}
      const downstreamNext = () => events.push({ label: 'downstream-next' })

      router.stack[0].handle_error(failure, req, res, downstreamNext)

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'downstream-next', 'exit',
      ])
      assert.strictEqual(received.error, failure)
      assert.strictEqual(received.req, req)
      assert.strictEqual(received.res, res)

      assertObjectContains(events[0].data, {
        name: 'errorHandler',
        req,
        route: '/foo',
        layer: router.stack[0],
      })
    })

    it('matches a multi-pattern path against layer.path and captures the matching route', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/products' }))
      wrappedUse.call(router, ['/users', '/products'], function (error, req, res, next) {
        next()
      })

      router.stack[0].handle_error(new Error('e'), {}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.route, '/products')
    })

    it('forwards a multi-pattern matcher failure from an error handler through next(error)', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const failure = new Error('matcher failed')
      const matcher = /users/
      matcher.test = () => { throw failure }
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/users' }))
      wrappedUse.call(router, [matcher, /products/], function shouldNotRun (error, req, res, next) {
        assert.fail('handler should not run')
      })

      let forwardedError
      router.stack[0].handle_error(new Error('upstream'), {}, {}, (error) => { forwardedError = error })

      assert.strictEqual(forwardedError, failure)
      assert.strictEqual(events.length, 0)
    })

    it('skips work when the layer is a 3-arg handler the host would not run as an error handler', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function requestHandler (req, res, next) {
        next()
      })

      // A 3-arg handler reached via the error path: the arity gate forwards the
      // error to the next layer and publishes nothing.
      const failure = new Error('e')
      let forwarded
      router.stack[0].handle_error(failure, {}, {}, (error) => { forwarded = error })

      assert.strictEqual(forwarded, failure)
      assert.strictEqual(events.length, 0)
    })

    it('forwards the raw next and publishes nothing when enterChannel has no subscribers', () => {
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const captured = { args: /** @type {unknown[]} */ ([]) }
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function (error, req, res, next) {
        captured.args = [error, req, res, next]
      })

      const failure = new Error('e')
      const req = {}
      const res = {}
      const next = () => {}

      router.stack[0].handle_error(failure, req, res, next)

      assert.deepStrictEqual(captured.args, [failure, req, res, next])
      assert.strictEqual(events.length, 0)
    })

    it('forwards through without a span when the layer was never annotated', () => {
      subscribeAll()

      const layer = new FakeLayer(function (error, req, res, next) { next(error) }, { path: '/foo' })

      const failure = new Error('e')
      let forwarded
      layer.handle_error(failure, {}, {}, (error) => { forwarded = error })

      assert.strictEqual(forwarded, failure)
      assert.strictEqual(events.length, 0)
    })

    it('passes a non-function next through unchanged', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const captured = { next: /** @type {unknown} */ (undefined) }
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function (error, req, res, next) {
        captured.next = next
      })

      router.stack[0].handle_error(new Error('e'), {}, {}, 'not-a-function')

      assert.strictEqual(captured.next, 'not-a-function')
    })

    it('routes a synchronous throw through next(error) and publishes error/next/finish/exit', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const failure = new Error('throws-in-error-handler')
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function (error, req, res, next) {
        throw failure
      })

      const req = {}
      let downstreamError
      router.stack[0].handle_error(new Error('upstream'), req, {}, (error) => { downstreamError = error })

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'error', 'next', 'finish', 'exit',
      ])
      assert.strictEqual(events[1].data.error, failure)
      assert.strictEqual(events[1].data.req, req)
      assert.strictEqual(downstreamError, failure)
    })
  })

  describe('handler name resolution', () => {
    it('prefers `original._name` when it is already set', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const handler = /** @type {Function & { _name?: string }} */ (
        function handlerWithCachedName (req, res, next) { next() }
      )
      handler._name = 'pre-cached'

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', handler)

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.name, 'pre-cached')
    })

    it('falls back to `layer.name` when `_name` is missing and `layer.name` is set', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(function use (handler) {
        this.stack.push(new FakeLayer(handler, { name: 'layer-named', path: '/foo' }))
      })
      wrappedUse.call(router, (req, res, next) => next())

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.find(e => e.label === 'enter').data.name, 'layer-named')
    })

    it('falls back to `original.name` when both `_name` and `layer.name` are missing', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function fallbackToOriginalName (req, res, next) {
        next()
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(
        events.find(e => e.label === 'enter').data.name,
        'fallbackToOriginalName'
      )
    })

    it('does not mutate the user handler to cache the resolved name', () => {
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const handler = /** @type {Function & { _name?: string }} */ (
        function originalName (req, res, next) { next() }
      )

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', handler)

      // The resolved name lives in the layer-meta side table; the user's handler
      // function is left untouched (no `_name` written back onto it).
      assert.strictEqual(handler._name, undefined)
      assert.strictEqual(router.stack[0].handle, handler)
    })
  })

  describe('wrapNext', () => {
    it('does not publish errorChannel when next is called with no argument', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', (req, res, next) => next())

      router.stack[0].handle_request({}, {}, () => {})

      assert.strictEqual(events.some(e => e.label === 'error'), false)
    })

    it('does not publish errorChannel on next("route")', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', (req, res, next) => next('route'))

      let receivedRouteToken
      router.stack[0].handle_request({}, {}, (token) => { receivedRouteToken = token })

      assert.strictEqual(receivedRouteToken, 'route')
      assert.strictEqual(events.some(e => e.label === 'error'), false)
    })

    it('does not publish errorChannel on next("router")', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', (req, res, next) => next('router'))

      let receivedRouterToken
      router.stack[0].handle_request({}, {}, (token) => { receivedRouterToken = token })

      assert.strictEqual(receivedRouterToken, 'router')
      assert.strictEqual(events.some(e => e.label === 'error'), false)
    })

    it('publishes errorChannel with the error when next is called with an Error', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      const failure = new Error('downstream-error')
      wrappedUse.call(router, '/foo', (req, res, next) => next(failure))

      const req = {}
      router.stack[0].handle_request(req, {}, () => {})

      const errorEvent = events.find(e => e.label === 'error')
      assert.ok(errorEvent, 'errorChannel should publish on next(error)')
      assert.strictEqual(errorEvent.data.error, failure)
      assert.strictEqual(errorEvent.data.req, req)
    })
  })

  describe('pristine layer.handle', () => {
    it('leaves layer.handle as the user function so phase-sorting hosts can find it', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      function userHandler (req, res, next) { next() }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', userHandler)

      // The whole point of the prototype-dispatch design: the layer's handle is
      // never swapped for a wrapper, so loopback's `_findLayerByHandler` can map
      // the layer back to the user handler.
      assert.strictEqual(router.stack[0].handle, userHandler)

      // Tracing still happens, via the wrapped prototype dispatch.
      router.stack[0].handle_request({}, {}, () => {})
      assert.ok(events.find(e => e.label === 'enter'))
    })
  })

  describe('express-async-errors on a prototype-dispatch host', () => {
    // express-async-errors (on express 4.3.0+) redefines `handle` as a
    // getter/setter that stores a wrapped fn in `__handle` and turns a rejected
    // promise into `next(error)`. The wrap preserves the handler arity. It
    // patches `handle` only, never `handle_request`, so the tracer's prototype
    // dispatch wrap survives and the arity gate still sees the real handler.
    function asyncErrorsWrap (fn) {
      const wrapped = function (...args) {
        const ret = fn.apply(this, args)
        const next = args.at(-1)
        if (typeof ret?.catch === 'function') ret.catch(error => next(error))
        return ret
      }
      Object.defineProperty(wrapped, 'length', { value: fn.length, configurable: true })
      return wrapped
    }

    // A host `.use` that builds a prototype-dispatch layer carrying the
    // express-async-errors `handle` getter/setter, so `layer.handle = fn`
    // stores the wrapped handler in `__handle`.
    function asyncErrorsUse (path, handler) {
      const layer = Object.create(FakeLayer.prototype)
      layer.path = '/foo'
      layer.regexp = {}
      Object.defineProperty(layer, 'handle', {
        enumerable: true,
        get () { return this.__handle },
        set (fn) { this.__handle = asyncErrorsWrap(fn) },
      })
      layer.handle = handler
      this.stack.push(layer)
    }

    it('keeps the handle pristine and the arity gate intact', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(asyncErrorsUse)
      wrappedUse.call(router, '/foo', function requestHandler (req, res, next) { next() })

      const layer = router.stack[0]
      // The async-errors wrap is a 3-arg function, so the request gate runs it.
      assert.strictEqual(layer.handle.length, 3)

      layer.handle_request({}, {}, () => {})
      assert.ok(events.find(e => e.label === 'enter'), 'middleware:enter should publish')
    })

    it('routes a rejected promise through wrappedNext and publishes the error', async () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const failure = new Error('async-boom')
      const wrappedUse = wrapMethod(asyncErrorsUse)
      wrappedUse.call(router, '/foo', async function asyncHandler () { throw failure })

      const req = {}
      let downstreamError
      router.stack[0].handle_request(req, {}, (error) => { downstreamError = error })

      // The rejection settles on a microtask; the async-errors wrap forwards it
      // to `next`, which here is the tracer's wrappedNext.
      await new Promise(resolve => setImmediate(resolve))

      const errorEvent = events.find(e => e.label === 'error')
      assert.ok(errorEvent, 'the rejected promise should reach wrappedNext -> error')
      assert.strictEqual(errorEvent.data.error, failure)
      assert.strictEqual(errorEvent.data.req, req)
      assert.strictEqual(downstreamError, failure)
    })

    it('publishes next/finish once when a handler calls next() and then rejects', async () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const failure = new Error('late-rejection')
      const wrappedUse = wrapMethod(asyncErrorsUse)
      wrappedUse.call(router, '/foo', async function (req, res, next) {
        next()
        throw failure
      })

      const req = {}
      let downstreamCalls = 0
      router.stack[0].handle_request(req, {}, () => { downstreamCalls++ })

      await new Promise(resolve => setImmediate(resolve))

      // The clean `next()` finishes the span; the host's rejection pass calls the
      // same continuation again. The tracer must not re-tag or re-finish, but it
      // does surface the repeat so the plugin can annotate the request span.
      assert.deepStrictEqual(events.map(e => e.label), ['enter', 'next', 'finish', 'exit', 'repeat'])
      assert.strictEqual(events.at(-1).data.error, failure)
      assert.strictEqual(events.at(-1).data.req, req)
      assert.strictEqual(downstreamCalls, 2)
    })
  })

  describe('repeated continuation (double next)', () => {
    it('publishes the first repeat with the layer name and suppresses later repeats', () => {
      subscribeAll()
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', function named (req, res, next) {
        next()
        next()
        next('route')
      })

      router.stack[0].handle_request({}, {}, () => {})

      assert.deepStrictEqual(events.map(e => e.label), ['enter', 'next', 'finish', 'repeat', 'exit'])
      assert.strictEqual(events[3].data.name, 'named')
      assert.strictEqual(events[3].data.error, undefined)
    })
  })

  describe('legacy handle replacement (host without prototype dispatch)', () => {
    // express <4.6.0 has no `Layer.prototype.handle_request`; the router calls
    // `layer.handle` directly, so the handle is replaced in place.
    function legacyUse (path, handler) {
      this.stack.push({ handle: handler, path: '/foo', regexp: {} })
    }

    // Mirror express <4.6.0: catch outside the layer and route the throw through
    // the host's `next`, not the one passed to the layer.
    function legacyDispatch (layer, { req = {}, res = {}, error } = {}) {
      const hostNext = (nextError) => events.push({ label: 'host-next', error: nextError })
      try {
        if (error === undefined) {
          layer.handle(req, res, hostNext)
        } else {
          layer.handle(error, req, res, hostNext)
        }
      } catch (caught) {
        hostNext(caught)
      }
    }

    it('replaces layer.handle, preserves request arity, and traces the dispatch', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      function originalHandler (req, res, next) { next() }
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', originalHandler)

      const layer = router.stack[0]
      assert.notStrictEqual(layer.handle, originalHandler)
      assert.strictEqual(layer.handle.length, 3)

      const req = {}
      const downstreamNext = () => events.push({ label: 'downstream-next' })
      layer.handle(req, {}, downstreamNext)

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'downstream-next', 'exit',
      ])
      assertObjectContains(events[0].data, { name: 'originalHandler', req, route: '/foo', layer })
    })

    it('captures a multi-pattern route and publishes an error passed by a request handler', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('request-next-error')
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, ['/foo', '/bar'], function requestError (req, res, next) {
        next(failure)
      })

      legacyDispatch(router.stack[0])

      assert.strictEqual(events.find(event => event.label === 'enter').data.route, '/foo')
      assert.strictEqual(events.find(event => event.label === 'error').data.error, failure)
    })

    it('preserves error-handler arity (4) so the host still routes errors', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function errorHandler (error, req, res, next) { next() })

      const layer = router.stack[0]
      assert.strictEqual(layer.handle.length, 4)

      const req = {}
      layer.handle(new Error('e'), req, {}, () => {})

      const enterEvent = events.find(e => e.label === 'enter')
      assert.strictEqual(enterEvent.data.name, 'errorHandler')
      assert.strictEqual(enterEvent.data.req, req)
    })

    it('captures a multi-pattern route and publishes an error passed by an error handler', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('error-next-error')
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, ['/foo', '/bar'], function errorHandler (error, req, res, next) {
        next(failure)
      })

      legacyDispatch(router.stack[0], { error: new Error('upstream') })

      assert.strictEqual(events.find(event => event.label === 'enter').data.route, '/foo')
      assert.strictEqual(events.find(event => event.label === 'error').data.error, failure)
    })

    it('publishes error/next/finish/exit when a request handler throws and rethrows to the host', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('boom')
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function thrower (req, res, next) { throw failure })

      const req = {}
      legacyDispatch(router.stack[0], { req })

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'error', 'next', 'finish', 'exit', 'host-next',
      ])
      assert.strictEqual(events[1].data.error, failure)
      assert.strictEqual(events[1].data.req, req)
      assert.strictEqual(events.at(-1).error, failure)
    })

    it('publishes error/next/finish/exit when an error handler throws and rethrows to the host', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('throws-in-error-handler')
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function errorHandler (error, req, res, next) { throw failure })

      const req = {}
      legacyDispatch(router.stack[0], { req, error: new Error('upstream') })

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'error', 'next', 'finish', 'exit', 'host-next',
      ])
      assert.strictEqual(events[1].data.error, failure)
      assert.strictEqual(events[1].data.req, req)
      assert.strictEqual(events.at(-1).error, failure)
    })

    it('does not re-publish a finished lifecycle when a request handler calls next before throwing', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('throw-after-next')
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function nextThenThrow (req, res, next) {
        next()
        throw failure
      })

      legacyDispatch(router.stack[0])

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'host-next', 'exit', 'host-next',
      ])
      assert.strictEqual(events.at(-1).error, failure)
    })

    it('does not re-publish a finished lifecycle when an error handler calls next before throwing', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('throw-after-next')
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function nextThenThrow (error, req, res, next) {
        next()
        throw failure
      })

      legacyDispatch(router.stack[0], { error: new Error('upstream') })

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'host-next', 'exit', 'host-next',
      ])
      assert.strictEqual(events.at(-1).error, failure)
    })

    it('publishes the lifecycle once and surfaces a repeated native request next call', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const lateError = new Error('late')
      const wrappedUse = wrapMethod(legacyUse)
      /**
       * @param {object} req
       * @param {object} res
       * @param {Function} next
       */
      function doubleNext (req, res, next) {
        next()
        next(lateError)
      }
      wrappedUse.call(router, '/foo', doubleNext)

      legacyDispatch(router.stack[0])

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'host-next', 'repeat', 'host-next', 'exit',
      ])
      assert.strictEqual(events[4].data.name, 'doubleNext')
      assert.strictEqual(events[4].data.error, lateError)
      assert.strictEqual(events.at(-2).error, lateError)
    })

    it('publishes the lifecycle once and surfaces a repeated native error next call', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const lateError = new Error('late')
      const wrappedUse = wrapMethod(legacyUse)
      /**
       * @param {Error} error
       * @param {object} req
       * @param {object} res
       * @param {Function} next
       */
      function doubleNext (error, req, res, next) {
        next()
        next(lateError)
      }
      wrappedUse.call(router, '/foo', doubleNext)

      legacyDispatch(router.stack[0], { error: new Error('upstream') })

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'host-next', 'repeat', 'host-next', 'exit',
      ])
      assert.strictEqual(events[4].data.name, 'doubleNext')
      assert.strictEqual(events[4].data.error, lateError)
      assert.strictEqual(events.at(-2).error, lateError)
    })

    it('leaves handle pristine when the layer has a prototype dispatch method', () => {
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      function originalHandler (req, res, next) { next() }
      // `makeFakeUse` produces layers with `handle_request`, so the legacy
      // fallback must not touch them even though it is available.
      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', originalHandler)

      assert.strictEqual(router.stack[0].handle, originalHandler)
    })

    it('forwards through without tracing when enterChannel has no subscribers', () => {
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      let handlerRan = false
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function (req, res, next) {
        handlerRan = true
        next()
      })

      let nextCalled = false
      router.stack[0].handle({}, {}, () => { nextCalled = true })

      assert.strictEqual(handlerRan, true)
      assert.strictEqual(nextCalled, true)
      assert.strictEqual(events.length, 0)
    })

    it('forwards an error handler without tracing when enterChannel has no subscribers', () => {
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      let handlerRan = false
      const wrappedUse = wrapMethod(legacyUse)
      wrappedUse.call(router, '/foo', function (error, req, res, next) {
        handlerRan = true
        next()
      })

      let nextCalled = false
      router.stack[0].handle(new Error('upstream'), {}, {}, () => { nextCalled = true })

      assert.strictEqual(handlerRan, true)
      assert.strictEqual(nextCalled, true)
      assert.strictEqual(events.length, 0)
    })

    it('wraps __handle instead of handle for express-async-errors layers', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const originalHandle = (req, res, next) => next()
      function underscoreHandle (req, res, next) {
        events.push({ label: '__handle-called' })
        next()
      }

      const wrappedUse = wrapMethod(function use (path, handler) {
        this.stack.push({ handle: originalHandle, __handle: underscoreHandle, path: '/foo', regexp: {} })
      })
      wrappedUse.call(router, '/foo', () => {})

      const layer = router.stack[0]
      assert.strictEqual(layer.handle, originalHandle)
      assert.notStrictEqual(layer.__handle, underscoreHandle)

      layer.__handle({}, {}, () => {})

      assert.ok(events.find(e => e.label === '__handle-called'))
      assert.ok(events.find(e => e.label === 'enter'))
    })

    it('forwards an express-async-errors __handle without tracing when enterChannel has no subscribers', () => {
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      let handlerRan = false
      const wrappedUse = wrapMethod(function use (path, handler) {
        this.stack.push({
          handle: handler,
          __handle (req, res, next) {
            handlerRan = true
            next()
          },
          path: '/foo',
          regexp: {},
        })
      })
      wrappedUse.call(router, '/foo', () => {})

      let nextCalled = false
      router.stack[0].__handle({}, {}, () => { nextCalled = true })

      assert.strictEqual(handlerRan, true)
      assert.strictEqual(nextCalled, true)
      assert.strictEqual(events.length, 0)
    })

    it('captures a multi-pattern route and guards an express-async-errors error handler', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('late-error')
      const wrappedUse = wrapMethod(function use (path, handler) {
        this.stack.push({
          handle: handler,
          __handle (error, req, res, next) {
            next(failure)
            next()
          },
          path: '/foo',
          regexp: {},
        })
      })
      wrappedUse.call(router, ['/foo', '/bar'], function errorHandler (error, req, res, next) {})

      router.stack[0].__handle(new Error('upstream'), {}, {}, () => {})

      assert.strictEqual(events.find(event => event.label === 'enter').data.route, '/foo')
      assert.strictEqual(events.find(event => event.label === 'error').data.error, failure)
      assert.strictEqual(events.filter(event => event.label === 'finish').length, 1)
      assert.strictEqual(events.find(event => event.label === 'repeat').data.name, 'errorHandler')
    })

    it('publishes a synchronous express-async-errors throw before rethrowing', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const failure = new Error('express-async-errors-throw')
      const wrappedUse = wrapMethod(function use (path, handler) {
        this.stack.push({
          handle: handler,
          __handle () {
            throw failure
          },
          path: '/foo',
          regexp: {},
        })
      })
      wrappedUse.call(router, '/foo', () => {})

      assert.throws(() => router.stack[0].__handle({}, {}, () => {}), error => error === failure)
      assert.deepStrictEqual(events.map(event => event.label), [
        'enter', 'error', 'next', 'finish', 'exit',
      ])
    })

    it('publishes the lifecycle once and surfaces a repeated express-async-errors next call', () => {
      subscribeAll()
      const { wrapLegacyHandle } = createLayerDispatchWrappers(namespace)
      const wrapMethod = createWrapRouterMethod(namespace, compileRegex, wrapLegacyHandle)
      const router = { stack: [] }

      const lateError = new Error('late')
      const wrappedUse = wrapMethod(function use (path, handler) {
        this.stack.push({
          handle: handler,
          __handle (req, res, next) {
            next()
            next(lateError)
          },
          path: '/foo',
          regexp: {},
        })
      })
      wrappedUse.call(router, '/foo', () => {})

      router.stack[0].__handle({}, {}, error => events.push({ label: 'host-next', error }))

      assert.deepStrictEqual(events.map(e => e.label), [
        'enter', 'next', 'finish', 'host-next', 'repeat', 'host-next', 'exit',
      ])
      assert.strictEqual(events[4].data.error, lateError)
      assert.strictEqual(events.at(-2).error, lateError)
    })
  })

  describe('re-entrant error subscriber', () => {
    it('drops the re-entrant publish when an error subscriber re-runs the layer', () => {
      // enterChannel needs a subscriber or the layer dispatch takes the
      // no-subscriber fast path and never reaches wrapNext.
      const enterListener = () => {}
      enterChannel.subscribe(enterListener)
      subscriptions.push([enterChannel, enterListener])

      const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
      const router = { stack: [] }

      const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/foo' }))
      wrappedUse.call(router, '/foo', (req, res, next) => next(new Error('boom')))
      const layer = router.stack[0]

      // A subscriber that re-runs the same layer while handling the error loops
      // errorChannel -> subscriber -> next(error) -> errorChannel until the
      // stack overflows. The guard runs the subscriber once.
      let depth = 0
      const errorListener = () => {
        depth++
        if (depth > 50) return // safety stop: a regressed guard fails the assert, not the runner
        layer.handle_request({}, {}, () => {})
      }
      errorChannel.subscribe(errorListener)
      subscriptions.push([errorChannel, errorListener])

      layer.handle_request({}, {}, () => {})

      assert.strictEqual(depth, 1)
    })
  })

  describe('request-local matched patterns', () => {
    for (const errorHandler of [false, true]) {
      for (const pattern of ['/products/:id', /^\/products\/([^/]+)/]) {
        it(`captures ${pattern} for ${errorHandler ? 'error' : 'request'} dispatch`, () => {
          subscribeAll()
          const matchedRoute = Symbol('matchedRoute')
          const { wrapLayerRequest, wrapLayerError } = createLayerDispatchWrappers(namespace, matchedRoute)
          FakeLayer = makeLayerClass(wrapLayerRequest, wrapLayerError)
          const router = { stack: [] }
          const wrapMethod = createWrapRouterMethod(namespace, compileRegex)
          const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/users/1' }))
          const handler = errorHandler
            ? function handleError (error, req, res, next) { next(error) }
            : function handleRequest (req, res, next) { next() }
          wrappedUse.call(router, ['/users/:id', pattern], handler)

          const req = { [matchedRoute]: pattern }
          const layer = router.stack[0]
          if (errorHandler) {
            layer.handle_error(new Error('failure'), req, {}, () => {})
          } else {
            layer.handle_request(req, {}, () => {})
          }

          const expected = pattern instanceof RegExp ? `(${pattern})` : pattern
          assert.strictEqual(events.find(event => event.label === 'enter').data.route, expected)
        })
      }
    }
  })

  describe('router module hooks', () => {
    const version = '2.3.0'

    for (const errorHandler of [false, true]) {
      for (const pattern of ['/products/:id', /^\/products\/([^/]+)/]) {
        it(`captures ${pattern} with package-local symbols for ${errorHandler ? 'error' : 'request'} dispatch`, () => {
          const instrument = require('../src/helpers/instrument')
          const addHook = sinon.spy()
          const { createWrapRouterMethod } = proxyquire('../src/router', {
            './helpers/instrument': { ...instrument, addHook },
          })
          const hooks = addHook.getCalls()
          const [symbolsHook, layerHook] = ['router/lib/symbols.js', 'router/lib/layer.js'].map(moduleName => {
            const call = hooks.find(({ args: [options] }) => {
              return options.name === 'router' && matchesInstrumentation(options.name, version, moduleName, options)
            })
            assert.ok(call, `Missing hook for ${moduleName} on router ${version}`)
            return call.args[1]
          })
          const copies = ['/app/node_modules/router', '/app/node_modules/other/node_modules/router']
            .map(moduleBaseDir => ({ moduleBaseDir, matchedRoute: Symbol('matchedRoute') }))

          for (const { moduleBaseDir, matchedRoute } of copies) {
            const symbols = { matchedRoute }
            assert.strictEqual(symbolsHook(symbols, version, false, { moduleBaseDir }), symbols)
          }

          const enter = dc.channel('apm:router:middleware:enter')
          const listener = data => events.push(data)
          enter.subscribe(listener)
          subscriptions.push([enter, listener])

          for (const { moduleBaseDir, matchedRoute } of copies) {
            FakeLayer = makeLayerClass(original => original, original => original)
            FakeLayer.prototype.handleRequest = FakeLayer.prototype.handle_request
            FakeLayer.prototype.handleError = FakeLayer.prototype.handle_error
            assert.strictEqual(layerHook(FakeLayer, version, false, { moduleBaseDir }), FakeLayer)

            const router = { stack: [] }
            const wrapMethod = createWrapRouterMethod('router', compileRegex)
            const wrappedUse = wrapMethod(makeFakeUse({ layerPath: '/users/1' }))
            const failure = new Error('failure')
            const handler = errorHandler
              ? function handleError (error, req, res, next) { next(error) }
              : function handleRequest (req, res, next) { next() }
            wrappedUse.call(router, ['/users/:id', pattern], handler)

            const req = { params: {}, [matchedRoute]: pattern }
            const layer = router.stack[0]
            const next = sinon.spy()
            if (errorHandler) {
              layer.handleError(failure, req, {}, next)
              sinon.assert.calledOnceWithExactly(next, failure)
            } else {
              layer.handleRequest(req, {}, next)
              sinon.assert.calledOnceWithExactly(next)
            }

            const expected = pattern instanceof RegExp ? `(${pattern})` : pattern
            assert.strictEqual(events.at(-1).req, req)
            assert.strictEqual(events.at(-1).route, expected)
          }
          assert.strictEqual(events.length, copies.length)
        })
      }
    }
  })

  describe('router >=2 route registration', () => {
    const routeCreateCh = dc.channel('datadog:router:route:create')

    // Router 2.x shape, built per test since the hook wraps the prototype; verbs go through `route()`.
    function makeFakeRouter () {
      function FakeRouter (options = {}) {
        if (!(this instanceof FakeRouter)) return new FakeRouter(options)
        Object.assign(this, { caseSensitive: options.caseSensitive, strict: options.strict, stack: [] })
      }
      FakeRouter.prototype.handle = function handle () {}
      FakeRouter.prototype.route = function route (path) {
        const route = { path }
        this.stack.push({ route, handle () {} })
        return route
      }
      FakeRouter.prototype.use = function use (fn) { this.stack.push({ handle: fn }) }
      FakeRouter.prototype.get = function get (path) { this.route(path) }
      return FakeRouter
    }

    let Router

    beforeEach(() => {
      const instrument = require('../src/helpers/instrument')
      const addHook = sinon.spy()
      proxyquire('../src/router', { './helpers/instrument': { ...instrument, addHook } })
      const routerHook = addHook.getCalls().find(call => {
        return call.args[0].name === 'router' && call.args[0].versions[0] === '>=2' && !call.args[0].file
      }).args[1]
      Router = routerHook(makeFakeRouter())

      const listener = data => events.push(data)
      routeCreateCh.subscribe(listener)
      subscriptions.push([routeCreateCh, listener])
    })

    it('publishes the returned Route once with the default Router options', () => {
      const router = Router()
      const route = router.route('/items/:id')

      assert.strictEqual(route, router.stack.at(-1).route)
      assert.deepStrictEqual(events, [{ route, sensitive: false, strict: false }])
      assert.strictEqual(events[0].route, route)
    })

    it('publishes the caseSensitive and strict Router options', () => {
      const route = Router({ caseSensitive: true, strict: true }).route('/items/:id')

      assert.deepStrictEqual(events, [{ route, sensitive: true, strict: true }])
    })

    it('publishes once for router.get and not for router.use', () => {
      const router = Router()
      router.use(function middleware (req, res, next) { next() })
      assert.strictEqual(events.length, 0)

      router.get('/items/:id')
      assert.strictEqual(events.length, 1)
      assert.strictEqual(events[0].route, router.stack.at(-1).route)
    })
  })
})
