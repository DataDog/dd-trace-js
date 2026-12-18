'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const { afterEach, beforeEach, describe, it } = require('mocha')
const semver = require('semver')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../integration-tests/helpers')
const { incomingHttpRequestStart } = require('../../dd-trace/src/appsec/channels')
const { storage } = require('../../datadog-core')
const { isACFActive } = require('../../datadog-core/src/storage')
const { getRequest } = require('../../dd-trace/src/appsec/store')
const agent = require('../../dd-trace/test/plugins/agent')
const { withNamingSchema } = require('../../dd-trace/test/setup/mocha')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { rawExpectedSchema } = require('./naming')

const closeRunsInResponseEndContext = semver.satisfies(process.version, '^24.22.0 || >=26.9.0')

describe('Plugin', () => {
  let http
  let listener
  let appListener
  let tracer
  let port
  let app
  let timeout

  ['http', 'node:http'].forEach(pluginToBeLoaded => {
    describe(`${pluginToBeLoaded}/server`, () => {
      beforeEach(() => {
        tracer = require('../../dd-trace')
        listener = (req, res) => {
          app && app(req, res)
          res.writeHead(200)
          res.end()
        }
      })

      afterEach(() => {
        appListener && appListener.close()
        app = null
        clearTimeout(timeout)
        timeout = null
        return agent.close()
      })

      describe('with OTel semantics enabled', () => {
        let otelPort

        beforeEach(async () => {
          process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
          await agent.load('http', { client: false })
          http = require(pluginToBeLoaded)
        })

        beforeEach(done => {
          appListener = new http.Server(listener).listen(0, 'localhost', () => {
            otelPort = appListener.address().port
            done()
          })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
        })

        it('emits OpenTelemetry server attributes and omits the Datadog ones', async () => {
          const tracesReceived = agent.assertSomeTraces(traces => {
            const span = traces[0][0]
            assert.strictEqual(span.type, undefined)
            assert.strictEqual(Object.hasOwn(span.meta, 'operation.name'), false)
            assert.strictEqual(Object.hasOwn(span.meta, 'span.type'), false)
            assertObjectContains(span, {
              name: 'GET',
              resource: 'GET',
              meta: {
                'span.kind': 'server',
                'http.request.method': 'GET',
                'url.path': '/user',
                'url.scheme': 'http',
                'server.address': 'localhost',
              },
              metrics: {
                'server.port': otelPort,
                'http.response.status_code': 200,
              },
            })
            assert.ok(!Object.hasOwn(span.meta, 'http.method'))
            assert.ok(!Object.hasOwn(span.meta, 'http.url'))
            assert.ok(!Object.hasOwn(span.meta, 'http.status_code'))
            assert.ok(!Object.hasOwn(span.meta, 'http.useragent'))
          })

          await Promise.all([
            tracesReceived,
            httpRequest.get(`http://localhost:${otelPort}/user`, {
              headers: { 'User-Agent': 'dd-trace-test' },
            }),
          ])
        })
      })

      describe('canceled request', () => {
        beforeEach(() => {
          listener = (req, res) => {
            timeout = setTimeout(() => {
              app && app(req, res)
              res.writeHead(200)
              res.end()
            }, 500)
          }
        })

        beforeEach(() => {
          return agent.load('http')
            .then(() => {
              http = require(pluginToBeLoaded)
            })
        })

        beforeEach(done => {
          const server = new http.Server(listener)
          appListener = server
            .listen(0, 'localhost', () => {
              port = appListener.address().port
              done()
            })
        })

        it('should send traces to agent', (done) => {
          app = sinon.stub()
          agent
            .assertSomeTraces(traces => {
              sinon.assert.notCalled(app) // request should be cancelled before call to app
              assert.strictEqual(traces[0][0].name, 'web.request')
              assert.strictEqual(traces[0][0].service, 'test')
              assert.strictEqual(traces[0][0].type, 'web')
              assert.strictEqual(traces[0][0].resource, 'GET')
              assert.strictEqual(traces[0][0].meta['span.kind'], 'server')
              assert.strictEqual(traces[0][0].meta['http.url'], `http://localhost:${port}/user`)
              assert.strictEqual(traces[0][0].meta['http.method'], 'GET')
              assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
              assert.strictEqual(traces[0][0].meta.component, 'http')
              assert.strictEqual(traces[0][0].meta['_dd.integration'], 'http')
            })
            .then(done)
            .catch(done)
          const controller = new AbortController()
          httpRequest.get(`http://localhost:${port}/user`, { signal: controller.signal })
            .then(() => {})
            .catch(() => {})
          setTimeout(() => { controller.abort() }, 100)
        })
      })

      describe('without configuration', () => {
        beforeEach(() => {
          return agent.load('http')
            .then(() => {
              http = require(pluginToBeLoaded)
            })
        })

        beforeEach(done => {
          const server = new http.Server(listener)
          appListener = server
            .listen(port, 'localhost', () => done())
        })

        withNamingSchema(
          done => {
            httpRequest.get(`http://localhost:${port}/user`).catch(done)
          },
          rawExpectedSchema.server
        )

        it('should do automatic instrumentation', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].name, 'web.request')
              assert.strictEqual(traces[0][0].service, 'test')
              assert.strictEqual(traces[0][0].type, 'web')
              assert.strictEqual(traces[0][0].resource, 'GET')
              assert.strictEqual(traces[0][0].meta['span.kind'], 'server')
              assert.strictEqual(traces[0][0].meta['http.url'], `http://localhost:${port}/user`)
              assert.strictEqual(traces[0][0].meta['http.method'], 'GET')
              assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
              assert.strictEqual(traces[0][0].meta.component, 'http')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })

        it('should run the request listener in the request scope', done => {
          const spy = sinon.spy(() => {
            assert.notStrictEqual(tracer.scope().active(), null)
          })

          incomingHttpRequestStart.subscribe(spy)

          app = (req, res) => {
            assert.notStrictEqual(tracer.scope().active(), null)

            const abortController = new AbortController()
            sinon.assert.calledOnceWithExactly(spy, { req, res, abortController }, incomingHttpRequestStart.name)

            done()
          }

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })

        it('should preserve request access through child scope activation without strong fields', done => {
          const spy = sinon.spy()
          incomingHttpRequestStart.subscribe(spy)

          app = (req, res) => {
            const childSpan = tracer.startSpan('child')

            tracer.scope().activate(childSpan, () => {
              const store = storage('legacy').getStore()

              sinon.assert.calledOnce(spy)
              assert.strictEqual(getRequest(store), req)
              assert.strictEqual(Object.hasOwn(store, 'req'), false)
              assert.strictEqual(Object.hasOwn(store, 'res'), false)
            })

            done()
          }

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })

        it('should keep the request on the store of a raw request body callback', function (done) {
          // Without AsyncContextFrame, body callbacks run in the connection's async resource with the store the request
          // left there on exit. With it, they run in the resource's creation context, which has no store at all.
          if (isACFActive) return this.skip()

          const subscriber = () => {}
          incomingHttpRequestStart.subscribe(subscriber)

          app = (req) => {
            req.on('end', () => {
              incomingHttpRequestStart.unsubscribe(subscriber)
              try {
                assert.strictEqual(getRequest(storage('legacy').getStore()), req)
                done()
              } catch (error) {
                done(error)
              }
            })
            req.resume()
          }

          httpRequest.post(`http://localhost:${appListener.address().port}/user`, 'body').catch(done)
        })

        it('should run the request\'s close event in the correct context', done => {
          app = (req, res) => {
            // Since nodejs/node#65732, an unread request schedules its 'close' when the response ends, so it runs in
            // the context that called res.end(): here, the request span.
            const expected = closeRunsInResponseEndContext ? tracer.scope().active() : null

            req.on('close', () => {
              try {
                // Compare span ids: a failing strictEqual on spans would render the whole span and tracer graph.
                assert.strictEqual(
                  tracer.scope().active()?.context().toSpanId(),
                  expected?.context().toSpanId()
                )
                done()
              } catch (error) {
                done(error)
              }
            })
          }

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })

        it('should run the response\'s close event in the correct context', done => {
          app = (req, res) => {
            const span = tracer.scope().active()

            res.on('close', () => {
              assert.strictEqual(tracer.scope().active(), span)
              done()
            })
          }

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })

        it('should run the finish event in the correct context', done => {
          app = (req, res) => {
            const span = tracer.scope().active()

            res.on('finish', () => {
              assert.strictEqual(tracer.scope().active(), span)
              done()
            })
          }

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })

        it('should not instrument manually instantiated server responses', () => {
          const { IncomingMessage, ServerResponse } = http

          const req = new IncomingMessage()
          const res = new ServerResponse(req)

          res.emit('finish')
        })

        it('should not cause `end` to be called multiple times', done => {
          app = (req, res) => {
            res.end = sinon.spy(res.end)

            res.on('finish', () => {
              sinon.assert.calledOnce(res.end)
              done()
            })
          }

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })
      })

      describe('with configured HTTP server error statuses', () => {
        beforeEach(async () => {
          process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES = '200-201,202'
          await agent.load('http', { client: false })
          http = require(pluginToBeLoaded)
        })

        beforeEach(done => {
          appListener = new http.Server(listener).listen(0, 'localhost', () => {
            port = appListener.address().port
            done()
          })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES
        })

        it('should mark a configured status code as an error', async () => {
          await Promise.all([
            agent.assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
              assert.strictEqual(traces[0][0].error, 1)
            }),
            httpRequest.get(`http://localhost:${port}/user`),
          ])
        })
      })

      for (const { description, statuses, validateStatus, errorStatuses, otelSemantics } of [
        { description: 'default', errorStatuses: [500, 599], otelSemantics: false },
        {
          description: 'explicit default-shaped',
          statuses: '500-599',
          errorStatuses: [500, 599],
          otelSemantics: false,
        },
        { description: 'default', errorStatuses: [500, 599], otelSemantics: true },
        {
          description: 'explicit default-shaped',
          statuses: '500-599',
          errorStatuses: [500, 599],
          otelSemantics: true,
        },
        { description: 'custom', statuses: '200', errorStatuses: [200], otelSemantics: true },
        {
          description: 'custom validation',
          validateStatus: () => true,
          errorStatuses: /** @type {number[]} */ ([]),
          otelSemantics: true,
        },
      ]) {
        describe(`with ${description} server statuses and OTel semantics ${otelSemantics}`, () => {
          let responseStatus

          beforeEach(async () => {
            process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = String(otelSemantics)
            if (statuses === undefined) {
              delete process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES
            } else {
              process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES = statuses
            }
            await agent.load('http', { client: false, server: validateStatus ? { validateStatus } : {} })
            http = require(pluginToBeLoaded)
            appListener = new http.Server((req, res) => {
              res.writeHead(responseStatus)
              res.end()
            })
            appListener.listen(0, 'localhost')
            await once(appListener, 'listening')
            port = appListener.address().port
          })

          afterEach(() => {
            delete process.env.DD_TRACE_HTTP_SERVER_ERROR_STATUSES
            delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
          })

          for (const status of [200, 499, 500, 599, 600]) {
            it(`classifies status ${status} using the configured range`, async () => {
              responseStatus = status
              const expectedError = errorStatuses.includes(status) ? 1 : 0
              await Promise.all([
                agent.assertFirstTraceSpan(span => {
                  assert.strictEqual(span.error, expectedError)
                  if (otelSemantics) {
                    assert.strictEqual(span.meta['error.type'], expectedError ? String(status) : undefined)
                    assert.strictEqual(span.metrics['http.response.status_code'], status)
                  } else {
                    assert.strictEqual(span.meta['http.status_code'], String(status))
                  }
                }),
                httpRequest.request(`http://localhost:${port}/user`, { validateStatus: () => true }),
              ])
            })
          }
        })
      }

      describe('with a `server` configuration', () => {
        beforeEach(() => {
          return agent.load('http', { client: false, server: {} })
            .then(() => {
              http = require(pluginToBeLoaded)
            })
        })

        beforeEach(done => {
          const server = new http.Server(listener)
          appListener = server
            .listen(port, 'localhost', () => done())
        })

        // see https://github.com/DataDog/dd-trace-js/issues/2453
        it('should not have disabled tracing', (done) => {
          agent.assertSomeTraces(() => {})
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/user`).catch(done)
        })
      })

      describe('with initial document tracing', () => {
        const documentHeaders = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }
        const metricsPattern = /traceparent;desc="00-([0-9a-f]{32})-([0-9a-f]{16})-01", dd-trace-time;desc="\d+"/
        const sharedHeaders = { 'content-type': 'text/html', 'cache-control': 'no-store', 'server-timing': 'app;dur=1' }

        for (const [enabled, tracerConfig] of [[true, { experimental: { rumServerTiming: true } }], [false, {}]]) {
          describe(`${enabled ? 'enabled' : 'disabled'}`, () => {
            beforeEach(async () => {
              await agent.load('http', { client: false }, tracerConfig)
              http = require(pluginToBeLoaded)
            })

            beforeEach(done => {
              const server = new http.Server((req, res) => {
                if (req.url === '/tuples') {
                  res.writeHead(200, [['content-type', 'text/html'], ['cache-control', 'no-store']])
                } else if (req.url === '/no-status-message') {
                  res.setHeader('content-type', 'text/html')
                  res.setHeader('cache-control', 'no-store')
                  res.writeHead(200, undefined, { 'server-timing': 'app;dur=1' })
                } else {
                  res.writeHead(200, sharedHeaders)
                }
                res.end('<html></html>')
              })
              appListener = server.listen(0, 'localhost', () => {
                port = appListener.address().port
                done()
              })
            })

            it(`${enabled ? 'adds' : 'does not add'} the trace context to HTML documents`, async () => {
              const [response, traces] = await Promise.all([
                httpRequest.get(`http://localhost:${port}/`, { headers: documentHeaders }),
                agent.assertSomeTraces(traces => traces),
              ])
              const webRequest = traces[0][0]
              const header = response.headers['server-timing']

              if (!enabled) {
                assert.strictEqual(header, 'app;dur=1')
                assert.strictEqual(webRequest.parent_id, 0n)
                return
              }

              const match = metricsPattern.exec(header)
              assert.ok(match, header)
              assert.match(header, /^app;dur=1, /)
              assert.strictEqual(webRequest.trace_id.toString(16).padStart(16, '0'), match[1].slice(16))
              assert.strictEqual(webRequest.parent_id.toString(16).padStart(16, '0'), match[2])
              assert.strictEqual(sharedHeaders['server-timing'], 'app;dur=1')
            })

            if (enabled) {
              it('does not add the trace context when the request continues an upstream trace', async () => {
                const [response, traces] = await Promise.all([
                  httpRequest.get(`http://localhost:${port}/`, {
                    headers: { ...documentHeaders, 'x-datadog-trace-id': '123', 'x-datadog-parent-id': '456' },
                  }),
                  agent.assertSomeTraces(traces => traces),
                ])

                assert.strictEqual(response.headers['server-timing'], 'app;dur=1')
                assert.strictEqual(traces[0][0].parent_id, 456n)
              })

              for (const path of ['/tuples', '/no-status-message']) {
                it(`adds the trace context to the writeHead headers of ${path}`, async () => {
                  const [response, traces] = await Promise.all([
                    httpRequest.get(`http://localhost:${port}${path}`, { headers: documentHeaders }),
                    agent.assertSomeTraces(traces => traces),
                  ])
                  const match = metricsPattern.exec(response.headers['server-timing'])

                  assert.strictEqual(response.status, 200)
                  assert.ok(match, response.headers['server-timing'])
                  assert.strictEqual(traces[0][0].parent_id.toString(16).padStart(16, '0'), match[2])
                })
              }
            }
          })
        }
      })

      // see https://github.com/DataDog/dd-trace-js/issues/2334
      describe('with hooks configuration', () => {
        beforeEach(() => {
          return agent.load('http', {
            client: false,
            server: {
              hooks: {
                request: (span, req) => {
                  span.setTag('test.hook', 'ran')
                  if (req.url?.startsWith('/products')) {
                    span.setTag('resource.name', 'GET /products')
                  }
                },
              },
            },
          })
            .then(() => {
              http = require(pluginToBeLoaded)
            })
        })

        beforeEach(done => {
          const server = new http.Server(listener)
          appListener = server
            .listen(0, 'localhost', () => {
              port = appListener.address().port
              done()
            })
        })

        it('should let the request hook override the default resource name', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].resource, 'GET /products')
              assert.strictEqual(traces[0][0].meta['test.hook'], 'ran')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/products`).catch(done)
        })

        it('should keep the default resource name when the hook does not touch it', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].resource, 'GET')
              assert.strictEqual(traces[0][0].meta['test.hook'], 'ran')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/health`).catch(done)
        })
      })

      describe('with a blocklist configuration', () => {
        beforeEach(() => {
          return agent.load('http', { client: false, blocklist: '/health' })
            .then(() => {
              http = require(pluginToBeLoaded)
            })
        })

        beforeEach(done => {
          const server = new http.Server(listener)
          appListener = server
            .listen(port, 'localhost', () => done())
        })

        it('should drop traces for blocklist route', done => {
          agent
            .assertNoTraces(() => {
              throw new Error('Blocklisted routes should not be recorded.')
            }, { timeoutMs: 100 })
            .then(done, done)

          httpRequest.get(`http://localhost:${port}/health`).catch(done)
        })
      })

      describe('with a `service` configuration', () => {
        describe('when the override differs from the tracer service', () => {
          beforeEach(() => {
            return agent.load('http', { client: false, server: { service: 'my-http-service' } })
              .then(() => {
                http = require(pluginToBeLoaded)
              })
          })

          beforeEach(done => {
            const server = new http.Server(listener)
            appListener = server
              .listen(0, 'localhost', () => {
                port = appListener.address().port
                done()
              })
          })

          it('should override the service and mark the source as `opt.plugin`', done => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, 'my-http-service')
                assert.strictEqual(traces[0][0].meta['_dd.svc_src'], 'opt.plugin')
              })
              .then(done)
              .catch(done)

            httpRequest.get(`http://localhost:${port}/users`).catch(done)
          })

          it('should reuse the cached start config across requests', done => {
            const expect = traces => {
              assert.strictEqual(traces[0][0].service, 'my-http-service')
              assert.strictEqual(traces[0][0].meta['_dd.svc_src'], 'opt.plugin')
            }

            // The first request populates `#startConfig`; the second takes
            // the cached path. Asserting both ensures the cached value is
            // not stale and the span shape stays identical.
            Promise.all([
              agent.assertSomeTraces(expect),
              httpRequest.get(`http://localhost:${port}/first`),
            ])
              .then(() => Promise.all([
                agent.assertSomeTraces(expect),
                httpRequest.get(`http://localhost:${port}/second`),
              ]))
              .then(() => done())
              .catch(done)
          })
        })

        describe('when the override matches the tracer service', () => {
          beforeEach(() => {
            return agent.load('http', { client: false, server: { service: 'test' } })
              .then(() => {
                http = require(pluginToBeLoaded)
              })
          })

          beforeEach(done => {
            const server = new http.Server(listener)
            appListener = server
              .listen(0, 'localhost', () => {
                port = appListener.address().port
                done()
              })
          })

          it('should not add the service source tag when the override matches', done => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, 'test')
                assert.strictEqual(Object.hasOwn(traces[0][0].meta, '_dd.svc_src'), false)
              })
              .then(done)
              .catch(done)

            httpRequest.get(`http://localhost:${port}/users`).catch(done)
          })
        })
      })

      describe('with resourceRenamingEnabled configuration', () => {
        beforeEach(() => {
          return agent.load('http', { client: false, resourceRenamingEnabled: true })
            .then(() => {
              http = require(pluginToBeLoaded)
            })
        })

        beforeEach(done => {
          const server = new http.Server(listener)
          appListener = server
            .listen(0, 'localhost', () => {
              port = appListener.address().port
              done()
            })
        })

        it('should normalize hex segments in the path', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.endpoint'], '/users/{param:hex}/profile')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/users/a1f3e2d1c0/profile`).catch(done)
        })

        it('should normalize int segments in the path', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.endpoint'], '/users/{param:int}/profile')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/users/1234/profile`).catch(done)
        })

        it('should normalize int id segments in the path', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.endpoint'], '/users/{param:int_id}/profile')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/users/1234-1234/profile`).catch(done)
        })

        it('should keep short path segments unchanged', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.endpoint'], '/api/v1/users')
            })
            .then(done)
            .catch(done)

          httpRequest.get(`http://localhost:${port}/api/v1/users`).catch(done)
        })
      })
    })
  })
})
