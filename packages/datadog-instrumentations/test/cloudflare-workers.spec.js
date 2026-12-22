'use strict'

const assert = require('node:assert/strict')

const dc = require('dc-polyfill')
const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../dd-trace/test/setup/core')

const { storage } = require('../../datadog-core')
const requests = require('../src/helpers/fetch-requests')

const { channel } = dc
const legacyStorage = storage('legacy')

describe('cloudflare-workers', () => {
  const executionContext = {}
  const channels = {
    start: channel('apm:http:server:request:start'),
    exit: channel('apm:http:server:request:exit'),
    finish: channel('apm:http:server:request:finish'),
    error: channel('apm:fetch-server:request:error'),
    cancel: channel('apm:fetch-server:request:cancel'),
  }

  let events
  let subscribers
  let warn
  let wrapGetBuiltinModule
  let wrapWorker

  beforeEach(() => {
    events = []
    warn = sinon.stub()
    ;({ wrapGetBuiltinModule, wrapWorker } = proxyquire('../src/cloudflare-workers', {
      '../../dd-trace/src/log/writer': { warn },
    }))

    // The HTTP plugin keeps the span in the store between the start and the exit of a request.
    subscribers = {
      start: () => legacyStorage.enterWith({}),
      exit: () => legacyStorage.enterWith(undefined),
      finish: () => {},
      error: () => {},
      cancel: () => {},
    }
    for (const [name, handle] of Object.entries(subscribers)) {
      subscribers[name] = message => {
        events.push({ name, message, statusCode: message.res?.statusCode })
        handle()
      }
      channels[name].subscribe(subscribers[name])
    }
  })

  afterEach(() => {
    for (const [name, subscriber] of Object.entries(subscribers)) channels[name].unsubscribe(subscriber)
  })

  /**
   * @param {Function} fetch
   * @param {Request} [request]
   */
  function dispatch (
    fetch,
    request = new Request('https://example.com/users/1?q=2', { headers: { 'x-test': 'yes' } })
  ) {
    return wrapWorker({ fetch }, () => {}).fetch(request, {}, executionContext)
  }

  it('returns the same handler, calling the original with everything it gets', async () => {
    const response = new Response('ok')
    const fetch = sinon.stub().resolves(response)
    const onRequest = sinon.stub()
    const handler = { fetch, scheduled () {} }
    const { scheduled } = handler
    const request = new Request('https://example.com/')
    const env = {}

    const wrapped = wrapWorker(handler, onRequest)
    sinon.assert.notCalled(onRequest)
    const result = await wrapped.fetch(request, env, executionContext)

    assert.strictEqual(wrapped, handler)
    assert.strictEqual(wrapped.scheduled, scheduled)
    assert.strictEqual(result, response)
    sinon.assert.calledOnceWithExactly(fetch, request, env, executionContext)
    sinon.assert.calledOn(fetch, handler)
    sinon.assert.callOrder(onRequest, fetch)
  })

  it('publishes a request in the terms of an HTTP server', async () => {
    let req
    await dispatch(async request => {
      req = requests.get(request)
      return new Response('created', { status: 201, headers: { 'content-type': 'text/plain' } })
    })

    assert.deepStrictEqual(events.map(({ name, statusCode }) => [name, statusCode]),
      [['start', 200], ['exit', 200], ['finish', 201]])
    assert.deepStrictEqual(req, {
      method: 'GET',
      url: '/users/1?q=2',
      headers: { host: 'example.com', 'x-test': 'yes' },
      socket: { encrypted: true },
      cloudflare: { ctx: executionContext },
    })
    for (const { message } of events) assert.strictEqual(message.req, req)
    assert.deepStrictEqual(events[2].message.res.getHeaders(), { 'content-type': 'text/plain' })
  })

  it('keeps the host header of the request', async () => {
    await dispatch(() => new Response(), {
      method: 'GET', url: 'http://10.0.0.1/', headers: new Headers({ host: 'example.com' }),
    })

    assert.strictEqual(events[0].message.req.headers.host, 'example.com')
    assert.strictEqual(events[0].message.req.socket.encrypted, false)
  })

  it('finishes synchronous responses before the request exits', () => {
    const response = new Response()

    assert.strictEqual(dispatch(() => response), response)
    assert.deepStrictEqual(events.map(({ name }) => name), ['start', 'finish', 'exit'])
  })

  for (const [kind, fail] of [
    ['throws', error => { throw error }],
    ['rejects', error => Promise.reject(error)],
  ]) {
    it(`reports the error of a handler that ${kind}, and leaves it to the runtime`, async () => {
      const error = new Error('boom')

      await assert.rejects(async () => dispatch(() => fail(error)), actual => actual === error)

      const { message } = events.find(({ name }) => name === 'error')
      assert.strictEqual(message.error, error)
      assert.strictEqual(message.req, events[0].message.req)
      assert.strictEqual(events.find(({ name }) => name === 'finish').statusCode, 500)
    })
  }

  it('reports the runtime error that anything but a response causes', async () => {
    assert.strictEqual(await dispatch(async () => 'not a response'), 'not a response')
    assert.strictEqual(events.at(-1).statusCode, 500)
  })

  it('copies the response only for headers added by the tracer', async () => {
    const original = Response.redirect('https://example.com/other', 302)
    const addHeader = ({ res }) => res.setHeader('x-added', 'yes')
    channels.finish.subscribe(addHeader)

    try {
      const response = await dispatch(async () => original)

      assert.notStrictEqual(response, original)
      assert.strictEqual(response.status, 302)
      assert.deepStrictEqual(Object.fromEntries(response.headers), {
        location: 'https://example.com/other', 'x-added': 'yes',
      })
      assert.strictEqual(original.headers.has('x-added'), false)
    } finally {
      channels.finish.unsubscribe(addHeader)
    }
  })

  it('publishes nothing for requests the application passes to its own handler', async () => {
    const handler = wrapWorker({
      async fetch (request, env, ctx) {
        if (request.url.endsWith('/inner')) return new Response('inner')
        return handler.fetch(new Request('https://example.com/inner'), env, ctx)
      },
    }, () => {})

    const response = await handler.fetch(new Request('https://example.com/outer'), {}, executionContext)

    assert.strictEqual(await response.text(), 'inner')
    assert.deepStrictEqual(events.map(({ name }) => name), ['start', 'exit', 'finish'])
    assert.strictEqual(events[0].message.req.url, '/outer')
  })

  describe('when the client disconnects', () => {
    let client
    let clock
    let ctx

    beforeEach(() => {
      client = new AbortController()
      clock = sinon.useFakeTimers({ toFake: ['setTimeout'] })
      ctx = { waitUntil: sinon.stub() }
    })

    afterEach(() => {
      clock.restore()
    })

    /**
     * Sends a request to a handler that never responds.
     *
     * @param {PromiseLike<unknown>[]} work What the handler calls `waitUntil()` with
     */
    function sendRequest (...work) {
      const request = new Request('https://example.com/', { signal: client.signal })
      wrapWorker({
        fetch (request, env, ctx) {
          for (const promise of work) ctx.waitUntil(promise)
          return new Promise(() => {})
        },
      }, () => {}).fetch(request, {}, ctx)
      return request
    }

    const getEvents = () => events.map(({ name }) => name)

    it('finishes the request, and cancels it once the application has handled the event', async () => {
      const request = sendRequest()
      request.signal.addEventListener('abort', async () => {
        await undefined
        events.push({ name: 'handled' })
      })

      client.abort()
      await clock.tickAsync(0)

      assert.deepStrictEqual(getEvents(), ['start', 'exit', 'finish', 'handled', 'cancel'])
      assert.strictEqual(events.at(-1).message.req, events[0].message.req)
    })

    it('cancels the request once nothing is left that waitUntil() was called with', async () => {
      let resolveFirst
      let rejectSecond
      const first = new Promise(resolve => { resolveFirst = resolve })
      const second = new Promise((resolve, reject) => { rejectSecond = reject })
      const { waitUntil } = ctx
      sendRequest(first, second)
      assert.strictEqual(waitUntil.args[0][0], first)
      assert.strictEqual(waitUntil.args[1][0], second)
      sinon.assert.alwaysCalledOn(waitUntil, ctx)

      client.abort()
      resolveFirst()
      await clock.tickAsync(0)
      assert.deepStrictEqual(getEvents(), ['start', 'exit', 'finish'])

      rejectSecond(new Error('boom'))
      await clock.tickAsync(0)
      assert.deepStrictEqual(getEvents(), ['start', 'exit', 'finish', 'cancel'])
    })

    it('starts queries that waitUntil() is called with only once', async () => {
      const query = { then: sinon.spy(resolve => resolve()) }
      // As the runtime does.
      ctx.waitUntil = promise => { Promise.resolve(promise) }

      sendRequest(query)
      await clock.tickAsync(0)

      sinon.assert.calledOnce(query.then)
    })

    it('does not cancel requests of clients that stay', async () => {
      sendRequest(Promise.resolve())

      await clock.tickAsync(0)

      assert.deepStrictEqual(getEvents(), ['start', 'exit'])
    })
  })

  it('leaves requests alone while nothing subscribes', () => {
    for (const [name, subscriber] of Object.entries(subscribers)) channels[name].unsubscribe(subscriber)
    const response = new Response()

    assert.strictEqual(dispatch(() => response, { url: 'not a URL' }), response)
  })

  for (const handler of [undefined, null, {}, { fetch: 'not a function' }, class WorkerEntrypoint {}]) {
    it(`warns about ${handler?.name ?? JSON.stringify(handler)}, which has no fetch handler`, () => {
      const onRequest = sinon.stub()

      assert.strictEqual(wrapWorker(handler, onRequest), handler)

      sinon.assert.calledOnceWithExactly(warn,
        'DATADOG TRACER DIAGNOSTIC - withDatadog() only traces objects with a fetch() handler.')
    })
  }

  describe('wrapGetBuiltinModule()', () => {
    // Node.js 18 doesn't have the function.
    const original = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule')

    beforeEach(() => {
      Object.defineProperty(process, 'getBuiltinModule', {
        configurable: true,
        value: name => `native ${name}`,
        writable: true,
      })
    })

    afterEach(() => {
      // eslint-disable-next-line n/no-unsupported-features/node-builtins
      delete process.getBuiltinModule
      if (original) Object.defineProperty(process, 'getBuiltinModule', original)
    })

    it('only replaces diagnostics channels, with those of the tracer', () => {
      wrapGetBuiltinModule()

      // eslint-disable-next-line n/no-unsupported-features/node-builtins
      const { getBuiltinModule } = process
      assert.strictEqual(getBuiltinModule('diagnostics_channel'), dc)
      assert.strictEqual(getBuiltinModule('node:diagnostics_channel'), dc)
      assert.strictEqual(getBuiltinModule('node:fs'), 'native node:fs')
    })
  })
})
