'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { inspect } = require('node:util')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

const { clearCache } = require('../../src/agent/info')
const Client = require('../../src/aiguard/client')
const { AIGuardClientError } = require('../../src/aiguard/errors')
const log = require('../../src/log')
const metrics = require('../../src/telemetry/metrics').manager.namespace('ai_guard')

const messages = [{ role: 'user', content: 'Hello' }]
const meta = { service: 'test' }
const allow = JSON.stringify({ data: { attributes: { action: 'ALLOW' } } })
const path = '/prefix/ai_guard/proxy/api/v2/ai-guard/evaluate'

describe('AI Guard Agent transport', () => {
  let server
  let url
  let requests
  let info
  let evaluate
  let count

  function client (keys = {}) {
    return new Client({
      DD_API_KEY: undefined,
      DD_APP_KEY: undefined,
      ...keys,
      agent: { DD_SITE: 'datadoghq.com', DD_TRACE_AGENT_URL: new URL(url) },
      aiguard: { DD_AI_GUARD_ENDPOINT: `${url}direct`, DD_AI_GUARD_TIMEOUT: 1000 },
    })
  }

  beforeEach(async () => {
    requests = []
    metrics.reset()
    count = sinon.spy(metrics, 'count')
    info = res => res.end(JSON.stringify({ endpoints: ['ai_guard/proxy/'] }))
    evaluate = res => res.end(allow)
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.once('end', () => {
        requests.push({ method: req.method, url: req.url, headers: req.headers, body })
        if (req.url === '/prefix/info') info(res)
        else evaluate(res)
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    url = `http://127.0.0.1:${address.port}/prefix/`
  })

  afterEach(async () => {
    sinon.restore()
    metrics.reset()
    clearCache()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  it('shares discovery across clients and never forwards partial credentials or uses a direct override', async () => {
    const clients = [client(), client({ DD_API_KEY: 'api' }), client({ DD_APP_KEY: 'app', DD_API_KEY: '' })]
    assert.equal(requests.length, 0)
    const results = await Promise.all(clients.map(c => c.evaluate(messages, meta)))
    assert.deepEqual(results.map(r => r.action), ['ALLOW', 'ALLOW', 'ALLOW'])
    assert.deepEqual(requests.map(r => r.url), ['/prefix/info', path, path, path])
    assert.deepEqual(requests.map(r => r.method), ['GET', 'POST', 'POST', 'POST'])
    for (const { headers, method, body } of requests) {
      assert.equal(headers['dd-api-key'], undefined)
      assert.equal(headers['dd-application-key'], undefined)
      if (method === 'POST') {
        assert.deepEqual(JSON.parse(body), { data: { attributes: { messages, meta } } })
        assert.equal(headers['dd-ai-guard-language'], 'nodejs')
        assert.equal(headers['dd-ai-guard-source'], 'SDK')
      }
    }
    const series = metrics.metrics.toJSON()?.series
    assert.ok(series)
    const transport = series.find(s => s.metric === 'transport')
    assert.equal(transport.type, 'gauge')
    assert.deepEqual(transport.tags, ['transport:agent'])
    assert.deepEqual(transport.points.map(point => point[1]), [1])
    const attempts = series.find(s => s.metric === 'agent.requests')
    assert.equal(attempts.type, 'count')
    assert.deepEqual(attempts.points.map(point => point[1]), [3])
    sinon.assert.calledThrice(count.withArgs('agent.requests', {
      status_code: '200', error_type: 'none', agent_error: 'none',
    }))
  })

  for (const invalid of ['null', 'false', '[]', '"not an object"']) {
    it(`retries discovery immediately after /info returns ${invalid}`, async () => {
      const c = client()
      const available = info
      info = res => res.end(invalid)
      await assert.rejects(c.evaluate(messages, meta), { name: 'AIGuardClientError' })
      info = available
      assert.equal((await c.evaluate(messages, meta)).action, 'ALLOW')
      assert.deepEqual(requests.map(r => r.url), ['/prefix/info', '/prefix/info', path])
    })
  }

  for (const status of [200, 404]) {
    it(`backs off for one minute when /info returns ${status} without a route`, async () => {
      const clock = sinon.useFakeTimers({ toFake: ['Date'] })
      const c = client()
      const available = info
      info = res => res.writeHead(status).end('{"endpoints":["/ai_guard/proxy/other"]}')
      await assert.rejects(c.evaluate(messages, meta), /DD_API_KEY and DD_APP_KEY/)
      info = available
      clock.tick(59_999)
      await assert.rejects(c.evaluate(messages, meta), { name: 'AIGuardClientError' })
      sinon.assert.notCalled(count.withArgs('agent.requests'))
      clock.tick(1)
      assert.equal((await c.evaluate(messages, meta)).action, 'ALLOW')
      assert.deepEqual(requests.map(r => r.url), ['/prefix/info', '/prefix/info', path])
    })
  }

  it('retries transient discovery failures without exposing the URL or error body', async () => {
    const debug = sinon.spy(log, 'debug')
    const available = info
    url = url.replace('http://', 'http://user:private-value@')
    const c = client()
    info = res => res.writeHead(503).end('private-value')
    await assert.rejects(c.evaluate(messages, meta), error => {
      assert.ok(error instanceof Error)
      assert.equal(error.name, 'AIGuardClientError')
      assert.doesNotMatch(inspect(error), /private-value/)
      return true
    })
    assert.doesNotMatch(inspect(debug.args), /private-value/)
    info = available
    assert.equal((await c.evaluate(messages, meta)).action, 'ALLOW')
    assert.deepEqual(requests.map(r => r.url), ['/prefix/info', '/prefix/info', path])
  })

  it('releases all callers on an aborted discovery and retries on the next call', async () => {
    const controller = new AbortController()
    const timeout = sinon.stub(AbortSignal, 'timeout').callThrough()
    timeout.onFirstCall().returns(controller.signal)
    const available = info
    info = () => controller.abort()
    const c = client()
    await Promise.all([c, client()].map(c => assert.rejects(c.evaluate(messages, meta), /Agent/)))
    info = available
    assert.equal((await c.evaluate(messages, meta)).action, 'ALLOW')
    assert.deepEqual(requests.map(r => r.url), ['/prefix/info', '/prefix/info', path])
  })

  it('keeps a snapshot of the request while discovery is pending', async () => {
    const input = [{ ...messages[0] }]
    const result = client().evaluate(input, meta)
    input[0].content = 'Changed'
    await result
    assert.deepEqual(JSON.parse(requests[1].body).data.attributes.messages, messages)
  })

  it('counts a dropped connection once, without replaying or forgetting the route', async () => {
    const c = client()
    evaluate = res => res.destroy()
    await assert.rejects(c.evaluate(messages, meta), /network_error/)
    sinon.assert.calledOnceWithExactly(count.withArgs('agent.requests'), 'agent.requests', {
      status_code: 'none', error_type: 'network_error', agent_error: 'none',
    })
    evaluate = res => res.end(allow)
    assert.equal((await c.evaluate(messages, meta)).action, 'ALLOW')
    assert.deepEqual(requests.map(r => r.url), ['/prefix/info', path, path])
  })

  for (const status of [200, 502]) {
    it(`does not echo malformed Agent response data on ${status}`, async () => {
      evaluate = res => res.writeHead(status).end('s3nsitive')
      await assert.rejects(client().evaluate(messages, meta), error => {
        assert.ok(error instanceof AIGuardClientError)
        assert.doesNotMatch(inspect(error), /s3nsitive/)
        assert.equal(error.telemetryType, status === 200 ? 'bad_response' : 'bad_status')
        return true
      })
    })
  }

  it('invalidates only unversioned 404s without replaying a request', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['Date'] })
    const c = client()
    evaluate = res => res.writeHead(404, { 'Datadog-Agent-Version': '7.79.0' }).end('{}')
    await assert.rejects(c.evaluate(messages, meta), /status 404/)
    evaluate = res => res.writeHead(404).end('not found')
    await assert.rejects(c.evaluate(messages, meta), /no longer serves/)
    await assert.rejects(client().evaluate(messages, meta), /DD_API_KEY/)
    assert.deepEqual(requests.map(r => r.url), ['/prefix/info', path, path])
    clock.tick(60_000)
    evaluate = res => res.end(allow)
    assert.equal((await c.evaluate(messages, meta)).action, 'ALLOW')
    assert.deepEqual(requests.map(r => r.url), ['/prefix/info', path, path, '/prefix/info', path])
  })

  for (const status of [401, 403]) {
    it(`preserves forwarded API errors and the Agent credential diagnostic on ${status}`, async () => {
      const errors = [{ status: String(status), code: 'insufficient_scope', title: 'Access denied' }]
      evaluate = res => res.writeHead(status, { 'Datadog-Agent-Version': '7.79.0' }).end(JSON.stringify({ errors }))
      await assert.rejects(client().evaluate(messages, meta), {
        name: 'AIGuardClientError', message: /Agent's credentials/, telemetryType: 'bad_status', errors,
      })
      assert.deepEqual(requests.map(r => r.url), ['/prefix/info', path])
    })

    it(`identifies rejected Agent credentials on ${status} even without JSON`, async () => {
      evaluate = res => res.writeHead(status).end('not authorized')
      await assert.rejects(client().evaluate(messages, meta), {
        name: 'AIGuardClientError', message: /Agent's credentials/, telemetryType: 'bad_status',
      })
      assert.deepEqual(requests.map(r => r.url), ['/prefix/info', path])
    })
  }

  it('reports bounded per-response Agent error metadata', async () => {
    const c = client()
    evaluate = res => res.writeHead(413, { 'Datadog-Agent-Proxy-Error': 'payload_too_large' }).end('{}')
    await assert.rejects(c.evaluate(messages, meta), /413/)
    evaluate = res => res.writeHead(418, { 'Datadog-Agent-Proxy-Error': 'private-value' }).end('{}')
    await assert.rejects(c.evaluate(messages, meta), /418/)
    assert.deepEqual(count.withArgs('agent.requests').args.map(args => args[1]), [
      { status_code: '413', error_type: 'none', agent_error: 'payload_too_large' },
      { status_code: 'other', error_type: 'none', agent_error: 'other' },
    ])
  })
})
