'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')

const { after, before, describe, it } = require('mocha')
const semver = require('semver')

const agent = require('../../dd-trace/test/plugins/agent')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { withVersions } = require('../../dd-trace/test/setup/mocha')

function closeServer (server) {
  server.close()
  server.closeIdleConnections?.()
  return once(server, 'close')
}

async function requestAndGetSpan (app, path) {
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const trace = agent.assertFirstTraceSpan(span => span, { spanResourceMatch: /^GET \/(?:products|orders)\// })

    const [{ data }, span] = await Promise.all([
      httpRequest.get(`http://127.0.0.1:${server.address().port}${path}`),
      trace,
    ])

    assert.strictEqual(span.name, 'koa.request')
    assert.strictEqual(span.parent_id, 0n)
    return { data, span }
  } finally {
    await closeServer(server)
  }
}

describe('Koa resource sampling with legacy HTTP semantics', () => {
  let dependency
  let decisionUrl
  let previousOtelSemantics

  before(async () => {
    previousOtelSemantics = process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'false'

    const decisionPath = /\/choose-route$/
    await agent.load(['koa', 'http'], [
      { middleware: false },
      {
        client: { allowlist: [decisionPath], propagationBlocklist: [/\/(?:products|orders)\//] },
        server: { blocklist: [decisionPath] },
      },
    ], {
      sampleRate: 1,
      rateLimit: -1,
      samplingRules: [
        { resource: 'GET /products/:id', sampleRate: 0 },
        { resource: 'GET /orders/42', sampleRate: 0 },
      ],
    })

    dependency = http.createServer((req, res) => {
      res.end(JSON.stringify({ useFallback: true, priority: req.headers['x-datadog-sampling-priority'] }))
    }).listen(0, '127.0.0.1')
    await once(dependency, 'listening')
    decisionUrl = `http://127.0.0.1:${dependency.address().port}/choose-route`
  })

  after(async () => {
    if (previousOtelSemantics === undefined) {
      delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
    } else {
      process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = previousOtelSemantics
    }
    if (dependency) await closeServer(dependency)
    await agent.close()
  })

  withVersions('koa', 'koa', koaVersion => {
    withVersions('koa', ['koa-router', '@koa/router'], (routerVersion, moduleName, version) => {
      let Koa
      let Router
      let legacyRoute

      before(function () {
        if (moduleName === '@koa/router' && semver.gte(version, '15.0.0') && !Array.prototype.toReversed) {
          this.skip()
        }

        Koa = require(`../../../versions/koa@${koaVersion}`).get()
        Router = require(`../../../versions/${moduleName}@${routerVersion}`).get()
        legacyRoute = require('../../../versions/koa-route@3.2.0').get()
      })

      for (const location of ['outer middleware', 'the only handler']) {
        it(`uses the sampling fallback when ${location} changes the route after propagation`, async () => {
          const app = new Koa()
          const router = new Router()
          const fallback = legacyRoute.get('/products/42', ctx => { ctx.body = ctx.state.decision })

          if (location === 'outer middleware') {
            app.use(async (ctx, next) => {
              await next()
              if (ctx.state.decision?.useFallback) await fallback(ctx)
            })
          }

          router.get('/products/:id', async ctx => {
            const { data } = await httpRequest.get(decisionUrl)
            ctx.state.decision = data
            if (location === 'the only handler' && data.useFallback) await fallback(ctx)
          })
          app.use(router.routes())

          const { data, span } = await requestAndGetSpan(app, '/products/42')
          assert.deepStrictEqual(data, { useFallback: true, priority: '2' })
          assert.strictEqual(span.resource, 'GET /products/42')
          assert.strictEqual(span.metrics._sampling_priority_v1, 2)
        })
      }

      for (const [id, resource, priority, body] of [
        ['42', 'GET /orders/42', -1, 'fallback'],
        ['43', 'GET /orders/:id', 2, 'main'],
      ]) {
        it(`samples the committed resource ${resource} at span finish`, async () => {
          const router = new Router()
          const fallback = legacyRoute.get('/orders/42', ctx => { ctx.body = 'fallback' })
          router.get('/orders/:id', async ctx => {
            if (ctx.params.id === '42') {
              await fallback(ctx)
            } else {
              ctx.body = 'main'
            }
          })

          const app = new Koa().use(router.routes())
          const { data, span } = await requestAndGetSpan(app, `/orders/${id}`)
          assert.strictEqual(data, body)
          assert.strictEqual(span.resource, resource)
          assert.strictEqual(span.metrics._sampling_priority_v1, priority)
        })
      }
    })
  })
})
