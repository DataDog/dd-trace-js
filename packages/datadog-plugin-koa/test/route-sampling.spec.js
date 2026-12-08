'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createRequire } = require('node:module')

const { after, before, describe, it } = require('mocha')
const semver = require('semver')

const agent = require('../../dd-trace/test/plugins/agent')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { withVersions } = require('../../dd-trace/test/setup/mocha')

function createApp (Koa) {
  const app = new Koa()
  app.use(async (ctx, next) => {
    await next()
    ctx.body = { priority: ctx.state.priority, laterRouter: ctx.state.laterRouter }
  })
  return app
}

async function assertPaths (app, paths, rejectedPath) {
  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}`
    await Promise.all(paths.map(async ([path, priority, laterRouter]) => {
      const { data } = await httpRequest.get(url + path)
      assert.strictEqual(data.priority, priority, path)
      assert.strictEqual(data.laterRouter, laterRouter, path)
    }))
    if (rejectedPath) {
      await assert.rejects(httpRequest.get(url + rejectedPath), { message: 'Request failed with status code 500' })
    }
  } finally {
    server.close()
    server.closeIdleConnections?.()
    await once(server, 'close')
  }
}

describe('Koa resource sampling', () => {
  let tracer

  before(async () => {
    tracer = await agent.load(['koa', 'http'], [{ middleware: false }, { client: false }], {
      sampleRate: 0,
      rateLimit: -1,
      samplingRules: [
        { resource: 'GET /products/:id', sampleRate: 1 },
        { resource: 'POST /methods/:id', sampleRate: 1 },
        { resource: 'GET /layered/:skuId', sampleRate: 1 },
        { resource: 'GET /pipeline/:id', sampleRate: 1 },
        { resource: /\/pipeline\/:name$/, sampleRate: 1 },
        { resource: 'GET /switch/:id', sampleRate: 1 },
        { resource: 'GET /specificity/42', sampleRate: 1 },
      ],
    })
  })

  after(() => agent.close())

  function recordPriority (ctx) {
    tracer.trace('outbound', span => {
      const carrier = {}
      tracer.inject(span, 'http_headers', carrier)
      ctx.state.priority = carrier['x-datadog-sampling-priority']
    })
  }

  withVersions('koa', 'koa', koaVersion => {
    withVersions('koa', ['koa-router', '@koa/router'], (routerVersion, moduleName, version) => {
      it('samples the GET when a later URL match is for POST', async function () {
        if (moduleName === '@koa/router' && semver.gte(version, '15.0.0') && !Array.prototype.toReversed) {
          this.skip()
        }

        const Koa = require(`../../../versions/koa@${koaVersion}`).get()
        const Router = require(`../../../versions/${moduleName}@${routerVersion}`).get()
        const router = new Router()
        router.get('/products/:id', recordPriority)
        router.post('/products/42', () => assert.fail('POST handler ran'))

        const app = createApp(Koa)
        app.use(typeof router.middleware === 'function' ? router.middleware() : router.routes())
        await assertPaths(app, [['/products/42', '2']])
      })

      it('keeps sampling pending for mounted and manually invoked routers', async function () {
        if (moduleName === '@koa/router' && semver.gte(version, '15.0.0') && !Array.prototype.toReversed) {
          this.skip()
        }

        const koa = require(`../../../versions/koa@${koaVersion}`)
        const Koa = koa.get()
        const Router = require(`../../../versions/${moduleName}@${routerVersion}`).get()
        const childRouter = new Router()
        childRouter.get('/products/:id', (ctx, next) => {
          recordPriority(ctx)
          ctx.routerPath = ctx.path
          return next()
        })
        const parentRouter = new Router()
        parentRouter.get('/products/123456789', ctx => { ctx.state.laterRouter = true })

        const child = new Koa().use(childRouter.routes())
        const requireFromKoa = createRequire(koa.getPath())
        const compose = requireFromKoa('koa-compose')
        const app = createApp(Koa)
        // koa-mount composes the child stack directly for a mount at '/'.
        app.use(compose(child.middleware)).use(parentRouter.routes())
        await assertPaths(app, [['/products/123456789', '-1', true]])

        const childDispatch = childRouter.routes()
        const parentDispatch = parentRouter.routes()
        const delegated = createApp(Koa).use(async ctx => {
          await childDispatch(ctx)
          await parentDispatch(ctx)
        })
        await assertPaths(delegated, [['/products/123456789', '-1', true]])
      })

      it('samples the legacy route set inside the selected router handler', async function () {
        if (moduleName === '@koa/router' && semver.gte(version, '15.0.0') && !Array.prototype.toReversed) {
          this.skip()
        }

        const Koa = require(`../../../versions/koa@${koaVersion}`).get()
        const Router = require(`../../../versions/${moduleName}@${routerVersion}`).get()
        const legacyRoute = require('../../../versions/koa-route@3').get()
        for (const [legacyPath, routerPath, priority] of [
          ['/products/:product', '/products/:id', '-1'],
          ['/products/:id', '/products/:product', '2'],
          [/^\/products\/([^/]+)$/, '/products/:id', '-1'],
        ]) {
          const router = new Router()
          router.get(routerPath, legacyRoute.get(legacyPath, ctx => {
            if (ctx.path.endsWith('/override')) tracer.scope().active().setTag('http.route', '/products/:id')
            recordPriority(ctx)
          }))
          const app = createApp(Koa).use(router.routes())
          await assertPaths(app, [['/products/42', priority], ['/products/override', '2']])
        }
      })

      if (moduleName === '@koa/router' && semver.gte(version, '15.0.0')) {
        it('samples the route selected by exclusive specificity', async function () {
          if (!Array.prototype.toReversed) this.skip()

          const Koa = require(`../../../versions/koa@${koaVersion}`).get()
          const Router = require(`../../../versions/${moduleName}@${routerVersion}`).get()
          const router = new Router({ exclusive: 'specificity' })
          router.get('/specificity/42', recordPriority)
          router.get('/specificity/:id', () => assert.fail('parameterized handler ran'))

          const app = createApp(Koa).use(router.routes())
          await assertPaths(app, [['/specificity/42', '2']])
        })
      }

      it('matches the selected resource in route middleware', async function () {
        if (moduleName === '@koa/router' && semver.gte(version, '15.0.0') && !Array.prototype.toReversed) {
          this.skip()
        }

        const Koa = require(`../../../versions/koa@${koaVersion}`).get()
        const Router = require(`../../../versions/${moduleName}@${routerVersion}`).get()
        const router = new Router()
        const secondRouter = new Router()
        const nestedRouter = new Router()
        router.use((ctx, next) => {
          if (ctx.path === '/methods/123456789') ctx.method = 'POST'
          return next()
        })
        router.get('/products/:id', (ctx, next) => {
          if (ctx.params.id === 'method') ctx.method = 'POST'
          if (ctx.params.id === 'route') tracer.scope().active().setTag('http.route', '/other')
          if (ctx.params.id === 'null-route') tracer.scope().active().setTag('http.route', null)
          recordPriority(ctx)
          if (ctx.params.id === 'first') ctx.routerPath = ctx.path
          return next()
        })
        router.get('/methods/:id', (ctx, next) => {
          recordPriority(ctx)
          return next()
        })
        router.get('/layered/:id', (ctx, next) => {
          // Older routers reuse routerPath when dispatching the next router.
          ctx.routerPath = ctx.path
          return next()
        })
        secondRouter.get('/layered/:skuId', (ctx, next) => {
          recordPriority(ctx)
          return next()
        })
        secondRouter.get('/products/:productId', ctx => { ctx.state.laterRouter = true })
        nestedRouter.get('/pipeline/:name', (ctx, next) => {
          recordPriority(ctx)
          return next()
        })
        nestedRouter.use('/switch', recordPriority)
        nestedRouter.get('/switch/:name', ctx => { ctx.status = 200 })
        const nestedDispatch = nestedRouter.routes()
        router.get('/switch/:id', (ctx, next) => {
          ctx.routerPath = ctx.path
          return nestedDispatch(ctx, next)
        })
        router.get('/pipeline/:id', (ctx, next) => {
          if (ctx.params.id === 'before') recordPriority(ctx)
          if (ctx.params.id === 'nested') {
            ctx.routerPath = ctx.path
            return nestedDispatch(ctx, next)
          }
          return next()
        }, ctx => {
          if (ctx.params.id === 'after') recordPriority(ctx)
        })
        router.get('/failure', async () => { throw new Error('async handler') }, () => {
          assert.fail('later callback ran')
        })
        router.get('/products/12345', ctx => { ctx.status = 200 })
        router.use('/products/123456789', ctx => { ctx.status = 200 })
        router.get('/methods/123456789', ctx => { ctx.status = 200 })
        secondRouter.get('/layered/123456789', ctx => { ctx.status = 200 })

        const app = createApp(Koa)
        app.silent = true
        app.use(router.routes())
        await assertPaths(app, [
          ['/products/42', '2'],
          ['/products/12345', '-1'],
          ['/products/123456789', '-1'],
          ['/products/method', '-1'],
          ['/products/route', '-1'],
          ['/products/null-route', '-1'],
          ['/methods/123456789', '-1'],
          ['/pipeline/before', '-1'],
          ['/pipeline/after', '2'],
          ['/pipeline/nested', '-1'],
          ['/switch/42', '-1'],
        ], '/failure')

        const layered = createApp(Koa)
        layered.use(router.routes())
        layered.use(secondRouter.routes())
        await assertPaths(layered, [
          ['/products/first', '-1', true],
          ['/layered/123456789', '-1'],
        ])

        const reversed = createApp(Koa)
        if (typeof reversed.compose === 'function') {
          const compose = reversed.compose
          let composerReads = 0
          const prototype = Object.create(Object.getPrototypeOf(reversed))
          Object.defineProperty(prototype, 'compose', {
            get () {
              composerReads++
              return stack => compose([stack[0], ...stack.slice(1).reverse()])
            },
          })
          Object.setPrototypeOf(reversed, prototype)
          delete reversed.compose
          reversed.use(secondRouter.routes())
          reversed.use(router.routes())
          await assertPaths(reversed, [['/products/first', '-1', true]])
          assert.strictEqual(composerReads, 1)
        }

        const optionsRouter = new Router()
        optionsRouter.get('/products/:id', async (ctx, next) => {
          if (ctx.params.id === 'after-methods') {
            ctx.routePath = '/products/:id'
            ctx.status = 200
            await next()
          }
          recordPriority(ctx)
        })
        const methodOptions = [
          [undefined, '2'],
          [{ throw: true, methodNotAllowed () { return new Error('405') } }, '-1'],
        ]
        for (const [options, priority] of methodOptions) {
          const withMethods = createApp(Koa)
          withMethods.use(optionsRouter.routes())
          withMethods.use(optionsRouter.allowedMethods(options))
          const paths = [['/products/42', priority]]
          if (options === undefined) paths.push(['/products/after-methods', '2'])
          await assertPaths(withMethods, paths)
        }
      })
    })
  })
})
