'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { storage } = require('../../datadog-core')
const { ERROR_MESSAGE } = require('../../dd-trace/src/constants')
const { getDataStreamsContext, setDataStreamsContext } = require('../../dd-trace/src/datastreams/context')
const agent = require('../../dd-trace/test/plugins/agent')
const { withVersions } = require('../../dd-trace/test/setup/mocha')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const sort = spans => spans.sort((a, b) => a.start.toString() >= b.start.toString() ? 1 : -1)

describe('Plugin', () => {
  let Router
  let appListener

  function defaultErrorHandler (req, res) {
    return err => {
      res.writeHead(err ? 500 : 404)
      res.end()
    }
  }

  function server (router, errorHandler = defaultErrorHandler) {
    return http.createServer((req, res) => {
      return router(req, res, errorHandler(req, res))
    })
  }

  function nextServerSpan () {
    return agent.assertSomeTraces(traces => {
      const span = traces.flat().find(span => span.type === 'web')
      assert.ok(span)
      return span
    })
  }

  describe('router', () => {
    withVersions('router', 'router', (version, _, resolvedVersion) => {
      afterEach(() => {
        appListener && appListener.close()
      })

      describe('without HTTP tracing', () => {
        let tracer

        before(async () => {
          tracer = await agent.load('router')
        })

        after(() => agent.close())

        for (const manual of [false, true]) {
          const title = manual
            ? 'preserves the caller store when a nested middleware starts tracing'
            : 'leaves the caller store untouched when no middleware has a parent'

          it(title, async () => {
            Router = require(`../../../versions/router@${version}`).get()
            const router = Router()
            const legacy = storage('legacy')
            let beforeRouter
            let afterRouter
            let traced

            router.use((req, res, next) => {
              if (manual) {
                tracer.trace('manual', () => next())
              } else {
                next()
              }
            })
            router.get('/items', (req, res) => {
              traced = Boolean(tracer.scope().active())
              res.end()
            })

            appListener = http.createServer((req, res) => {
              beforeRouter = legacy.getStore()
              router(req, res, defaultErrorHandler(req, res))
              afterRouter = legacy.getStore()
            }).listen(0, '127.0.0.1')
            await once(appListener, 'listening')
            const response = await httpRequest.get('http://127.0.0.1:' + appListener.address().port + '/items')

            assert.strictEqual(response.status, 200)
            assert.strictEqual(traced, manual)
            assert.strictEqual(afterRouter, beforeRouter)
          })
        }
      })

      describe('with middleware disabled', () => {
        before(() => {
          return agent.load(['http', 'router'], [{}, { middleware: false }])
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          Router = require(`../../../versions/router@${version}`).get()
        })

        it('inherits and restores data streams context across nested middleware', async () => {
          const router = Router()
          const parentPathway = { hash: 1n }
          const routePathway = { hash: 2n }
          let inheritedPathway
          let restoredPathway

          router.use((req, res, next) => {
            setDataStreamsContext(parentPathway)
            next()
            restoredPathway = getDataStreamsContext()
            res.end()
          })
          router.get('/items', () => {
            inheritedPathway = getDataStreamsContext()
            setDataStreamsContext(routePathway)
          })

          appListener = server(router).listen(0, '127.0.0.1')
          await once(appListener, 'listening')
          const response = await httpRequest.get('http://127.0.0.1:' + appListener.address().port + '/items')

          assert.strictEqual(response.status, 200)
          assert.strictEqual(inheritedPathway, parentPathway)
          assert.strictEqual(restoredPathway, parentPathway)
        })

        for (const { title, method, options, paths, url, nested = true } of [
          {
            title: 'caseSensitive',
            method: 'get',
            options: { caseSensitive: true },
            paths: ['/Items/:alternate', '/items/:id//'],
            url: '/items/42',
          },
          {
            title: 'strict',
            method: 'get',
            options: { strict: true },
            paths: ['/items/:alternate', '/items/:id/'],
            url: '/items/42/',
          },
          {
            title: 'prefix matching on a strict router',
            method: 'use',
            options: { strict: true, caseSensitive: true },
            paths: ['/Items/:alternate', '/items/:id//'],
            url: '/items/42/tail',
          },
          {
            title: 'the selected route beside a root alternative',
            method: 'get',
            paths: ['/', '/items/:id'],
            url: '/items/42',
            nested: false,
          },
          {
            title: 'the selected route beside a nested root alternative',
            method: 'get',
            paths: ['/', '/items/:id'],
            url: '/items/42',
          },
        ]) {
          it('uses ' + title + ' for a grouped path', async function () {
            if (semver.lt(resolvedVersion, '2.0.0')) this.skip()

            const router = Router(options)
            router[method](nested ? [paths, '/health'] : paths, (req, res) => res.end(req.params.id))
            appListener = server(router).listen(0, '127.0.0.1')
            await once(appListener, 'listening')
            const [response, span] = await Promise.all([
              httpRequest.get('http://127.0.0.1:' + appListener.address().port + url),
              nextServerSpan(),
            ])
            assert.strictEqual(response.status, 200)
            assert.strictEqual(String(response.data), '42')
            assert.strictEqual(span.resource, 'GET ' + paths[1])
            assert.strictEqual(span.meta['http.route'], paths[1])
          })
        }

        for (const flag of ['g', 'y']) {
          it('preserves the original RegExp state on Router 1 with the ' + flag + ' flag', async function () {
            if (semver.gte(resolvedVersion, '2.0.0')) this.skip()

            const pattern = new RegExp('^/items/([^/]+)$', flag)
            const route = '(' + pattern + ')'
            const router = Router()
            router.get([pattern, '/health'], (_req, res) => res.end(String(pattern.lastIndex)))
            pattern.lastIndex = 2
            appListener = server(router).listen(0, '127.0.0.1')
            await once(appListener, 'listening')
            const url = 'http://127.0.0.1:' + appListener.address().port + '/items/42'

            const [response, span] = await Promise.all([httpRequest.get(url), nextServerSpan()])
            assert.strictEqual(String(response.data), '2')
            assert.strictEqual(span.resource, 'GET ' + route)
          })

          it('preserves a grouped RegExp with the ' + flag + ' flag', async function () {
            if (semver.lt(resolvedVersion, '2.0.0')) this.skip()

            const pattern = new RegExp('^/items/([^/]+)$', flag)
            const router = Router({ caseSensitive: true })
            router.get(['/Items/:id', pattern], (_req, res) => res.end(String(pattern.lastIndex)))
            appListener = server(router).listen(0, '127.0.0.1')
            await once(appListener, 'listening')
            const url = 'http://127.0.0.1:' + appListener.address().port + '/items/42'
            const [first] = await Promise.all([
              httpRequest.get(url),
              agent.assertFirstTraceSpan({ resource: 'GET (' + pattern + ')' }),
            ])
            assert.strictEqual(String(first.data), '9')

            const second = await httpRequest.get(url, { validateStatus: () => true })
            assert.strictEqual(second.status, 404)
          })

          it('reports the string fallback after a grouped RegExp with the ' + flag + ' flag', async function () {
            if (semver.lt(resolvedVersion, '2.0.0')) this.skip()

            const pattern = new RegExp('^/items/([^/]+)$', flag)
            const router = Router()
            router.get([pattern, '/items/:id'], (req, res) => {
              res.end(JSON.stringify({ params: req.params, lastIndex: pattern.lastIndex }))
            })
            appListener = server(router).listen(0, '127.0.0.1')
            await once(appListener, 'listening')
            const url = 'http://127.0.0.1:' + appListener.address().port + '/items/42'

            for (const { route, params, lastIndex } of [
              { route: '(' + pattern + ')', params: { 0: '42' }, lastIndex: 9 },
              { route: '/items/:id', params: { id: '42' }, lastIndex: 0 },
            ]) {
              const [response, span] = await Promise.all([
                httpRequest.get(url),
                nextServerSpan(),
              ])
              assert.strictEqual(response.status, 200)
              assert.deepStrictEqual(response.data, { params, lastIndex })
              assert.strictEqual(span.resource, 'GET ' + route)
              assert.strictEqual(span.meta['http.route'], route)
            }
          })
        }

        it('reports the RegExp when a grouped string only matches the consumed substring', async function () {
          if (semver.lt(resolvedVersion, '2.0.0')) this.skip()

          const pattern = /^\/items\/([^/]+)/
          const route = '(' + pattern + ')'
          const router = Router()
          router.get(['/items/:id/', pattern], (req, res) => res.end(JSON.stringify(req.params)))
          appListener = server(router).listen(0, '127.0.0.1')
          await once(appListener, 'listening')
          const url = 'http://127.0.0.1:' + appListener.address().port + '/items/42/tail'

          const [response, span] = await Promise.all([
            httpRequest.get(url),
            nextServerSpan(),
          ])
          assert.strictEqual(response.status, 200)
          assert.deepStrictEqual(response.data, { 0: '42' })
          assert.strictEqual(span.resource, 'GET ' + route)
          assert.strictEqual(span.meta['http.route'], route)
        })

        it('should still set the route on the request span with nested routers', done => {
          const router = Router()
          const childRouter = Router()

          childRouter.use('/child/:id', (req, res) => {
            res.writeHead(200)
            res.end()
          })

          router.use('/parent', childRouter)

          appListener = server(router).listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])
                const requestSpan = spans[0]

                // Route tracking should still work — resource includes the route
                assert.strictEqual(requestSpan.resource, 'GET /parent/child/:id')
                assert.strictEqual(requestSpan.type, 'web')
                assert.strictEqual(requestSpan.meta['http.route'], '/parent/child/:id')
                assert.strictEqual(requestSpan.meta['http.method'], 'GET')
                assert.strictEqual(requestSpan.meta['http.status_code'], '200')

                // No router.middleware spans should be created
                for (const span of spans) {
                  assert.notStrictEqual(span.name, 'router.middleware')
                }
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/parent/child/123`)
              .catch(done)
          })
        })
      })

      describe('without configuration', () => {
        const itWithRequestLocalRoutes = semver.gte(resolvedVersion, '2.0.0') ? it : it.skip

        before(() => {
          return agent.load(['http', 'router'])
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          Router = require(`../../../versions/router@${version}`).get()
        })

        it('should copy custom prototypes on routers', () => {
          const router = Router()
          class ChildRouter extends Router {
            get foo () {
              return 'bar'
            }
          }
          const childRouter = new ChildRouter()
          childRouter.hello = 'goodbye'

          childRouter.use('/child/:id', (req, res) => {
            res.writeHead(200)
            res.end()
          })

          router.use('/parent', childRouter)
          const index = router.stack.length - 1
          assert.strictEqual(router.stack[index].handle.hello, 'goodbye')
          assert.strictEqual(router.stack[index].handle.foo, 'bar')
        })

        it('should add the route to the request span', done => {
          const router = Router()
          const childRouter = Router()

          childRouter.use('/child/:id', (req, res) => {
            res.writeHead(200)
            res.end()
          })

          router.use('/parent', childRouter)

          appListener = server(router).listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /parent/child/:id')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/parent/child/123`)
              .catch(done)
          })
        })

        for (const { childPaths, route } of [
          { childPaths: ['/child/:id', '/kid/:id'], route: '/guardian/kid/:id' },
          {
            childPaths: [/^\/child\/([^/]+)/, /^\/kid\/([^/]+)/],
            route: '/guardian(/^\\/kid\\/([^/]+)/)',
          },
        ]) {
          it(`should add the matching route from ${childPaths} to the request span`, async () => {
            const router = Router()
            const childRouter = Router()
            childRouter.use(childPaths, (req, res) => res.end('matched'))
            router.use(['/parent', '/guardian'], childRouter)

            appListener = server(router).listen(0, 'localhost')
            await once(appListener, 'listening')
            const [, response] = await Promise.all([
              agent.assertSomeTraces(traces => {
                const root = sort(traces[0])[0]
                assert.strictEqual(root.resource, `GET ${route}`)
                assert.strictEqual(root.meta['http.route'], route)
              }),
              httpRequest.get(`http://localhost:${appListener.address().port}/guardian/kid/123`),
            ])
            assert.strictEqual(response.data, 'matched')
          })
        }

        itWithRequestLocalRoutes('should keep matched routes local while parameter callbacks overlap', async () => {
          const parent = Router()
          const router = Router({ mergeParams: true })
          parent.use('/tenant/:tenant', router)
          const gates = new Map()
          let allEntered
          const entered = new Promise(resolve => { allEntered = resolve })
          router.param('id', async (req, res, next, id) => {
            await new Promise(resolve => {
              gates.set(id, resolve)
              if (gates.size === 2) allEntered()
            })
            next()
          })
          router.use(['/first/:id', '/second/:id'], (req, res) => res.end(JSON.stringify(req.params)))
          appListener = server(parent).listen(0, 'localhost')
          await once(appListener, 'listening')

          const routes = new Set()
          const traces = agent.assertSomeTraces(batch => {
            for (const trace of batch) {
              routes.add(sort(trace)[0].resource)
            }
            assert.deepStrictEqual(routes, new Set(['GET /tenant/:tenant/first/:id', 'GET /tenant/:tenant/second/:id']))
          })
          const responses = Promise.all([
            httpRequest.get(`http://localhost:${appListener.address().port}/tenant/a/first/1`),
            httpRequest.get(`http://localhost:${appListener.address().port}/tenant/b/second/2`),
          ])
          const [results] = await Promise.all([
            responses,
            traces,
            (async () => {
              await entered
              for (const id of ['2', '1']) {
                const resume = gates.get(id)
                resume()
              }
            })(),
          ])
          assert.deepStrictEqual(results.map(response => response.data), [{ tenant: 'a', id: '1' }, {
            tenant: 'b',
            id: '2',
          }])
        })

        itWithRequestLocalRoutes('should forward a matching error to the selected error handler', async () => {
          const router = Router()
          router.get(['/items/:id', '/health'], (_req, res) => res.end('unexpected'))
          router.use(['/fallback', '/items'], (error, req, res, next) => {
            res.writeHead(error.status)
            res.end(error.message)
          })
          appListener = server(router).listen(0, '127.0.0.1')
          await once(appListener, 'listening')
          const url = 'http://127.0.0.1:' + appListener.address().port + '/items/%ZZ'

          const [response, span] = await Promise.all([
            httpRequest.get(url, { validateStatus: () => true }),
            nextServerSpan(),
          ])
          assert.strictEqual(response.status, 400)
          assert.strictEqual(response.data, "Failed to decode param '%ZZ'")
          assert.strictEqual(span.resource, 'GET /items')
          assert.strictEqual(span.meta['http.route'], '/items')
        })

        itWithRequestLocalRoutes('should discard matches rejected by the prefix or method check', async () => {
          const router = Router()
          const unexpected = (req, res) => res.end('unexpected')
          router.use(['/other', /^\/items/], unexpected)
          router.post(['/other', '/itemsX/:id'], unexpected)
          router.use([['/itemsX/:id', '/health']], (req, res) => res.end(req.params.id))
          appListener = server(router).listen(0, '127.0.0.1')
          await once(appListener, 'listening')
          const url = 'http://127.0.0.1:' + appListener.address().port + '/itemsX/42'

          const [response, span] = await Promise.all([httpRequest.get(url), nextServerSpan()])
          assert.strictEqual(String(response.data), '42')
          assert.strictEqual(span.resource, 'GET /itemsX/:id')
          assert.strictEqual(span.meta['http.route'], '/itemsX/:id')
        })

        itWithRequestLocalRoutes('should use the native case-sensitive pattern for error handlers', async () => {
          const router = Router({ caseSensitive: true })
          const failure = new Error('failure')
          router.use((req, res, next) => next(failure))
          router.use(['/KID/:id', '/kid/:id'], (error, req, res, next) => {
            assert.strictEqual(error, failure)
            res.end(error.message)
          })
          appListener = server(router).listen(0, 'localhost')
          await once(appListener, 'listening')
          const [, response] = await Promise.all([
            agent.assertSomeTraces(traces => {
              const root = sort(traces[0])[0]
              assert.strictEqual(root.resource, 'GET /kid/:id')
              assert.strictEqual(root.meta['http.route'], '/kid/:id')
            }),
            httpRequest.get(`http://localhost:${appListener.address().port}/kid/123`),
          ])
          assert.strictEqual(response.data, 'failure')
        })

        it('should keep req.next equal to the next passed to middleware', async () => {
          const router = Router()
          const childRouter = Router()
          const seen = []

          router.use((req, res, next) => {
            seen.push(next === req.next)
            next()
          })
          childRouter.use((req, res, next) => {
            seen.push(next === req.next)
            next()
          })
          router.use(childRouter)
          router.use((req, res, next) => {
            seen.push(next === req.next)
            res.end()
          })

          const httpd = server(router).listen(0, 'localhost')
          await once(httpd, 'listening')
          await httpRequest.get(`http://localhost:${httpd.address().port}/`)
          httpd.close()

          assert.deepStrictEqual(seen, [true, true, true])
        })

        it('should keep req.next at the router level inside route handlers', async () => {
          const router = Router()

          // `req.next` advances to the next route, not to the current route's next handler.
          router.get('/next', (req, res) => req.next(), (req, res) => res.end('same route'))
          router.get('/next', (req, res) => res.end('next route'))

          const httpd = server(router).listen(0, 'localhost')
          await once(httpd, 'listening')
          const response = await httpRequest.get(`http://localhost:${httpd.address().port}/next`)
          httpd.close()

          assert.strictEqual(response.data, 'next route')
        })

        it('should finish middleware spans when req.next() is called', async () => {
          const router = Router()
          let span

          router.use((req, res, next) => {
            span = storage('legacy').getStore()?.span
            sinon.spy(span, 'finish')
            req.next()
          })
          router.use((req, res) => {
            sinon.assert.called(span.finish)
            res.end()
          })

          const httpd = server(router).listen(0, 'localhost')
          await once(httpd, 'listening')
          const response = await httpRequest.get(`http://localhost:${httpd.address().port}/`)
          httpd.close()

          assert.strictEqual(response.status, 200)
        })

        it('should tag the middleware span with errors forwarded through req.next', async () => {
          const router = Router()
          const error = new Error('forwarded')

          router.use(function forward (req, res) {
            req.next(error)
          })

          const tracePromise = agent.assertSomeTraces(traces => {
            const span = traces[0].find(span => span.name === 'router.middleware' && span.resource === 'forward')
            assert.ok(span, 'the forwarding middleware should have a span')
            assert.strictEqual(span.error, 1)
            assert.strictEqual(span.meta[ERROR_MESSAGE], 'forwarded')
          })

          const httpd = server(router).listen(0, 'localhost')
          await once(httpd, 'listening')
          const responsePromise = httpRequest.get(`http://localhost:${httpd.address().port}/`, {
            validateStatus: () => true,
          })
          const [, response] = await Promise.all([tracePromise, responsePromise])
          httpd.close()

          assert.strictEqual(response.status, 500)
        })

        it('should not error a span when using next("route") with a string', async () => {
          const router = Router()

          router.use((req, res, next) => {
            return next('route')
          })
          router.get('/foo', [[[(_req, _res, next) => { next() }]]], (req, res) => {
            res.end()
          })

          const agentPromise = agent.assertSomeTraces(traces => {
            for (const span of traces[0]) {
              assert.strictEqual(span.error, 0)
            }
          }, { rejectFirst: true })

          const httpd = server(router).listen(0, 'localhost')
          await once(httpd, 'listening')
          const port = httpd.address().port
          const reqPromise = httpRequest.get(`http://localhost:${port}/foo`)

          return Promise.all([agentPromise, reqPromise])
        })

        it('should not error a span when using next("router") with a string', async () => {
          const router = Router()

          router.use((req, res, next) => {
            return next('router')
          })
          router.get('/foo', (req, res) => {
            res.end()
          })

          const agentPromise = agent.assertSomeTraces(traces => {
            for (const span of traces[0]) {
              assert.strictEqual(span.error, 0)
            }
          }, { rejectFirst: true })

          const httpd = server(router, (req, res) => err => res.end()).listen(0, 'localhost')
          await once(httpd, 'listening')
          const port = httpd.address().port
          const reqPromise = httpRequest.get(`http://localhost:${port}/foo`)

          return Promise.all([agentPromise, reqPromise])
        })
      })
    })
  })
})
