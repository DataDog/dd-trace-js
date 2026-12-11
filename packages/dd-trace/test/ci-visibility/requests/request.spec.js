'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')

const { describe, it, beforeEach, afterEach } = require('mocha')
const nock = require('nock')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')

const { httpsAgent } = require('../../../src/exporters/common/agents')

// The tests spy on and stub `http.request` after the transport loads, so they resolve it on each request.
const liveHttpClients = { getHttpClient: (protocol) => protocol === 'https:' ? https : http }

describe('ci-visibility/requests/request', () => {
  let clock
  let getHttpsProxyAgent
  let request
  let timeoutStub

  beforeEach(() => {
    getHttpsProxyAgent = sinon.stub().callsFake((url, agent) => agent)
    request = proxyquire('../../../src/ci-visibility/requests/request', {
      '../../exporters/common/http-clients': liveHttpClients,
      '../../exporters/common/proxy': { getHttpsProxyAgent },
    })
    clock = sinon.useFakeTimers({ now: 1_700_000_000_000, toFake: ['Date'] })

    // Collapse retry delays (5–7.5 s) to 0 ms so tests don't wait for real time,
    // while leaving small delays (res.setTimeout, 0-ms retries) unchanged.
    const realSetTimeout = setTimeout
    timeoutStub = sinon.stub(global, 'setTimeout').callsFake((fn, delay, ...args) => {
      return realSetTimeout(fn, delay > 100 ? 0 : delay, ...args)
    })
  })

  it('selects an HTTPS proxy agent for authenticated requests', (done) => {
    const url = new URL('https://intake.example/path')
    const options = {
      url,
      headers: {
        'DD-API-KEY': 'test-api-key',
      },
    }
    nock('https://intake.example').post('/path').reply(200, 'ok')

    request('{}', options, (error) => {
      sinon.assert.calledOnceWithExactly(getHttpsProxyAgent, sinon.match({
        ...options,
        headers: sinon.match.object,
      }), httpsAgent, true)
      done(error)
    })
  })

  it('keeps HTTPS requests without an API key direct', (done) => {
    nock('https://intake.example').post('/path').reply(200, 'ok')

    request('{}', { url: 'https://intake.example/path' }, (error) => {
      sinon.assert.notCalled(getHttpsProxyAgent)
      done(error)
    })
  })

  it('reports proxy selection errors without starting a request', () => {
    const error = new Error('invalid proxy URL')
    const requestSpy = sinon.spy(https, 'request')
    const callback = sinon.spy()
    getHttpsProxyAgent.throws(error)

    request('{}', {
      url: 'https://intake.example/path',
      headers: {
        'DD-API-KEY': 'test-api-key',
      },
    }, callback)

    requestSpy.restore()
    sinon.assert.calledOnceWithExactly(callback, error)
    sinon.assert.notCalled(requestSpy)
  })

  afterEach(() => {
    timeoutStub.restore()
    clock.restore()
    nock.cleanAll()
  })

  describe('statusCode preservation across retries', () => {
    it('should preserve 429 status code when the retry fails with a network error', (done) => {
      const networkError = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })

      // x-ratelimit-reset: '0' → reset is in the past → waitMs = max(0, 0 − Date.now()) = 0
      nock('http://localhost:8126')
        .post('/path')
        .reply(429, 'rate limited', { 'x-ratelimit-reset': '0' })
        .post('/path')
        .replyWithError(networkError)

      request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
        assert.ok(err)
        assert.strictEqual(statusCode, 429)
        done()
      })
    })

    it('should preserve 5xx status code when the retry fails with a network error', (done) => {
      const networkError = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })

      nock('http://localhost:8126')
        .post('/path')
        .reply(503, 'service unavailable')
        .post('/path')
        .replyWithError(networkError)

      request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
        assert.ok(err)
        assert.strictEqual(statusCode, 503)
        done()
      })
    })
  })

  it('should retry on a transient network error and succeed on the next attempt', (done) => {
    const networkError = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' })

    nock('http://localhost:8126')
      .post('/path')
      .replyWithError(networkError)
      .post('/path')
      .reply(200, 'ok')

    request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
      assert.strictEqual(err, null)
      assert.strictEqual(res, 'ok')
      assert.strictEqual(statusCode, 200)
      done()
    })
  })

  it('treats X-RateLimit-Reset as a duration in seconds', (done) => {
    nock('http://localhost:8126')
      .post('/path')
      .reply(429, 'rate limited', { 'x-ratelimit-reset': '5' })
      .post('/path')
      .reply(200, 'ok')

    request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
      try {
        assert.strictEqual(err, null)
        assert.strictEqual(res, 'ok')
        assert.strictEqual(statusCode, 200)
        assert.strictEqual(timeoutStub.calledWith(sinon.match.func, 5000), true)
      } catch (error) {
        return done(error)
      }
      done()
    })
  })

  for (const { name, getHeaders, expectedDelay } of [
    {
      name: 'uses Retry-After delay seconds',
      getHeaders: () => ({ 'retry-after': '3', 'x-ratelimit-reset': '5' }),
      expectedDelay: 3000,
    },
    {
      name: 'supports Retry-After HTTP dates',
      getHeaders: () => ({ 'retry-after': new Date(Date.now() + 5000).toUTCString() }),
      expectedDelay: 5000,
    },
    {
      name: 'supports legacy absolute X-RateLimit-Reset timestamps',
      getHeaders: () => ({ 'x-ratelimit-reset': String(Date.now() / 1000 + 5) }),
      expectedDelay: 5000,
    },
  ]) {
    it(name, (done) => {
      nock('http://localhost:8126')
        .post('/path')
        .reply(429, 'rate limited', getHeaders())
        .post('/path')
        .reply(200, 'ok')

      request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
        try {
          assert.strictEqual(err, null)
          assert.strictEqual(res, 'ok')
          assert.strictEqual(statusCode, 200)
          assert.strictEqual(timeoutStub.calledWith(sinon.match.func, expectedDelay), true)
        } catch (error) {
          return done(error)
        }
        done()
      })
    })
  }

  it('falls back to X-RateLimit-Reset when Retry-After is negative', (done) => {
    nock('http://localhost:8126')
      .post('/path')
      .reply(429, 'rate limited', {
        'retry-after': '-1',
        'x-ratelimit-reset': '5',
      })
      .post('/path')
      .reply(200, 'ok')

    request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
      try {
        assert.strictEqual(err, null)
        assert.strictEqual(res, 'ok')
        assert.strictEqual(statusCode, 200)
        assert.strictEqual(timeoutStub.calledWith(sinon.match.func, 5000), true)
      } catch (error) {
        return done(error)
      }
      done()
    })
  })

  it('does not retry a negative X-RateLimit-Reset delay', (done) => {
    nock('http://localhost:8126')
      .post('/path')
      .reply(429, 'rate limited', { 'x-ratelimit-reset': '-1' })

    request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
      try {
        assert.ok(err)
        assert.strictEqual(res, null)
        assert.strictEqual(statusCode, 429)
        assert.strictEqual(timeoutStub.called, false)
      } catch (error) {
        return done(error)
      }
      done()
    })
  })

  // A Windows named pipe URL object must reach http.request as a single
  // `//./pipe/<name>` socket path; the connection itself fails on the test host,
  // which is fine — we only pin the options the request was built with.
  it('derives the socket path for a Windows named pipe URL object', (done) => {
    const requestSpy = sinon.spy(http, 'request')

    request('{}', { url: new URL('unix://./pipe/datadog'), path: '/path' }, () => {
      requestSpy.restore()
      try {
        assert.ok(requestSpy.called)
        assert.strictEqual(requestSpy.getCall(0).args[0].socketPath, '//./pipe/datadog')
      } catch (error) {
        return done(error)
      }
      done()
    })
  })

  it('honors a custom HTTP method instead of always forcing POST', (done) => {
    const scope = nock('http://localhost:8126')
      .put('/path')
      .reply(200, 'updated')

    request('{}', { url: 'http://localhost:8126', path: '/path', method: 'PUT' }, (err, res, statusCode) => {
      try {
        assert.strictEqual(err, null)
        assert.strictEqual(res, 'updated')
        assert.strictEqual(statusCode, 200)
        assert.strictEqual(scope.isDone(), true)
      } catch (error) {
        return done(error)
      }
      done()
    })
  })

  it('propagates gzip decompression errors instead of returning an empty success body', (done) => {
    nock('http://localhost:8126')
      .post('/path')
      .reply(200, Buffer.from('not-valid-gzip'), { 'content-encoding': 'gzip' })

    request('{}', { url: 'http://localhost:8126', path: '/path' }, (err, res, statusCode) => {
      try {
        assert.ok(err instanceof Error)
        assert.strictEqual(res, null)
        assert.strictEqual(statusCode, 200)
      } catch (error) {
        return done(error)
      }
      done()
    })
  })

  it('settles once and retries when a response stream aborts mid-body', () => {
    timeoutStub.restore()
    clock.restore()
    clock = sinon.useFakeTimers({ now: 1_700_000_000_000 })

    const { EventEmitter } = require('node:events')
    const attempts = []
    const fakeHttp = {
      STATUS_CODES: http.STATUS_CODES,
      request: sinon.stub().callsFake((opts, onResponse) => {
        const req = new EventEmitter()
        req.socket = { destroy: sinon.spy() }
        req.destroy = sinon.spy()
        req.setTimeout = sinon.spy()
        req.write = sinon.spy()
        req.end = sinon.spy(() => {
          const res = new EventEmitter()
          res.statusCode = 200
          res.headers = {}
          res.setTimeout = sinon.spy()
          attempts.push({ req, res })
          onResponse(res)
        })
        return req
      }),
    }
    const stubbedRequest = proxyquire('../../../src/ci-visibility/requests/request', {
      '../../exporters/common/http-clients': { getHttpClient: () => fakeHttp },
      '../../exporters/common/proxy': { getHttpsProxyAgent },
    })

    const callback = sinon.spy()
    stubbedRequest('{}', { url: 'http://localhost:8126', path: '/path', timeout: 50 }, callback)

    // First attempt aborts mid-body and also emits a trailing error + end.
    attempts[0].res.emit('aborted')
    attempts[0].res.emit('error', new Error('stream error'))
    attempts[0].res.emit('end')
    attempts[0].req.emit('error', new Error('socket hang up'))

    assert.strictEqual(attempts.length, 1)
    clock.tick(10_000)
    assert.strictEqual(attempts.length, 2)

    attempts[1].res.emit('data', Buffer.from('recovered'))
    attempts[1].res.emit('end')
    // Duplicate error after settlement must not re-invoke callback.
    attempts[1].req.emit('error', new Error('late error'))

    sinon.assert.calledOnceWithExactly(callback, null, 'recovered', 200)
  })

  it('destroys the request and settles once when response timeout fires', () => {
    timeoutStub.restore()
    clock.restore()
    clock = sinon.useFakeTimers({ now: 1_700_000_000_000 })

    const { EventEmitter } = require('node:events')
    const attempts = []
    const fakeHttp = {
      STATUS_CODES: http.STATUS_CODES,
      request: sinon.stub().callsFake((opts, onResponse) => {
        const req = new EventEmitter()
        req.socket = { destroy: sinon.spy() }
        req.destroy = sinon.spy((err) => {
          if (err) req.emit('error', err)
        })
        req.setTimeout = sinon.spy()
        req.write = sinon.spy()
        req.end = sinon.spy(() => {
          const res = new EventEmitter()
          res.statusCode = 200
          res.headers = {}
          res.setTimeout = sinon.spy((ms, cb) => {
            res._onTimeout = cb
          })
          attempts.push({ req, res })
          onResponse(res)
        })
        return req
      }),
    }
    const stubbedRequest = proxyquire('../../../src/ci-visibility/requests/request', {
      '../../exporters/common/http-clients': { getHttpClient: () => fakeHttp },
      '../../exporters/common/proxy': { getHttpsProxyAgent },
    })

    const callback = sinon.spy()
    stubbedRequest('{}', { url: 'http://localhost:8126', path: '/path', timeout: 50 }, callback)

    assert.strictEqual(typeof attempts[0].res._onTimeout, 'function')
    attempts[0].res._onTimeout()
    sinon.assert.calledOnce(attempts[0].req.destroy)

    assert.strictEqual(attempts.length, 1)
    clock.tick(10_000)
    assert.strictEqual(attempts.length, 2)

    attempts[1].res._onTimeout()
    sinon.assert.calledOnce(callback)
    assert.strictEqual(callback.firstCall.args[0].code, 'ETIMEDOUT')
    assert.strictEqual(callback.firstCall.args[1], null)
  })
})
