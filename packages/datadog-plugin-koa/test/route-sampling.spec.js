'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')

const { after, before, describe, it } = require('mocha')
const semver = require('semver')

const DatabasePlugin = require('../../dd-trace/src/plugins/database')
const agent = require('../../dd-trace/test/plugins/agent')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { withVersions } = require('../../dd-trace/test/setup/mocha')

function closeServer (server) {
  server.close()
  server.closeIdleConnections?.()
  return once(server, 'close')
}

async function requestAndGetSpan (app, path, method = 'get') {
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const trace = agent.assertFirstTraceSpan(span => span, {
      spanResourceMatch: /^(?:GET \/(?:products|orders)\/|POST \/)/,
    })

    const [{ data }, span] = await Promise.all([
      httpRequest[method](`http://127.0.0.1:${server.address().port}${path}`),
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
  const samplingConfig = {
    sampleRate: 1,
    rateLimit: -1,
    samplingRules: [
      { resource: 'GET /products/:id', sampleRate: 0 },
      { resource: 'GET /orders/42', sampleRate: 0 },
      { resource: 'GET /unmatched', sampleRate: 1 },
    ],
  }

  let tracer
  let config
  let dependency
  let decisionUrl
  let previousOtelSemantics

  before(async () => {
    previousOtelSemantics = process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
    process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'false'

    const decisionPath = /\/choose-route$/
    tracer = await agent.load(['koa', 'http'], [
      { middleware: false },
      {
        client: { allowlist: [decisionPath], propagationBlocklist: [/\/(?:products|orders|reports)\//] },
        server: { blocklist: [decisionPath] },
      },
    ], samplingConfig)
    const getConfig = require('../../dd-trace/src/config')
    config = getConfig()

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

      for (const [stage, route, rateLimit] of [
        ['span finish', '/reports/summary', 1],
        ['outbound HTTP', '/reports/summary', 1],
        ['outbound HTTP', '/reports/:kind', 1],
        ['full DBM', '/reports/:kind', 1],
        ['router prefix', '/reports/:kind', 1],
        ['tagged route', '/reports/:kind', 1],
        ['nested route', '/reports/:kind', 1],
        ['regexp route', '/reports/:kind', 1],
        ['outbound HTTP', '/reports/:kind', 0],
        ['span finish', '/reports/:kind', 0],
      ]) {
        it(`handles a remote resource rule at ${stage} (${route}, rate limit ${rateLimit})`, async () => {
          const path = '/reports/summary'
          const resource = `POST ${route}`
          let nestedPath
          if (stage === 'nested route') nestedPath = path
          if (stage === 'regexp route') nestedPath = /^\/reports\/summary$/
          config.setRemoteConfig({
            DD_TRACE_SAMPLING_RULES: JSON.stringify([{ resource, sample_rate: 1, provenance: 'customer' }]),
          })
          tracer._tracer.configure({ ...config, sampler: { ...config.sampler, sampleRate: 0, rateLimit } })

          try {
            const router = new Router()
            const requestDependency = async () => {
              const { data } = await httpRequest.get(decisionUrl)
              return { priority: data.priority }
            }

            if (stage === 'router prefix') {
              router.use('/reports', async (ctx, next) => {
                ctx.state.outbound = await requestDependency()
                return next()
              })
            }

            const handler = async ctx => {
              if (stage === 'router prefix') {
                ctx.body = ctx.state.outbound
              } else if (stage === 'outbound HTTP' || stage === 'tagged route' || nestedPath) {
                if (stage === 'tagged route') {
                  tracer.scope().active().setTag('http.route', '/reports/other')
                }
                ctx.body = await requestDependency()
              } else if (stage === 'full DBM') {
                const db = new DatabasePlugin(tracer, {})
                db.configure({ enabled: true, dbmPropagationMode: 'full' })
                ctx.body = tracer.trace('pg.query', span => db.injectDbmQuery(span, 'SELECT 1', 'postgres'))
              } else {
                ctx.body = 'ok'
              }
            }
            if (nestedPath) {
              router.post(route, (ctx, next) => next(), legacyRoute.post(nestedPath, handler))
            } else {
              router.post(route, handler)
            }

            const app = new Koa().use(router.routes()).use(router.allowedMethods())
            const { data, span } = await requestAndGetSpan(app, path, 'post')
            let reportedResource = resource
            if (stage === 'tagged route') reportedResource = 'POST /reports/other'
            if (nestedPath) reportedResource = `POST ${nestedPath}`
            const matchesRoute = reportedResource === resource && stage !== 'router prefix'
            const priority = matchesRoute && rateLimit > 0 ? 2 : -1
            const useResourceRule = stage === 'span finish' || priority === 2
            if (stage === 'span finish') assert.strictEqual(data, 'ok')
            else if (stage === 'full DBM') assert.match(data, /traceparent='00-[a-f0-9]{32}-[a-f0-9]{16}-01'/)
            else assert.strictEqual(data.priority, String(priority))
            assert.strictEqual(span.resource, reportedResource)
            assert.strictEqual(span.metrics._sampling_priority_v1, priority)
            assert.strictEqual(span.metrics['_dd.rule_psr'], useResourceRule ? 1 : 0)
            if (rateLimit === 0) {
              assert.strictEqual(span.metrics['_dd.limit_psr'], useResourceRule ? 0 : undefined)
            }
            assert.strictEqual(span.meta['_dd.p.dm'], priority === 2 ? '-11' : undefined)
          } finally {
            config.setRemoteConfig(null)
            tracer._tracer.configure(config)
          }
        })
      }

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
