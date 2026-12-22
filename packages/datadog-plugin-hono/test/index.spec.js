'use strict'

const assert = require('node:assert')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const { FakeAgent, assertObjectContains } = require('../../../integration-tests/helpers')
const agent = require('../../dd-trace/test/plugins/agent')
const {
  ERROR_TYPE,
  ERROR_MESSAGE,
  ERROR_STACK,
} = require('../../dd-trace/src/constants')
const { withVersions } = require('../../dd-trace/test/setup/mocha')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const loadHono = require('../../dd-trace/test/setup/helpers/load-hono')

const execFileAsync = promisify(execFile)

withVersions('hono', 'hono', '>=5', versionKey => {
  it('traces a Hono route loaded through require and shares the native prototype', async () => {
    const fakeAgent = await new FakeAgent().start()
    const spans = []
    fakeAgent.on('message', ({ payload }) => spans.push(...payload.flat()))

    try {
      await execFileAsync(process.execPath, [require.resolve('./fixtures/require-hono'), versionKey], {
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          DD_TRACE_AGENT_URL: `http://127.0.0.1:${fakeAgent.port}`,
          DD_TRACE_FLUSH_INTERVAL: '0',
        },
      })

      const span = spans.find(span => span.name === 'hono.request')
      assert.ok(span, 'expected a hono.request span')
      assertObjectContains(span, {
        resource: 'GET /users/:id',
        meta: { 'http.route': '/users/:id', 'http.status_code': '200' },
      })
    } finally {
      await fakeAgent.stop()
    }
  })
})

describe('Plugin', () => {
  let tracer
  let server
  let app
  let serve
  let hono

  describe('hono', () => {
    withVersions('hono', 'hono', (versionKey, _moduleName, version) => {
      before(async () => {
        await agent.load(['hono', 'http'], [{}, { client: false }])
        hono = await loadHono(versionKey, version)
      })

      after(() => {
        return agent.close()
      })

      beforeEach(() => {
        tracer = require('../../dd-trace')
        serve = require('../../../versions/@hono/node-server@1.15.0').get().serve

        app = new hono.Hono()

        app.use((c, next) => {
          c.set('middleware', 'test')
          return next()
        })

        app.get('/user/:id', (c) => {
          return c.json({
            id: c.req.param('id'),
            middleware: c.get('middleware'),
          })
        })
      })

      afterEach(() => {
        server?.close()
        server = null
      })

      it('should do automatic instrumentation on routes', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        server = serve({
          fetch: app.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        const { data } = await httpRequest.get(`http://localhost:${port}/user/123`)

        assert.deepStrictEqual(data, {
          id: '123',
          middleware: 'test',
        })

        await agent.assertFirstTraceSpan({
          name: 'hono.request',
          service: 'test',
          type: 'web',
          resource: 'GET /user/:id',
          meta: {
            'span.kind': 'server',
            'http.url': `http://localhost:${port}/user/123`,
            'http.method': 'GET',
            'http.status_code': '200',
            component: 'hono',
          },
        })
      })

      it('should set the correct resource name without middleware (single-handler fast path)', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        const bareApp = new hono.Hono()
        bareApp.get('/product', (c) => c.json({ ok: true }))

        server = serve({
          fetch: bareApp.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        await httpRequest.get(`http://localhost:${port}/product`)

        await agent.assertFirstTraceSpan({
          name: 'hono.request',
          service: 'test',
          type: 'web',
          resource: 'GET /product',
          meta: {
            'span.kind': 'server',
            'http.method': 'GET',
            'http.status_code': '200',
            component: 'hono',
          },
        })
      })

      it('should set the correct resource name for app.all() routes', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        const bareApp = new hono.Hono()
        bareApp.all('/api', (c) => c.json({ method: c.req.method }))

        server = serve({
          fetch: bareApp.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        await httpRequest.post(`http://localhost:${port}/api`)

        await agent.assertFirstTraceSpan({
          name: 'hono.request',
          service: 'test',
          type: 'web',
          resource: 'POST /api',
          meta: {
            'span.kind': 'server',
            'http.method': 'POST',
            'http.status_code': '200',
            component: 'hono',
          },
        })
      })

      it('should instrument routes registered on a basePath sub-app', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        const bareApp = new hono.Hono()
        const api = bareApp.basePath('/api')

        api.use((c, next) => {
          c.set('middleware', 'test')
          return next()
        })

        api.get('/users/:id', (c) => c.json({
          id: c.req.param('id'),
          middleware: c.get('middleware'),
        }))

        server = serve({
          fetch: bareApp.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        const { data } = await httpRequest.get(`http://localhost:${port}/api/users/42`)

        assert.deepStrictEqual(data, {
          id: '42',
          middleware: 'test',
        })

        await agent.assertFirstTraceSpan({
          name: 'hono.request',
          service: 'test',
          type: 'web',
          resource: 'GET /api/users/:id',
          meta: {
            'span.kind': 'server',
            'http.method': 'GET',
            'http.status_code': '200',
            component: 'hono',
          },
        })
      })

      it('should keep the bare resource name for middleware-only basePath matches', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        const bareApp = new hono.Hono()
        const api = bareApp.basePath('/api')

        api.use((c) => c.json({ ok: true }))

        server = serve({
          fetch: bareApp.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        await httpRequest.get(`http://localhost:${port}/api/anything`)

        await agent.assertFirstTraceSpan({
          name: 'hono.request',
          service: 'test',
          type: 'web',
          resource: 'GET',
          meta: {
            'span.kind': 'server',
            'http.method': 'GET',
            'http.status_code': '200',
            component: 'hono',
          },
        })
      })

      it('should do automatic instrumentation on nested routes', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        const books = new hono.Hono()

        books.get('/:id', (c) => c.json({
          id: c.req.param('id'),
          name: 'test',
        }))

        app.route('/books', books)

        server = serve({
          fetch: app.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        const { data } = await httpRequest.get(`http://localhost:${port}/books/12345`)

        assert.deepStrictEqual(data, {
          id: '12345',
          name: 'test',
        })

        await agent.assertFirstTraceSpan({
          name: 'hono.request',
          service: 'test',
          type: 'web',
          resource: 'GET /books/:id',
          meta: {
            'span.kind': 'server',
            'http.url': `http://localhost:${port}/books/12345`,
            'http.method': 'GET',
            'http.status_code': '200',
            component: 'hono',
          },
        })
      })

      it('should handle errors', async function () {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        const error = new Error('message')

        app.get('/error', () => {
          throw error
        })

        server = serve({
          fetch: app.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        await assert.rejects(
          httpRequest.get(`http://localhost:${port}/error`),
          {
            message: 'Request failed with status code 500',
            name: 'Error',
          }
        )

        await agent.assertFirstTraceSpan({
          error: 1,
          resource: 'GET /error',
          meta: {
            [ERROR_TYPE]: error.name,
            [ERROR_MESSAGE]: error.message,
            [ERROR_STACK]: error.stack,
            'http.status_code': '500',
            component: 'hono',
          },
        })
      })

      it('should have active scope within request', async () => {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        app.get('/request', (c) => {
          assert(tracer.scope().active())
          return c.text('test')
        })

        server = serve({
          fetch: app.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        const { data } = await httpRequest.get(`http://localhost:${port}/request`)

        assert.deepStrictEqual(data, 'test')
      })

      it('should extract its parent span from the headers', async () => {
        let resolver
        const promise = new Promise((resolve) => {
          resolver = resolve
        })

        app.get('/request', (c) => {
          assert(tracer.scope().active())
          return c.text('test')
        })

        server = serve({
          fetch: app.fetch,
          port: 0,
        }, ({ port }) => resolver(port))

        const port = await promise

        await httpRequest.get(`http://localhost:${port}/user/123`, {
          headers: {
            'x-datadog-trace-id': '1234',
            'x-datadog-parent-id': '5678',
            'ot-baggage-foo': 'bar',
          },
        })

        await agent.assertFirstTraceSpan({
          trace_id: 1234n,
          parent_id: 5678n,
        })
      })
    })
  })
})
