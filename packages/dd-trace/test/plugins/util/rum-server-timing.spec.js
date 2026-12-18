'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

require('../../setup/core')
const { USER_REJECT } = require('../../../../../ext/priority')
const { addRumServerTiming, isDocumentNavigation, isPrivateResponse } =
  require('../../../src/plugins/util/rum-server-timing')

const NOW = 1797600000000
const METRICS = new RegExp(`^traceparent;desc="00-([0-9a-f]{32})-([0-9a-f]{16})-01", dd-trace-time;desc="${NOW}"$`)
const PRIVATE_HTML = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache, no-store' }

function createResponse (initialHeaders = {}) {
  const headers = { ...initialHeaders }
  return {
    headersSent: false,
    headers,
    getHeader: name => headers[name],
    setHeader: (name, value) => { headers[name] = value },
  }
}

describe('plugins/util/rum-server-timing', () => {
  let tracer
  let req
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers({ now: NOW, toFake: ['Date'] })
    tracer = require('../../..').init({ plugins: false })
    req = { method: 'GET', headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } }
  })

  afterEach(() => {
    clock.restore()
  })

  it('adds the trace context and parents the root span under the reserved span id', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse(PRIVATE_HTML)

    assert.strictEqual(addRumServerTiming({ req, res, span }, 200), undefined)

    const match = METRICS.exec(res.headers['server-timing'])
    assert.ok(match, res.headers['server-timing'])
    assert.strictEqual(match[1], span.context().toTraceId(true))
    assert.strictEqual(match[2], span.context()._parentId.toString(16).padStart(16, '0'))
    assert.strictEqual(span.context()._isRumDocumentChild, true)
    span.finish()
  })

  it('returns a copy of writeHead headers that already carry Server-Timing', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse()
    const headers = Object.freeze({ ...PRIVATE_HTML, 'Server-Timing': 'db;dur=53' })

    const updated = addRumServerTiming({ req, res, span }, 200, headers)
    assert.ok(updated)

    assert.strictEqual(headers['Server-Timing'], 'db;dur=53')
    assert.match(updated['Server-Timing'], /^db;dur=53, traceparent;desc="00-/)
    assert.strictEqual(res.headers['server-timing'], undefined)
    span.finish()
  })

  it('appends to Server-Timing in flat and tuple writeHead header arrays', () => {
    const flat = ['Content-Type', 'text/html', 'Cache-Control', 'no-store', 'Server-Timing', 'db;dur=53']
    const tuples = [['Content-Type', 'text/html'], ['Cache-Control', 'no-store'], ['Server-Timing', 'db;dur=53']]

    const span = tracer.startSpan('web.request')
    const updatedFlat = addRumServerTiming({ req, res: createResponse(), span }, 200, flat)
    assert.ok(updatedFlat)
    assert.match(updatedFlat[5], /^db;dur=53, traceparent;desc="00-/)
    assert.strictEqual(flat[5], 'db;dur=53')
    span.finish()

    const other = tracer.startSpan('web.request')
    const updatedTuples = addRumServerTiming({ req, res: createResponse(), span: other }, 200, tuples)
    assert.ok(updatedTuples)
    assert.match(updatedTuples[2][1], /^db;dur=53, traceparent;desc="00-/)
    assert.strictEqual(tuples[2][1], 'db;dur=53')
    other.finish()
  })

  it('adds Server-Timing to writeHead header arrays without calling setHeader', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse()
    const tuples = [['Content-Type', 'text/html'], ['Cache-Control', 'no-store']]

    const updated = addRumServerTiming({ req, res, span }, 200, tuples)
    assert.ok(updated)

    assert.strictEqual(updated.length, 3)
    assert.strictEqual(updated[2][0], 'server-timing')
    assert.match(updated[2][1], METRICS)
    assert.strictEqual(tuples.length, 2)
    assert.deepStrictEqual(res.headers, {})
    span.finish()
  })

  it('appends to an existing Server-Timing header set as an array', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse({ ...PRIVATE_HTML, 'server-timing': ['db;dur=53', 'cache;desc=miss'] })

    addRumServerTiming({ req, res, span }, 200)

    const value = res.headers['server-timing']
    assert.deepStrictEqual(value.slice(0, 2), ['db;dur=53', 'cache;desc=miss'])
    assert.match(value[2], METRICS)
    span.finish()
  })

  it('refreshes the trace context on a 304 revalidation of a document', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse({ etag: '"abc"', 'cache-control': 'no-cache' })

    addRumServerTiming({ req, res, span }, 304)

    assert.match(res.headers['server-timing'], METRICS)
    span.finish()
  })

  it('replaces the stored trace context on a 304 for a dropped trace', () => {
    const span = tracer.startSpan('web.request')
    span.context()._sampling.priority = USER_REJECT
    const res = createResponse({ etag: '"abc"', 'cache-control': 'no-cache' })

    addRumServerTiming({ req, res, span }, 304)

    assert.strictEqual(res.headers['server-timing'], 'dd-trace-time;desc="0"')
    assert.strictEqual(span.context()._parentId, null)
    span.finish()
  })

  it('skips responses whose headers were already sent', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse(PRIVATE_HTML)
    res.headersSent = true

    addRumServerTiming({ req, res, span }, 200)

    assert.strictEqual(res.headers['server-timing'], undefined)
    span.finish()
  })

  it('skips responses that are not HTML', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse({ ...PRIVATE_HTML, 'content-type': 'application/json' })

    addRumServerTiming({ req, res, span }, 200)

    assert.strictEqual(res.headers['server-timing'], undefined)
    span.finish()
  })

  it('skips responses a shared cache may store', () => {
    const span = tracer.startSpan('web.request')
    const res = createResponse({ 'content-type': 'text/html', 'cache-control': 'max-age=60' })

    addRumServerTiming({ req, res, span }, 200)

    assert.strictEqual(res.headers['server-timing'], undefined)
    assert.strictEqual(span.context()._parentId, null)
    span.finish()
  })

  it('skips traces that continue an upstream trace', () => {
    const parent = tracer.startSpan('upstream')
    const span = tracer.startSpan('web.request', { childOf: parent })
    const res = createResponse(PRIVATE_HTML)

    addRumServerTiming({ req, res, span }, 200)

    assert.strictEqual(res.headers['server-timing'], undefined)
    span.finish()
    parent.finish()
  })

  it('skips dropped traces', () => {
    const span = tracer.startSpan('web.request')
    span.context()._sampling.priority = USER_REJECT
    const res = createResponse(PRIVATE_HTML)

    addRumServerTiming({ req, res, span }, 200)

    assert.strictEqual(res.headers['server-timing'], undefined)
    assert.strictEqual(span.context()._parentId, null)
    span.finish()
  })

  describe('isDocumentNavigation', () => {
    const cases = [
      [{ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }, true],
      [{ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }, false],
      [{ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'no-cors' }, false],
      [{ accept: 'text/html,application/xhtml+xml' }, false],
      [{ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-purpose': 'prefetch' }, false],
      [{ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-purpose': 'prefetch;prerender' }, false],
      [{ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', purpose: 'prefetch' }, false],
    ]

    for (const [headers, expected] of cases) {
      it(`returns ${expected} for ${JSON.stringify(headers)}`, () => {
        assert.strictEqual(isDocumentNavigation({ method: 'GET', headers }), expected)
      })
    }

    it('returns false for methods other than GET', () => {
      assert.strictEqual(isDocumentNavigation({ method: 'POST', headers: req.headers }), false)
    })
  })

  describe('isPrivateResponse', () => {
    const cases = [
      [{}, false],
      [{ 'cache-control': 'no-store' }, true],
      [{ 'cache-control': 'no-cache' }, true],
      [{ 'cache-control': 'Private, Max-Age=60' }, true],
      [{ 'cache-control': 'public, no-cache' }, true],
      [{ 'cache-control': ['private', 'max-age=60'] }, true],
      [{ 'cache-control': 'max-age=60' }, false],
      [{ 'cache-control': 'public, max-age=60' }, false],
      [{ 'cache-control': 'no-cache="set-cookie", max-age=60' }, false],
      [{ 'cache-control': 'private="set-cookie", max-age=60' }, false],
      [{ 'cache-control': 'no-store, s-maxage=600' }, false],
      [{ 'cache-control': 'private', 'cdn-cache-control': 'max-age=60' }, false],
      [{ 'cache-control': 'private', 'surrogate-control': 'max-age=60' }, false],
    ]

    for (const [headers, expected] of cases) {
      it(`returns ${expected} for ${JSON.stringify(headers)}`, () => {
        assert.strictEqual(isPrivateResponse(createResponse(headers)), expected)
      })
    }

    it('reads the writeHead headers before the response headers', () => {
      const res = createResponse({ 'cache-control': 'public' })
      assert.strictEqual(isPrivateResponse(res, { 'Cache-Control': 'no-store' }), true)
    })

    it('reads every Cache-Control entry of the writeHead headers', () => {
      const res = createResponse()
      assert.strictEqual(isPrivateResponse(res, ['Cache-Control', 's-maxage=600', 'Cache-Control', 'private']), false)
      const tuples = [['cache-control', 'private'], ['Cache-Control', 's-maxage=600']]
      assert.strictEqual(isPrivateResponse(res, tuples), false)
      assert.strictEqual(isPrivateResponse(res, { 'cache-control': 's-maxage=600', 'Cache-Control': 'private' }), false)
    })
  })
})
