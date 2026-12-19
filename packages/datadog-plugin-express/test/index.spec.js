'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { once } = require('node:events')
const { METHODS } = require('node:http')
const { inspect } = require('node:util')

const dc = require('dc-polyfill')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../integration-tests/helpers')
const { NODE_MAJOR } = require('../../../version')
const { storage } = require('../../datadog-core')
const { ERROR_MESSAGE, ERROR_STACK, ERROR_TYPE } = require('../../dd-trace/src/constants')
const web = require('../../dd-trace/src/plugins/util/web')
const agent = require('../../dd-trace/test/plugins/agent')
const { temporaryWarningExceptions } = require('../../dd-trace/test/setup/core')
const { withVersions } = require('../../dd-trace/test/setup/mocha')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const sort = spans => spans.sort((a, b) => a.start.toString() >= b.start.toString() ? 1 : -1)

describe('Plugin', () => {
  let tracer
  let express
  let appListener

  describe('express', () => {
    withVersions('express', 'express', version => {
    // Express.js 4.10.5 and below have a Node.js incompatibility in the `fresh` package RE res._headers missing
      if (semver.intersects(version, '<=4.10.5') && NODE_MAJOR >= 24) {
        describe.skip(
          `refusing to run tests as express@${version} is incompatible with Node.js ${NODE_MAJOR}`,
          () => {}
        )
        return
      }

      beforeEach(() => {
        tracer = require('../../dd-trace')
      })

      afterEach(() => {
        appListener && appListener.close()
        appListener = null
      })

      describe('without http', () => {
        before(() => {
          return agent.load(['express', 'router'], [{ client: false }, {}])
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          express = require(`../../../versions/express@${version}`).get()
        })

        it('should not instrument', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertNoTraces(() => {
                throw new Error('Agent received an unexpected trace.')
              }, { timeoutMs: 100 })
              .then(done, done)

            httpRequest
              .get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should ignore middleware errors', (done) => {
          const app = express()

          app.use(() => { throw new Error('boom') })
          app.use((err, req, res, next) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest
              .get(`http://localhost:${port}/user`)
              .then(() => done())
              .catch(done)
          })
        })
      })

      describe('with OTel semantics enabled', () => {
        before(() => {
          process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
          return agent.load(['express', 'http', 'router'], [{}, { client: false }, {}])
        })

        after(() => {
          delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
          return agent.close()
        })

        beforeEach(() => {
          express = require(`../../../versions/express@${version}`).get()
        })

        it('records the OpenTelemetry request attributes on the root span at span start', async () => {
          const app = express()
          let live

          app.post('/x', (req, res) => {
            live = { ...web.root(req).context().getTags() }
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')
          const { port } = appListener.address()

          await Promise.all([
            agent.assertSomeTraces(traces => {
              const span = traces[0].find(span => span.meta['span.kind'] === 'server')
              assertObjectContains(span, {
                resource: 'POST /x',
                meta: { 'http.request.method': 'POST', 'http.route': '/x', 'url.path': '/x' },
                metrics: { 'http.response.status_code': 200 },
              })
            }),
            httpRequest.request(`http://localhost:${port}/x`, { method: 'POST' }),
          ])

          assertObjectContains(live, {
            'http.request.method': 'POST',
            'url.path': '/x',
            'url.scheme': 'http',
            'server.address': 'localhost',
            'server.port': port,
          })
          for (const key of ['http.method', 'http.url', 'http.useragent']) {
            assert.ok(!Object.hasOwn(live, key), `${key} must not be recorded in OTel mode`)
          }
        })
      })

      describe('without configuration', () => {
        before(() => {
          return agent.load(['express', 'http', 'router'], [{}, { client: false }, {}])
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          express = require(`../../../versions/express@${version}`).get()
        })

        it('should do automatic instrumentation on app routes', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  service: 'test',
                  type: 'web',
                  resource: 'GET /user',
                  meta: {
                    component: 'express',
                    'span.kind': 'server',
                    'http.url': `http://localhost:${port}/user`,
                    'http.method': 'GET',
                    'http.status_code': '200',
                    'http.route': '/user',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should instrument a QUERY endpoint with a request body', async function () {
          if (!METHODS.includes('QUERY') || !semver.intersects(version, '>=4.16.0')) {
            // QUERY requires runtime support; the endpoint uses Express's built-in JSON parser.
            this.skip()
          }
          const app = express()
          app.query('/user/:id', express.json(), (req, res) => {
            res.json({ id: req.params.id, filter: req.body.filter })
          })

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')
          const port = appListener.address().port
          const [, response] = await Promise.all([
            agent.assertFirstTraceSpan({
              name: 'express.request',
              resource: 'QUERY /user/:id',
              meta: {
                'http.method': 'QUERY',
                'http.route': '/user/:id',
                'http.status_code': '200',
              },
            }),
            httpRequest({ url: `http://localhost:${port}/user/42`, method: 'QUERY', data: { filter: 'books' } }),
          ])
          assert.deepStrictEqual(response.data, { id: '42', filter: 'books' })
        })

        it('should do automatic instrumentation on routers', done => {
          const app = express()
          const router = express.Router()

          router.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  service: 'test',
                  type: 'web',
                  resource: 'GET /app/user/:id',
                  meta: {
                    component: 'express',
                    '_dd.integration': 'express',
                    'span.kind': 'server',
                    'http.url': `http://localhost:${port}/app/user/1`,
                    'http.method': 'GET',
                    'http.status_code': '200',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should do automatic instrumentation on routes', done => {
          const app = express()
          const router = express.Router()

          router
            .route('/user/:id')
            .all((req, res) => {
              res.status(200).send()
            })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  service: 'test',
                  type: 'web',
                  resource: 'GET /app/user/:id',
                  meta: {
                    component: 'express',
                    'span.kind': 'server',
                    'http.url': `http://localhost:${port}/app/user/1`,
                    'http.method': 'GET',
                    'http.status_code': '200',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should do automatic instrumentation on middleware', done => {
          const app = express()
          const router = express.Router()

          router.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          app.use(function named (req, res, next) { next() })
          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])
                const isExpress4 = semver.intersects(version, '<5.0.0')
                let index = 0
                const whichMiddleware = isExpress4 ? 'express' : 'router'

                const rootSpan = spans[index++]
                assertObjectContains(rootSpan, {
                  resource: 'GET /app/user/:id',
                  name: 'express.request',
                  meta: {
                    component: 'express',
                  },
                })

                if (isExpress4) {
                  assertObjectContains(spans[index], {
                    resource: 'query',
                    name: 'express.middleware',
                    meta: {
                      component: 'express',
                    },
                  })
                  assert.strictEqual(spans[index].parent_id.toString(), rootSpan.span_id.toString())
                  index++

                  assertObjectContains(spans[index], {
                    resource: 'expressInit',
                    name: 'express.middleware',
                    meta: {
                      component: 'express',
                    },
                  })
                  assert.strictEqual(spans[index].parent_id.toString(), rootSpan.span_id.toString())
                  index++
                }

                assertObjectContains(spans[index], {
                  resource: 'named',
                  name: `${whichMiddleware}.middleware`,
                  meta: {
                    component: whichMiddleware,
                  },
                })
                assert.strictEqual(spans[index].parent_id.toString(), rootSpan.span_id.toString())
                index++

                assertObjectContains(spans[index], {
                  resource: 'router',
                  name: `${whichMiddleware}.middleware`,
                  meta: {
                    component: whichMiddleware,
                  },
                })
                assert.strictEqual(spans[index].parent_id.toString(), rootSpan.span_id.toString())
                index++

                if (isExpress4) {
                  assert.match(spans[index].resource, /^bound\s.*$/)
                } else {
                  assert.strictEqual(spans[index].resource, 'handle')
                }
                assertObjectContains(spans[index], {
                  name: `${whichMiddleware}.middleware`,
                  meta: {
                    component: whichMiddleware,
                  },
                })
                assert.strictEqual(spans[index].parent_id.toString(), spans[index - 1].span_id.toString())
                index++

                assertObjectContains(spans[index], {
                  resource: '<anonymous>',
                  name: `${whichMiddleware}.middleware`,
                  meta: {
                    component: whichMiddleware,
                  },
                })
                assert.strictEqual(spans[index].parent_id.toString(), spans[index - 1].span_id.toString())

                assert.strictEqual(index, spans.length - 1)
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should dispatch tracer-wrapped request middleware', async () => {
          const app = express()

          function requestMiddleware (request, response, next) {
            response.locals.path = request.path
            next()
          }

          const middleware = tracer.wrap('request.middleware', requestMiddleware)

          app.use(middleware)
          app.get('/wrapped', (request, response) => {
            response.status(200).send(response.locals.path)
          })

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')

          const port = appListener.address().port
          const tracePromise = agent.assertSomeTraces(traces => {
            assert.ok(traces[0].some(span => span.name === 'request.middleware'))
          })
          const responsePromise = httpRequest.get(`http://localhost:${port}/wrapped`)
          const [, response] = await Promise.all([tracePromise, responsePromise])

          assert.strictEqual(middleware.length, 3)
          assert.strictEqual(response.status, 200)
          assert.strictEqual(response.data, '/wrapped')
        })

        it('should dispatch tracer-wrapped error middleware', async () => {
          const app = express()

          app.use(() => { throw new Error('boom') })

          function errorMiddleware (error, request, response, next) {
            next()
            response.status(418).send(`${error.message}:${request.path}`)
          }

          const middleware = tracer.wrap('error.middleware', errorMiddleware)
          app.use(middleware)
          app.use((_request, _response, _next) => {})

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')

          const port = appListener.address().port
          const tracePromise = agent.assertSomeTraces(traces => {
            assert.ok(traces[0].some(span => span.name === 'error.middleware'))
          })
          const responsePromise = httpRequest.get(`http://localhost:${port}/wrapped`, {
            validateStatus: status => status === 418,
          })
          const [, response] = await Promise.all([tracePromise, responsePromise])

          assert.strictEqual(middleware.length, 4)
          assert.strictEqual(response.status, 418)
          assert.strictEqual(response.data, 'boom:/wrapped')
        })

        it('should do automatic instrumentation on middleware that break the async context', done => {
          let next

          const app = express()
          const interval = setInterval(() => {
            if (next) {
              next()
              clearInterval(interval)
            }
          })

          app.use(function breaking (req, res, _next) {
            next = _next
          })
          app.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                const breakingSpanIndex = semver.intersects(version, '<5.0.0') ? 3 : 1
                const whichMiddleware = semver.intersects(version, '<5.0.0')
                  ? 'express'
                  : 'router'

                assertObjectContains(spans[0], {
                  resource: 'GET /user/:id',
                  name: 'express.request',
                  meta: {
                    component: 'express',
                  },
                })
                assertObjectContains(spans[breakingSpanIndex], {
                  resource: 'breaking',
                  name: `${whichMiddleware}.middleware`,
                  meta: {
                    component: whichMiddleware,
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user/1`)
              .catch(done)
          })
        })

        it('should handle errors on middleware that break the async context', done => {
          let next

          const error = new Error('boom')
          const app = express()
          const interval = setInterval(() => {
            if (next) {
              next()
              clearInterval(interval)
            }
          })

          app.use(function breaking (req, res, _next) {
            next = _next
          })
          app.use(() => { throw error })
          app.use((err, req, res, next) => next())
          app.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])
                const errorSpanIndex = semver.intersects(version, '<5.0.0') ? 4 : 2
                const whichMiddleware = semver.intersects(version, '<5.0.0')
                  ? 'express'
                  : 'router'

                assertObjectContains(spans[0], {
                  name: 'express.request',
                  meta: {
                    component: 'express',
                  },
                })
                assertObjectContains(spans[errorSpanIndex], {
                  name: `${whichMiddleware}.middleware`,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    component: whichMiddleware,
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user/1`)
              .catch(done)
          })
        })

        it('should surround matchers based on regular expressions', done => {
          const app = express()
          const router = express.Router()

          router.get(/^\/user\/(\d)$/, (req, res) => {
            res.status(200).send()
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app(/^\\/user\\/(\\d)$/)')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should support a nested array of paths on the router', done => {
          const app = express()
          const router = express.Router()

          router.get([['/user/:id'], '/users/:id'], (req, res, next) => {
            res.status(200).send()
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app/user/:id')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should only keep the last matching path of a middleware stack', done => {
          const app = express()
          const router = express.Router()

          router.use('/', (req, res, next) => next())
          router.use('/*splat', (req, res, next) => next())
          router.use('/bar', (req, res, next) => next())
          router.use('/bar', (req, res, next) => {
            res.status(200).send()
          })

          app.use('/', (req, res, next) => next())
          app.use('/*splat', (req, res, next) => next())
          app.use('/foo/bar', (req, res, next) => next())
          app.use('/foo', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /foo/bar')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/foo/bar`)
              .catch(done)
          })
        })

        it('should support asynchronous routers', done => {
          const app = express()
          const router = express.Router()

          router.get('/user/:id', (req, res) => {
            setTimeout(() => res.status(200).send())
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app/user/:id')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should support asynchronous middlewares', done => {
          const app = express()
          const router = express.Router()

          router.use((req, res, next) => setTimeout(() => next()))
          router.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app/user/:id')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should support nested applications', done => {
          const app = express()
          const childApp = express()

          childApp.use('/child', (req, res) => {
            res.status(200).send()
          })

          app.use('/parent', childApp)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans.filter(span => span.name === 'express.request').length, 1)
                assertObjectContains(spans[0], {
                  resource: 'GET /parent/child',
                  meta: {
                    component: 'express',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/parent/child`)
              .catch(done)
          })
        })

        it('should finish middleware spans when next() is called', done => {
          const app = express()

          let span

          app.use((req, res, next) => {
            span = storage('legacy').getStore()?.span

            sinon.spy(span, 'finish')

            next()
          })

          app.use((req, res, next) => {
            sinon.assert.called(span.finish)
            res.status(200).send()
            done()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should keep req.next equal to the next passed to middleware', async () => {
          const app = express()
          const router = express.Router()
          const seen = []

          app.use((req, res, next) => {
            seen.push(next === req.next)
            next()
          })
          // Nested routers set `req.next` themselves only from express 4.2.0.
          const routersSetReqNext = semver.gte(require(`../../../versions/express@${version}`).version(), '4.2.0')
          router.use((req, res, next) => {
            if (routersSetReqNext) seen.push(next === req.next)
            next()
          })
          app.use(router)
          app.use((req, res, next) => {
            seen.push(next === req.next)
            // express passes `req.next` to a negotiated formatter in every version;
            // only newer versions pass arguments to `.default`.
            res.format({
              text: (formatReq, formatRes, formatNext) => {
                seen.push(formatNext === next)
                res.status(200).send()
              },
            })
          })

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')

          const response = await httpRequest.get(`http://localhost:${appListener.address().port}/`, {
            headers: { accept: 'text/plain' },
          })

          assert.strictEqual(response.status, 200)
          assert.deepStrictEqual(seen, routersSetReqNext ? [true, true, true, true] : [true, true, true])
        })

        it('should keep req.next at the router level inside route handlers', async () => {
          const app = express()

          // res.format hands formatters `req.next`, which must advance to the next
          // route, not to the remaining handlers of the current one.
          app.get('/next', (req, res) => {
            res.format({ text: () => req.next() })
          }, (req, res) => res.send('same route'))
          app.get('/next', (req, res) => res.send('next route'))

          // An unmatched format's 406 must skip route-local error handlers.
          app.get('/406', (req, res) => {
            res.format({ text: () => res.send('text') })
          }, (err, req, res, next) => res.status(500).send('route error handler'))
          app.use((err, req, res, next) => res.status(err.status || 500).send('app error handler'))

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')

          const base = `http://localhost:${appListener.address().port}`
          const next = await httpRequest.get(`${base}/next`, {
            headers: { accept: 'text/plain' },
            validateStatus: () => true,
          })
          const notAcceptable = await httpRequest.get(`${base}/406`, {
            headers: { accept: 'application/json' },
            validateStatus: () => true,
          })

          // express 4.3.0 itself answers a route handler's `req.next()` with a 404 (fixed in 4.3.1).
          if (require(`../../../versions/express@${version}`).version() !== '4.3.0') {
            assert.strictEqual(next.data, 'next route')
          }
          assert.strictEqual(notAcceptable.status, 406)
          assert.strictEqual(notAcceptable.data, 'app error handler')
        })

        it('should tag the middleware span with errors forwarded through req.next', async () => {
          const app = express()

          // An unmatched format forwards a 406 error through `req.next(error)`.
          app.get('/406', function negotiate (req, res) {
            res.format({ text: () => res.send('text') })
          })
          app.use((err, req, res, next) => res.status(err.status || 500).send())

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')

          const tracePromise = agent.assertSomeTraces(traces => {
            // express 5 dispatches through router, whose spans are `router.middleware`.
            const forwarded = traces[0].filter(span => span.name.endsWith('.middleware') && span.error === 1)
            assert.ok(
              forwarded.some(span => span.meta[ERROR_MESSAGE] === 'Not Acceptable'),
              'a middleware span should carry the error forwarded through req.next'
            )
          })
          const responsePromise = httpRequest.get(`http://localhost:${appListener.address().port}/406`, {
            headers: { accept: 'application/json' },
            validateStatus: () => true,
          })
          const [, response] = await Promise.all([tracePromise, responsePromise])

          assert.strictEqual(response.status, 406)
        })

        it('should finish middleware spans when req.next() is called', done => {
          const app = express()

          let span

          app.use((req, res, next) => {
            span = storage('legacy').getStore()?.span

            sinon.spy(span, 'finish')

            req.next()
          })

          app.use((req, res, next) => {
            sinon.assert.called(span.finish)
            res.status(200).send()
            done()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest
              .get(`http://localhost:${port}/app/user/1`)
              .catch(done)
          })
        })

        it('should not lose the current path when changing scope', done => {
          const app = express()
          const router = express.Router()

          router.use((req, res, next) => {
            const childOf = tracer.scope().active()
            const child = tracer.startSpan('child', { childOf })

            tracer.scope().activate(child, () => {
              child.finish()
              next()
            })
          })

          router.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app/user/:id')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/123`)
              .catch(done)
          })
        })

        it('should not lose the current path without a scope', done => {
          const app = express()
          const router = express.Router()

          router.use((req, res, next) => {
            tracer.scope().activate(null, () => next())
          })

          router.get('/user/:id', (req, res) => {
            res.status(200).send()
          })

          app.use('/app', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app/user/:id')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app/user/123`)
              .catch(done)
          })
        })

        it('should not lose the current path on app error', done => {
          const app = express()

          app.get('/app', (req, res, next) => {
            next(new Error())
          })

          app.use((error, req, res, next) => {
            res.status(200).send(error.message)
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app`)
              .catch(done)
          })
        })

        it('should not lose the current path on router error', done => {
          const app = express()
          const Router = express.Router

          const routerA = Router()
          const routerB = Router()

          routerA.get('/a', (req, res) => {
            throw new Error()
          })
          routerB.get('/b', (req, res) => {
            res.status(200).send()
          })

          app.use('/v1', routerA)
          app.use('/v1', routerB)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /v1/a')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/v1/a`)
              .catch(() => {})
          })
        })

        it('should not lose the current path when route handler is a middlware', done => {
          const app = express()

          app.get('/app', (req, res, next) => {
            res.body = 'test'
            next()
          })

          app.use((req, res) => {
            res.status(200).send(req.body)
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app`)
              .catch(done)
          })
        })

        it('long regex should not steal path', function (done) {
          const app = express()

          try {
            app.use(/\/foo\/(bar|baz|bez)/, (req, res, next) => {
              next()
            })
          } catch {
            // eslint-disable-next-line no-console
            console.log('This version of Express (>4.0 <4.6) has broken support for regex routing. Skipping this test.')
            this.skip()
          }

          app.get('/foo/bar', (req, res) => {
            res.status(200).send('')
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /foo/bar')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/foo/bar`)
              .catch(done)
          })
        })

        it('should work with regex having flags', function (done) {
          const app = express()

          try {
            app.use(/\/foo\/(bar|baz|bez)/i, (req, res, next) => {
              next()
            })
          } catch {
            // eslint-disable-next-line no-console
            console.log('This version of Express (>4.0 <4.6) has broken support for regex routing. Skipping this test.')
            this.skip()
          }

          app.get('/foo/bar', (req, res) => {
            res.status(200).send('')
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /foo/bar')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/foo/bar`)
              .catch(done)
          })
        })

        it('long regex child of string router should not steal path', function (done) {
          const app = express()
          const router = express.Router()

          try {
            router.use(/\/(bar|baz|bez)/, (req, res, next) => {
              next()
            })
            app.use('/foo', router)
          } catch {
            // eslint-disable-next-line no-console
            console.log('This version of Express (>4.0 <4.6) has broken support for regex routing. Skipping this test.')
            this.skip()
          }

          app.get('/foo/bar', (req, res) => {
            res.status(200).send('')
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /foo/bar')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/foo/bar`)
              .catch(done)
          })
        })

        it('should not lose the current path on next', done => {
          const app = express()
          const Router = express.Router

          const router = Router()

          router.get('/a', (req, res, next) => {
            res.status(200).send()
            next()
          })

          app.use('/v1', router)

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /v1/a')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/v1/a`)
              .catch(() => {})
          })
        })

        it('should not leak the current scope to other requests when using a task queue', done => {
          const app = express()

          let handler

          const interval = setInterval(() => {
            if (handler) {
              handler()

              clearInterval(interval)

              assert.strictEqual(tracer.scope().active(), null)

              done()
            }
          })

          app.use((req, res, next) => {
            handler = next
          })

          app.get('/app', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest
              .get(`http://localhost:${port}/app`)
              .catch(done)
          })
        })

        it('should fallback to the the verb if a path pattern could not be found', done => {
          const app = express()

          app.use((req, res, next) => res.status(200).send())

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/app`)
              .catch(done)
          })
        })

        it('should activate a scope per middleware', done => {
          const app = express()

          let span

          app.use((req, res, next) => {
            span = tracer.scope().active()

            tracer.scope().activate(null, () => next())
          })

          app.get('/user', (req, res) => {
            res.status(200).send()

            try {
              const activeSpan = tracer.scope().active()
              assert.ok(activeSpan)
              assert.notStrictEqual(activeSpan, span)
              done()
            } catch (e) {
              done(e)
            }
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest.get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should activate a span for every middleware on a route', done => {
          const app = express()

          const span = tracer.startSpan('test')

          app.get(
            '/user',
            (req, res, next) => {
              tracer.scope().activate(span, () => next())
            },
            (req, res, next) => {
              res.status(200).send()

              try {
                const activeSpan = tracer.scope().active()
                assert.ok(activeSpan)
                assert.notStrictEqual(activeSpan, span)
                done()
              } catch (e) {
                done(e)
              }
            }
          )

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest.get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should only include paths for routes that matched', done => {
          const app = express()
          const router = express.Router()

          router.use('/baz', (req, res, next) => next())
          router.get('/user/:id', (req, res) => {
            res.status(200).send()
          })
          router.use('/qux', (req, res, next) => next())

          app.use('/foo', (req, res, next) => next())
          app.use('/app', router)
          app.use('/bar', (req, res, next) => next())

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /app/user/:id')
              })
              .then(done)
              .catch(done)

            httpRequest.get(`http://localhost:${port}/app/user/123`)
              .catch(done)
          })
        })

        it('should extract its parent span from the headers', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assert.strictEqual(spans[0].trace_id.toString(), '1234')
              assert.strictEqual(spans[0].parent_id.toString(), '5678')
            })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                headers: {
                  'x-datadog-trace-id': '1234',
                  'x-datadog-parent-id': '5678',
                  'ot-baggage-foo': 'bar',
                },
              })
              .catch(done)
          })
        })

        it('should handle error status codes', done => {
          const app = express()

          app.use((req, res, next) => {
            next()
          })

          app.get('/user', (req, res) => {
            res.status(500).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                error: 1,
                resource: 'GET /user',
                meta: {
                  'http.status_code': '500',
                  component: 'express',
                },
              })

              done()
            })

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })

        it('should only handle errors for configured status codes', done => {
          const app = express()

          app.use((req, res, next) => {
            next()
          })

          app.get('/user', (req, res) => {
            res.statusCode = 400
            throw new Error('boom')
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                error: 0,
                resource: 'GET /user',
                meta: {
                  'http.status_code': '400',
                  component: 'express',
                },
              })

              done()
            })

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 400,
              })
              .catch(done)
          })
        })

        it('should handle request errors', done => {
          const app = express()
          const error = new Error('boom')

          app.use(() => { throw error })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    'http.status_code': '500',
                    component: 'express',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })

        it('should handle middleware errors', done => {
          const app = express()
          const error = new Error('boom')

          app.use((req, res, next) => next(error))
          app.use((error, req, res, next) => res.status(500).send())

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])
                const secondErrorIndex = spans.length - 2
                const whichMiddleware = semver.intersects(version, '<5.0.0')
                  ? 'express'
                  : 'router'

                assertObjectContains(spans[0], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    component: 'express',
                  },
                })
                assertObjectContains(spans[secondErrorIndex], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    component: whichMiddleware,
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })

        it('records whether repeated next() calls receive error arguments', async () => {
          const app = express()
          const namespace = semver.intersects(version, '<5.0.0') ? 'express' : 'router'
          const repeatChannel = dc.channel(`apm:${namespace}:middleware:repeat`)

          app.use(function twice (req, res, next) {
            next()
            next()
            // Isolate plugin classification from the router control flow after
            // the response has ended.
            repeatChannel.publish({ req, name: 'twice', error: null })
            repeatChannel.publish({ req, name: 'twice', error: false })
            repeatChannel.publish({ req, name: 'twice', error: 0 })
            repeatChannel.publish({ req, name: 'twice', error: 'route' })
            repeatChannel.publish({ req, name: 'twice', error: 'router' })
            repeatChannel.publish({ req, name: 'twice', error: new Error('boom') })
          })
          app.get('/user', (req, res) => res.status(200).send())

          appListener = app.listen(0, 'localhost')
          await once(appListener, 'listening')
          const port = appListener.address().port

          await Promise.all([
            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])
              // Span events serialize into `meta.events` on the default
              // (non-native) encoder path the test agent uses.
              const events = JSON.parse(spans[0].meta.events)
              const repeats = events.filter(event => event.name === 'middleware.next_called_again')
              const expectedErrors = [false, false, false, false, false, false, true]
              assert.strictEqual(repeats.length, expectedErrors.length)
              for (let i = 0; i < repeats.length; i++) {
                assertObjectContains(repeats[i], {
                  name: 'middleware.next_called_again',
                  attributes: { 'middleware.name': 'twice', with_error: expectedErrors[i] },
                })
              }
            }),
            httpRequest.get(`http://localhost:${port}/user`),
          ])
        })

        it('should handle middleware exceptions', done => {
          const app = express()
          const error = new Error('boom')

          app.use((req, res) => { throw error })
          app.use((error, req, res, next) => res.status(500).send())

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])
                const secondErrorIndex = spans.length - 2

                assertObjectContains(spans[0], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    component: 'express',
                  },
                })
                assertObjectContains(spans[secondErrorIndex], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                  },
                })
                assertObjectContains(spans[0].meta, {
                  component: 'express',
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })

        it('should support capturing groups in routes', function (done) {
          if (semver.intersects(version, '>=5.0.0')) {
            this.skip()
            return done()
          }

          const app = express()

          app.get('/:path(*)', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  resource: 'GET /:path(*)',
                  meta: {
                    'http.url': `http://localhost:${port}/user`,
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should support wildcard path prefix matching in routes', done => {
          const app = express()

          app.get('/*user', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  resource: 'GET /*user',
                  meta: {
                    'http.url': `http://localhost:${port}/user`,
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should keep the properties untouched on nested router handlers', () => {
          const router = express.Router()
          const childRouter = express.Router()

          childRouter.get('/:id', (req, res) => {
            res.status(200).send()
          })

          router.use('/users', childRouter)

          const layer = router.stack.find(layer => {
            if (semver.intersects(version, '>=5.0.0')) {
              return layer.matchers.find(matcher => matcher('/users'))
            }
            return layer.regexp.test('/users')
          })

          assert.ok(Object.hasOwn(layer.handle, 'stack'), `Available keys: ${inspect(Object.keys(layer.handle))}`)
        })

        it('should keep user stores untouched', done => {
          const app = express()
          const storage = new AsyncLocalStorage()
          const store = {}

          app.use((req, res, next) => {
            storage.run(store, () => next())
          })

          app.get('/user', (req, res) => {
            try {
              assert.strictEqual(storage.getStore(), store)
              res.status(200).send()
              done()
            } catch (e) {
              res.status(200).send()
              done(e)
            }
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest
              .get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should handle 404 errors', done => {
          const app = express()

          app.use((req, res, next) => {
            next()
          })

          app.get('/does-exist', (req, res) => {
            res.status(200).send('hi')
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                error: 0,
                resource: 'GET',
                meta: {
                  'http.status_code': '404',
                  component: 'express',
                },
              })
              assert.ok(!('http.route' in spans[0].meta))
            }).then(done).catch(done)

            httpRequest
              .get(`http://localhost:${port}/does-not-exist`, {
                validateStatus: status => status === 404,
              })
              .catch(done)
          })
        })

        withVersions('express', 'loopback', loopbackVersion => {
          let loopback

          before(function () {
            // The public entry synchronously initializes LoopBack's model, connector, and remoting stack.
            this.timeout(10000)

            // Legacy loopback emits the deprecated `util._extend` at module
            // load; allow it so the harness deprecation guard does not throw.
            temporaryWarningExceptions.add('The `util._extend` API is deprecated. Please use Object.assign() instead.')
            loopback = require(`../../../versions/loopback@${loopbackVersion}`).get()
          })

          it('should handle loopback with express middleware', done => {
            const app = loopback()

            app.get('/dd', (req, res) => {
              res.status(200).send()
            })

            appListener = app.listen(0, 'localhost', () => {
              const port = appListener.address().port

              agent
                .assertSomeTraces(traces => {
                  const spans = sort(traces[0])

                  assertObjectContains(spans[0], {
                    service: 'test',
                    type: 'web',
                    resource: 'GET /dd',
                    meta: {
                      'span.kind': 'server',
                      'http.url': `http://localhost:${port}/dd`,
                      'http.method': 'GET',
                      'http.status_code': '200',
                      component: 'express',
                    },
                  })
                })
                .then(done)
                .catch(done)

              httpRequest.get(`http://localhost:${port}/dd`)
                .catch(done)
            })
          })

          it('should handle loopback re-sorting', done => {
            const app = loopback()

            app.middleware('final', [], function throwError (req, res) {
              throw new Error('should not reach')
            })

            app.get('/dd', function handleDD (req, res) {
              res.status(200).send()
            })

            appListener = app.listen(0, 'localhost', () => {
              const port = appListener.address().port

              agent
                .assertSomeTraces(traces => {
                  const spans = sort(traces[0])

                  assert.strictEqual(spans[4].name, 'express.middleware')
                  assert.strictEqual(spans[4].service, 'test')
                  assert.strictEqual(spans[4].resource, 'handleDD')
                })
                .then(done)
                .catch(done)

              httpRequest.get(`http://localhost:${port}/dd`)
                .catch(done)
            })
          })
        })
      })

      describe('with configuration', () => {
        before(() => {
          return agent.load(['express', 'http', 'router'], [{
            service: 'custom',
            validateStatus: code => code < 400,
            headers: ['User-Agent'],
            blocklist: ['/health'],
          }, { client: false }, {}])
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          express = require(`../../../versions/express@${version}`).get()
        })

        it('should be configured with the correct service name', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].service, 'custom')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should be configured with the correct status code validator', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(400).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].error, 1)
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 400,
              })
              .catch(done)
          })
        })

        it('should include specified headers in metadata', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].meta['http.request.headers.user-agent'], 'test')
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                headers: { 'User-Agent': 'test' },
              })
              .catch(done)
          })
        })

        it('should support URL filtering', done => {
          const app = express()

          app.get('/health', (req, res) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertNoTraces(() => {
                throw new Error('Filtered URLs should not be recorded.')
              }, { timeoutMs: 100 })
              .then(done, done)

            httpRequest
              .get(`http://localhost:${port}/health`)
              .catch(done)
          })
        })
      })

      describe('with configuration for middleware disabled', () => {
        before(() => {
          return agent.load(['express', 'http', 'router'], [{
            middleware: false,
          }, { client: false }, { middleware: false }])
        })

        after(() => {
          return agent.close()
        })

        beforeEach(() => {
          express = require(`../../../versions/express@${version}`).get()
        })

        it('should not activate a scope per middleware', done => {
          const app = express()

          let span

          app.use(async (req, res, next) => {
            span = await tracer.scope().active()
            next()
          })

          app.get('/user', (req, res) => {
            res.status(200).send()
            try {
              const activeSpan = tracer.scope().active()
              assert.ok(activeSpan)
              assert.strictEqual(activeSpan, span)
              done()
            } catch (e) {
              done(e)
            }
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            httpRequest.get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should not do automatic instrumentation on middleware', done => {
          const app = express()

          app.use((req, res, next) => {
            next()
          })

          app.get('/user', (req, res, next) => {
            res.status(200).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assert.strictEqual(spans[0].resource, 'GET /user')
                assert.strictEqual(traces.length, 1)
              })
              .then(done)
              .catch(done)

            httpRequest.get(`http://localhost:${port}/user`)
              .catch(done)
          })
        })

        it('should handle error status codes', done => {
          const app = express()

          app.use((req, res, next) => {
            next()
          })

          app.get('/user', (req, res) => {
            res.status(500).send()
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent.assertSomeTraces(traces => {
              const spans = sort(traces[0])

              assertObjectContains(spans[0], {
                error: 1,
                resource: 'GET /user',
                meta: {
                  'http.status_code': '500',
                  component: 'express',
                },
              })

              done()
            })

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })

        it('should only handle errors for configured status codes', done => {
          const app = express()

          app.use((req, res, next) => {
            next()
          })

          app.get('/user', (req, res) => {
            res.statusCode = 400
            throw new Error('boom')
          })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  error: 0,
                  resource: 'GET /user',
                  meta: {
                    'http.status_code': '400',
                    component: 'express',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 400,
              })
              .catch(done)
          })
        })

        it('should handle middleware errors', done => {
          const app = express()
          const error = new Error('boom')

          app.use((req, res) => { throw error })
          app.use((error, req, res, next) => res.status(500).send())

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    component: 'express',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })

        it('should handle request errors', done => {
          const app = express()
          const error = new Error('boom')

          app.use(() => { throw error })

          appListener = app.listen(0, 'localhost', () => {
            const port = appListener.address().port

            agent
              .assertSomeTraces(traces => {
                const spans = sort(traces[0])

                assertObjectContains(spans[0], {
                  error: 1,
                  meta: {
                    [ERROR_TYPE]: error.name,
                    [ERROR_MESSAGE]: error.message,
                    [ERROR_STACK]: error.stack,
                    'http.status_code': '500',
                    component: 'express',
                  },
                })
              })
              .then(done)
              .catch(done)

            httpRequest
              .get(`http://localhost:${port}/user`, {
                validateStatus: status => status === 500,
              })
              .catch(done)
          })
        })
      })
    })
  })
})
