'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const http = require('node:http')
const { join } = require('node:path')
const { promisify } = require('node:util')

const { BUN } = require('../helpers/bun')
const { FakeAgent, useSandbox, sandboxCwd, spawnProc, spawnProcAndExpectExit, stopProc } = require('../helpers')

const execFileAsync = promisify(execFile)

/**
 * @param {string} url
 * @param {import('node:http').RequestOptions} [options]
 * @returns {Promise<{ status: number, headers: import('node:http').IncomingHttpHeaders, body: string }>}
 */
function request (url, options) {
  return new Promise((resolve, reject) => {
    http.get(url, options, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
      res.on('error', reject)
    }).on('error', reject)
  })
}

describe('Bun.serve', function () {
  this.timeout(30_000)
  useSandbox(['hono', 'elysia@1.4.32'])

  let agent, child, spans

  beforeEach(async () => {
    spans = []
    agent = await new FakeAgent().start()
    agent.on('message', ({ payload }) => spans.push(...payload.flat()))
  })

  afterEach(async () => {
    if (child) await stopProc(child)
    child = undefined
    await agent.stop()
  })

  /**
   * @param {string} [testCase]
   * @param {string} [filename]
   * @param {Record<string, string>} [env]
   */
  async function start (testCase = '', filename = 'server.js', env) {
    child = await spawnProc(join(sandboxCwd(), 'bun/serve', filename), {
      execPath: BUN,
      env: {
        ...process.env,
        DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        TEST_CASE: testCase,
        ...env,
      },
    })
    return child.url
  }

  /** @param {(span: object) => void} check */
  function serverSpan (check) {
    return agent.assertMessageReceived(() => {
      const servers = spans.filter(span => span.meta['span.kind'] === 'server')
      assert.strictEqual(servers.length, 1)
      check(servers[0])
    }, 10_000)
  }

  /** @param {string} path */
  function directRequest (path) {
    const response = new Promise(resolve => {
      const onMessage = message => {
        if (message.event !== 'direct') return
        child.off('message', onMessage)
        resolve(message)
      }
      child.on('message', onMessage)
    })
    child.send({ event: 'direct', path })
    return response
  }

  const appsecEnv = () => ({
    DD_APPSEC_ENABLED: 'true',
    DD_APPSEC_RULES: join(sandboxCwd(), 'bun/serve/appsec-rules.json'),
    DD_APPSEC_RASP_ENABLED: 'false',
    DD_API_SECURITY_ENABLED: 'false',
  })

  for (const { action, path, status, handler } of [
    { action: 'block', path: '/', status: 403, handler: 'fetch' },
    { action: 'empty', path: '/', status: 204, handler: 'fetch' },
    { action: 'redirect', path: '/native/123', status: 303, handler: 'route' },
  ]) {
    it(`enforces an AppSec ${action} before dispatching ${path}`, async () => {
      const url = await start(undefined, 'appsec.js', appsecEnv())
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['appsec.blocked'], 'true')
        assert.strictEqual(span.meta['http.status_code'], String(status))
      })
      const [response] = await Promise.all([
        request(url + path, { headers: { 'x-test-policy': action } }), received,
      ])
      assert.strictEqual(response.status, status)
      if (action === 'block') {
        assert.strictEqual(response.headers['content-type'], 'application/json')
        assert.ok(JSON.parse(response.body).errors.length)
      } else if (action === 'redirect') {
        assert.strictEqual(response.headers.location, '/policy-response')
        assert.strictEqual(response.body, '')
      } else {
        assert.strictEqual(response.headers['content-length'], undefined)
        assert.strictEqual(response.body, '')
      }
      const allowed = await request(url + path)
      assert.strictEqual(allowed.status, 200)
      assert.strictEqual(allowed.body, `${handler}:1`)
    })
  }

  for (const host of ['[', 'invalid host']) {
    it(`blocks using the request target when Host is "${host}"`, async () => {
      const url = await start(undefined, 'appsec.js', appsecEnv())
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['appsec.blocked'], 'true')
        assert.strictEqual(span.meta['http.status_code'], '403')
      })
      const [response] = await Promise.all([request(url + '/inspect?value=1', { headers: { host } }), received])
      assert.strictEqual(response.status, 403)

      const allowed = await request(url + '/inspect?value=2', { headers: { host } })
      assert.strictEqual(allowed.status, 200)
      assert.strictEqual(allowed.body, 'unparsed')
    })
  }

  for (const [path, callsErrorHandler] of [
    ['/programmatic', true],
    ['/async-programmatic', true],
    ['/error-handler', false],
    ['/async-error-handler', false],
  ]) {
    it(`returns a manual AppSec response when ${path} stops with an error`, async () => {
      const url = await start(undefined, 'appsec.js', appsecEnv())
      let trace
      const received = serverSpan(span => { trace = span })
      const [response] = await Promise.all([request(url + path), received])
      assert.strictEqual(response.status, 403)
      assert.strictEqual(trace.meta['appsec.blocked'], 'true')
      assert.strictEqual(trace.meta['test.error_handler_called'], callsErrorHandler ? 'true' : undefined)
      assert.strictEqual(trace.error, 0)
      assert.strictEqual(trace.meta['http.status_code'], '403')
    })
  }

  for (const path of ['/programmatic', '/async-programmatic']) {
    it(`preserves the rejection from direct server.fetch(${path}) after blocking`, async () => {
      await start(undefined, 'appsec.js', appsecEnv())
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['appsec.blocked'], 'true')
        assert.strictEqual(span.meta['test.error_handler_called'], undefined)
      })
      const [result] = await Promise.all([directRequest(path), received])
      assert.deepStrictEqual(result, { event: 'direct', rejectedWithOriginalError: true })
    })
  }

  it('preserves the default error response when the error handler rethrows without blocking', async () => {
    const url = await start(undefined, 'appsec.js', appsecEnv())
    const received = serverSpan(span => {
      assert.strictEqual(span.meta['appsec.blocked'], undefined)
      assert.strictEqual(span.meta['error.message'], '/unhandled-error')
      assert.strictEqual(span.meta['http.status_code'], '500')
    })
    const [response] = await Promise.all([request(url + '/unhandled-error'), received])
    assert.strictEqual(response.status, 500)
  })

  it('can still block after a rejected WebSocket upgrade', async () => {
    const url = await start(undefined, 'appsec.js', appsecEnv())
    const received = serverSpan(span => {
      assert.strictEqual(span.meta['test.block_result'], 'true')
      assert.strictEqual(span.meta['appsec.blocked'], 'true')
      assert.strictEqual(span.meta['http.status_code'], '403')
    })
    const [response] = await Promise.all([request(url + '/ws'), received])
    assert.strictEqual(response.status, 403)
  })

  it('keeps the application response when a finish hook attempts to block', async () => {
    const url = await start(undefined, 'appsec.js', appsecEnv())
    const received = serverSpan(span => {
      assert.strictEqual(span.meta['test.block_result'], 'false')
      assert.strictEqual(span.meta['appsec.blocked'], undefined)
      assert.strictEqual(span.meta['http.status_code'], '200')
    })
    const [response] = await Promise.all([request(url + '/completed'), received])
    assert.strictEqual(response.status, 200)
    assert.strictEqual(response.body, 'fetch:1')
  })

  for (const path of ['/', '/async']) {
    it(`traces ${path} with standard HTTP tags and request context`, async () => {
      const url = await start()
      const received = serverSpan(span => {
        assert.strictEqual(span.name, 'web.request')
        assert.strictEqual(span.type, 'web')
        assert.strictEqual(span.meta.component, 'http')
        assert.strictEqual(span.meta['http.method'], 'GET')
        assert.strictEqual(span.meta['http.url'], url + path)
        assert.strictEqual(span.meta['http.status_code'], '200')
        assert.strictEqual(span.meta['http.request.headers.x-request-test'], 'request-value')
        if (path === '/') {
          assert.strictEqual(span.meta['http.response.headers.x-response-test'], 'response-value')
        }
      })
      const [response] = await Promise.all([
        request(url + path, { headers: { 'x-request-test': 'request-value' } }), received,
      ])
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.body, path === '/async' ? 'async' : 'ok')
    })
  }

  it('continues a trace from an instrumented Node HTTP client', async () => {
    const url = await start()
    const received = agent.assertMessageReceived(() => {
      const client = spans.find(span => span.name === 'http.request')
      const server = spans.find(span => span.name === 'web.request')
      const parent = spans.find(span => span.name === 'node.parent')
      assert.ok(client && server && parent)
      assert.strictEqual(server.trace_id, client.trace_id)
      assert.strictEqual(server.parent_id, client.span_id)
      assert.strictEqual(client.parent_id, parent.span_id)
    }, 10_000)
    await Promise.all([
      spawnProcAndExpectExit(join(sandboxCwd(), 'bun/serve/client.js'), {
        env: {
          ...process.env,
          DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
          DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
          SERVER_URL: url,
        },
      }),
      received,
    ])
  })

  it('isolates concurrent requests and their incoming trace contexts', async () => {
    const url = await start()
    const received = agent.assertMessageReceived(() => {
      const servers = spans.filter(span => span.name === 'web.request')
      assert.strictEqual(servers.length, 4)
      for (let i = 1; i <= 4; i++) {
        const span = servers.find(span => span.meta['http.url'] === `${url}/concurrent/${i}`)
        assert.ok(span)
        assert.strictEqual(span.trace_id.toString(), String(i))
        assert.strictEqual(span.parent_id.toString(), String(i + 10))
      }
    }, 10_000)
    await Promise.all([
      ...[1, 2, 3, 4].map(i => request(`${url}/concurrent/${i}`, {
        headers: { 'x-datadog-trace-id': String(i), 'x-datadog-parent-id': String(i + 10) },
      })),
      received,
    ])
  })

  it('finishes concurrent requests that reject with the same error object', async () => {
    const url = await start('custom-error')
    const received = agent.assertMessageReceived(() => {
      const servers = spans.filter(span => span.name === 'web.request')
      assert.strictEqual(servers.length, 2)
      for (const span of servers) {
        assert.strictEqual(span.meta['http.status_code'], '502')
        assert.strictEqual(span.meta['error.message'], 'shared failure')
      }
    }, 10_000)
    const [a, b] = await Promise.all([request(url + '/shared-error'), request(url + '/shared-error'), received])
    assert.strictEqual(a.status, 502)
    assert.strictEqual(b.status, 502)
  })

  it('keeps custom error handlers in their request context when an Error is shared', async () => {
    const url = await start('custom-error')
    const received = agent.assertMessageReceived(() => {
      const servers = spans.filter(span => span.name === 'web.request')
      const handlers = spans.filter(span => span.name === 'custom.error')
      assert.strictEqual(servers.length, 2)
      assert.strictEqual(handlers.length, 2)
      for (const id of ['1', '2']) {
        const server = servers.find(span => span.meta['http.url'] === `${url}/shared-error/${id}`)
        const handler = handlers.find(span => span.trace_id.toString() === id)
        assert.ok(server && handler)
        assert.strictEqual(server.trace_id.toString(), id)
        assert.strictEqual(handler.parent_id, server.span_id)
        assert.strictEqual(server.meta['http.status_code'], '502')
        assert.strictEqual(server.meta['error.message'], 'shared failure')
      }
    }, 10_000)
    const responses = await Promise.all([
      ...['1', '2'].map(id => request(`${url}/shared-error/${id}`, {
        headers: { 'x-datadog-trace-id': id, 'x-datadog-parent-id': '10' },
      })),
      received,
    ])
    assert.strictEqual(responses[0].body, '1')
    assert.strictEqual(responses[1].body, '2')
  })

  for (const appsec of [false, true]) {
    it(`records a successful WebSocket upgrade as 101 with AppSec ${appsec ? 'on' : 'off'}`, async () => {
      const url = appsec ? await start(undefined, 'appsec.js', appsecEnv()) : await start()
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['http.status_code'], '101')
        assert.strictEqual(span.error, 0)
        assert.strictEqual(span.meta['error.message'], undefined)
        assert.strictEqual(span.meta['appsec.blocked'], undefined)
        assert.strictEqual(span.meta['test.block_result'], appsec ? 'false' : undefined)
      })
      await Promise.all([
        spawnProcAndExpectExit(join(sandboxCwd(), 'bun/serve/websocket-client.js'), {
          execPath: BUN,
          env: { ...process.env, SERVER_URL: url },
        }),
        received,
      ])
    })
  }

  for (const appsec of [false, true]) {
    it(`finishes client aborts without inventing a 500 with AppSec ${appsec ? 'on' : 'off'}`, async () => {
      const url = await start(undefined, undefined, appsec ? appsecEnv() : undefined)
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['http.status_code'], '200')
        assert.strictEqual(span.meta['test.aborted'], 'true')
        assert.strictEqual(span.error, 0)
        assert.strictEqual(span.meta['error.message'], undefined)
      })
      await Promise.all([
        new Promise((resolve, reject) => {
          const req = http.get(url + '/abort')
          const onMessage = ({ event }) => {
            if (event !== 'pending') return
            child.off('message', onMessage)
            req.destroy()
          }
          child.on('message', onMessage)
          req.once('error', error => {
            if (error.code === 'ECONNRESET') resolve()
            else reject(error)
          })
        }),
        received,
      ])
    })
  }

  for (const [path, status, message] of [
    ['/direct', 200],
    ['/direct/throw', 500, 'direct sync failure'],
    ['/direct/reject', 500, 'direct async failure'],
  ]) {
    it(`traces direct server.fetch() calls, which pass no server argument (${path})`, async () => {
      const url = await start()
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['http.url'], url + path)
        assert.strictEqual(span.meta['http.status_code'], String(status))
        assert.strictEqual(span.error, message ? 1 : 0)
        assert.strictEqual(span.meta['error.message'], message)
      })
      const [result] = await Promise.all([directRequest(path), received])
      // Bun rethrows direct dispatch failures to the caller; tracing must preserve them.
      assert.deepStrictEqual(result, message
        ? { event: 'direct', error: message }
        : { event: 'direct', status: 200, body: 'direct' })
    })
  }

  it('traces requests with unparseable URLs and preserves the application response', async () => {
    const url = await start()
    const received = serverSpan(span => {
      assert.strictEqual(span.meta['http.url'], 'http://[/')
      assert.strictEqual(span.meta['http.status_code'], '200')
    })
    const [response] = await Promise.all([request(url, { headers: { host: '[' } }), received])
    assert.strictEqual(response.status, 200)
    assert.strictEqual(response.body, 'unparsed')
  })

  for (const [path, testCase, status, message] of [
    ['/unavailable', '', 503],
    ['/throw', '', 500, 'sync failure'],
    ['/reject', '', 500, 'async failure'],
    ['/throw', 'custom-error', 502, 'sync failure'],
    ['/reject', 'custom-error', 502, 'async failure'],
  ]) {
    it(`records ${status} for ${path} ${testCase}`, async () => {
      const url = await start(testCase)
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['http.status_code'], String(status))
        assert.strictEqual(span.error, 1)
        if (message) assert.strictEqual(span.meta['error.message'], message)
      })
      const [response] = await Promise.all([request(url + path), received])
      assert.strictEqual(response.status, status)
    })
  }

  it('injects CORS propagation response headers using the HTTP server behavior', async () => {
    const url = await start()
    const received = serverSpan(span => assert.strictEqual(span.meta['http.method'], 'OPTIONS'))
    const [response] = await Promise.all([
      request(url, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://example.com',
          'access-control-request-headers': 'traceparent,x-datadog-trace-id,x-datadog-parent-id',
        },
      }), received,
    ])
    assert.strictEqual(response.headers['access-control-allow-headers'],
      'content-type,traceparent,x-datadog-parent-id,x-datadog-trace-id')
  })

  it('preserves immutable redirect responses', async () => {
    const url = await start()
    const received = serverSpan(span => assert.strictEqual(span.meta['http.status_code'], '302'))
    const [response] = await Promise.all([request(url + '/redirect'), received])
    assert.strictEqual(response.status, 302)
    assert.strictEqual(response.headers.location, 'https://example.com/')
  })

  it('preserves streaming response bodies', async () => {
    const url = await start()
    const received = serverSpan(span => assert.strictEqual(span.meta['http.status_code'], '200'))
    const [response] = await Promise.all([request(url + '/stream'), received])
    assert.strictEqual(response.body, 'streamed body')
  })

  it('honors disabling the HTTP plugin', async () => {
    const url = await start('disabled')
    const received = agent.assertMessageReceived(() => {
      assert.ok(spans.some(span => span.name === 'disabled.control'))
      assert.ok(spans.every(span => span.meta['span.kind'] !== 'server'))
    }, 10_000)
    const staticResult = await request(url + '/static')
    assert.strictEqual(staticResult.body, 'static')
    const [response] = await Promise.all([request(url), received])
    assert.strictEqual(response.body, 'disabled')
  })

  it('leaves static Response routes and method maps on the native fast path', async () => {
    const url = await start('routes')
    for (const path of ['/static', '/static-method']) {
      const response = await request(url + path)
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.body, 'static')
    }
    const received = serverSpan(span => assert.strictEqual(span.meta['http.url'], url + '/'))
    await Promise.all([request(url), received])
  })

  for (const [path, route, status, body] of [
    ['/', undefined, 200, 'reloaded'],
    ['/reloaded/42', '/reloaded/:id', 200, '42'],
    ['/reload-error', '/reload-error', 502, 'reload failure'],
  ]) {
    it(`traces replacement handlers installed with server.reload (${path})`, async () => {
      const url = await start('reload')
      const received = serverSpan(span => {
        assert.strictEqual(span.meta['http.status_code'], String(status))
        assert.strictEqual(span.meta['http.route'], route)
        if (status === 502) assert.strictEqual(span.meta['error.message'], 'reload failure')
      })
      const [response] = await Promise.all([request(url + path), received])
      assert.strictEqual(response.status, status)
      assert.strictEqual(response.body, body)
    })
  }

  it('does not wrap Bun-like globals on Node', () => {
    return spawnProcAndExpectExit(join(sandboxCwd(), 'bun/serve/node-gating.js'), {
      env: { ...process.env, DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false' },
    })
  })

  for (const filename of ['server.js', 'default-app.mjs']) {
    it(`traces Hono with its route (${filename})`, async () => {
      const url = await start('hono', filename)
      const received = serverSpan(span => {
        assert.strictEqual(span.name, 'hono.request')
        assert.strictEqual(span.resource, 'GET /users/:id')
        assert.strictEqual(span.meta.component, 'hono')
        assert.strictEqual(span.meta['http.route'], '/users/:id')
        assert.strictEqual(span.meta['http.status_code'], '200')
      })
      const [response] = await Promise.all([request(url + '/users/42'), received])
      assert.strictEqual(response.body, '42')
    })
  }

  it('preserves Hono named exports and instance checks through require', () => {
    return execFileAsync(BUN, ['--eval', `
      const assert = require('node:assert/strict')
      require('dd-trace').init({ startupLogs: false })
      const { Hono, Context } = { ...require('hono') }
      const { Hono: ImportedHono } = await import('hono')
      class SubApp extends Hono {}
      const app = new Hono()
      assert.strictEqual(Hono.prototype, ImportedHono.prototype)
      assert.strictEqual(Hono[Symbol.hasInstance], Function.prototype[Symbol.hasInstance])
      assert.strictEqual(app.constructor, ImportedHono)
      assert.throws(() => Hono(), TypeError)
      assert.ok(app instanceof ImportedHono)
      assert.ok(new ImportedHono() instanceof Hono)
      assert.ok(new SubApp() instanceof SubApp)
      assert.ok(!(app instanceof SubApp))
      app.get('/', context => context.text(String(context instanceof Context)))
      const response = await app.request('/')
      assert.strictEqual(response.status, 200)
      assert.strictEqual(await response.text(), 'true')
    `], {
      cwd: sandboxCwd(),
      env: { ...process.env, DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false' },
      timeout: 10_000,
    })
  })

  it('traces Elysia native routes after its automatic server.reload', async () => {
    const url = await start('', 'elysia.mjs')
    const first = await request(url + '/users/41')
    assert.strictEqual(first.body, '41')
    const received = agent.assertMessageReceived(() => {
      const servers = spans.filter(span => span.meta['span.kind'] === 'server')
      assert.strictEqual(servers.length, 2)
      for (const span of servers) {
        assert.strictEqual(span.name, 'web.request')
        assert.strictEqual(span.resource, 'GET /users/:id')
        assert.strictEqual(span.meta['http.route'], '/users/:id')
        assert.strictEqual(span.meta['http.status_code'], '200')
      }
    }, 10_000)
    const [second] = await Promise.all([request(url + '/users/42'), received])
    assert.strictEqual(second.body, '42')
  })

  for (const [path, route, method, body, status] of [
    ['/native/42', '/native/:id', 'GET', '42', 200],
    ['/method', '/method', 'POST', 'POST', 200],
    ['/route-error', '/route-error', 'GET', undefined, 500],
  ]) {
    it(`traces native routes (${method} ${path})`, async () => {
      const url = await start(path === '/native/42' ? 'routes-only' : 'routes')
      const received = serverSpan(span => {
        assert.strictEqual(span.name, 'web.request')
        assert.strictEqual(span.meta['http.route'], route)
        assert.strictEqual(span.resource, `${method} ${route}`)
        assert.strictEqual(span.meta['http.status_code'], String(status))
        if (status === 500) assert.strictEqual(span.meta['error.message'], 'route failure')
      })
      const [response] = await Promise.all([request(url + path, { method }), received])
      assert.strictEqual(response.status, status)
      if (body) assert.strictEqual(response.body, body)
    })
  }
})
