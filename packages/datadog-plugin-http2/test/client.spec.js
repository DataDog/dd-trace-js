'use strict'

// Each `it` block declares its own inline http2 stream handler so the test
// reads top-to-bottom. Hoisting them into shared helpers obscures what each
// test exercises (status codes, header assertions, per-`done` flow).
/* eslint-disable sonarjs/no-identical-functions */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')

const { afterEach, beforeEach, describe, it } = require('mocha')

const tags = require('../../../ext/tags')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const agent = require('../../dd-trace/test/plugins/agent')
const { withNamingSchema, withPeerService } = require('../../dd-trace/test/setup/mocha')
const key = fs.readFileSync(path.join(__dirname, './ssl/test.key'))
const cert = fs.readFileSync(path.join(__dirname, './ssl/test.crt'))
const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const { rawExpectedSchema } = require('./naming')

const HTTP_REQUEST_HEADERS = tags.HTTP_REQUEST_HEADERS
const HTTP_RESPONSE_HEADERS = tags.HTTP_RESPONSE_HEADERS
const SERVICE_NAME = 'test'

describe('Plugin', () => {
  let http2
  let appListener
  let tracer

  ['http', 'https', 'node:http', 'node:https'].forEach(pluginToBeLoaded => {
    const protocol = pluginToBeLoaded.split(':')[1] || pluginToBeLoaded
    const loadPlugin = pluginToBeLoaded.includes('node:') ? 'node:http2' : 'http2'
    describe(`http2/client, protocol ${pluginToBeLoaded}`, () => {
      function server (app, listener) {
        let server
        if (pluginToBeLoaded === 'https' || pluginToBeLoaded === 'node:https') {
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
          server = require(loadPlugin).createSecureServer({ key, cert })
        } else {
          server = require(loadPlugin).createServer()
        }
        server.on('stream', app)
        server.listen(0, 'localhost', () => listener(
          (/** @type {import('net').AddressInfo} */ (server.address())).port
        ))
        return server
      }

      beforeEach(() => {
        tracer = require('../../dd-trace')
        appListener = null
      })

      afterEach(() => {
        if (appListener) {
          appListener.close()
        }
        return agent.close()
      })

      describe('with OTel semantics enabled', () => {
        beforeEach(() => {
          process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
          return agent.load('http2', { server: false })
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
        })

        it('applies query obfuscation after configuration reloads and repeated requests', async () => {
          appListener = server(stream => {
            stream.respond({ ':status': 200 })
            stream.end()
          }, () => {})
          await once(appListener, 'listening')
          const origin = `${protocol}://localhost:${appListener.address().port}`
          const client = http2.connect(origin)
          try {
            await once(client, 'connect')
            for (const [queryStringObfuscation, query] of [
              [undefined, 'active=true&<redacted>'],
              [false, 'active=true&password=secret'],
              ['', 'active=true&password=secret'],
              [true, undefined],
              ['.*', undefined],
              ['[', undefined],
              ['password=[^&]*', 'active=true&<redacted>'],
              ['active=[^&]*', '<redacted>&password=secret'],
            ]) {
              const config = { server: false }
              if (queryStringObfuscation !== undefined) config.queryStringObfuscation = queryStringObfuscation
              agent.reload('http2', config)
              for (let attempt = 0; attempt < 2; attempt++) {
                const traceReceived = agent.assertFirstTraceSpan(span => {
                  const base = `${origin}/user`
                  assert.strictEqual(span.meta['url.full'], query === undefined ? base : `${base}?${query}`)
                })
                const request = client.request({ ':path': '/user?active=true&password=secret' })
                const responseReceived = once(request, 'response')
                const requestClosed = once(request, 'close')
                request.resume()
                request.end()
                const [, [headers]] = await Promise.all([traceReceived, responseReceived, requestClosed])
                assert.strictEqual(headers[':status'], 200)
              }
            }
          } finally {
            client.close()
          }
        })

        for (const [attribute, value] of [['http.request.method', 'GET'], ['server.address', 'localhost']]) {
          it(`records the OpenTelemetry attributes before inject and samples with ${attribute}`, async () => {
            const otelTracer = await agent.load('http2', { server: false }, {
              samplingRules: [{ tags: { [attribute]: value }, sampleRate: 0 }],
            })
            http2 = require(loadPlugin)
            const injected = []
            const originalInject = otelTracer._tracer.inject
            otelTracer._tracer.inject = function (span, ...args) {
              injected.push({ ...span.context().getTags() })
              return originalInject.call(this, span, ...args)
            }
            try {
              let priority
              appListener = server((stream, headers) => {
                priority = headers['x-datadog-sampling-priority']
                stream.respond({ ':status': 200 })
                stream.end()
              }, () => {})
              await once(appListener, 'listening')
              const { port } = appListener.address()
              const client = http2.connect(`${protocol}://localhost:${port}`)
              try {
                await once(client, 'connect')
                const request = client.request({ ':path': '/user' })
                request.resume()
                request.end()
                await once(request, 'close')
              } finally {
                client.close()
              }

              assert.strictEqual(injected.length, 1)
              assertObjectContains(injected[0], {
                'http.request.method': 'GET',
                'url.full': `${protocol}://localhost:${port}/user`,
                'server.address': 'localhost',
                'server.port': port,
              })
              for (const key of ['http.method', 'http.url', 'out.host', 'network.destination.port']) {
                assert.ok(!Object.hasOwn(injected[0], key), `${key} must not be recorded in OTel mode`)
              }
              // The rule rejects the trace when the request is sent, before the response arrives.
              assert.strictEqual(priority, '-1')
            } finally {
              otelTracer._tracer.inject = originalInject
            }
          })
        }

        it('emits OpenTelemetry client attributes and omits the Datadog ones', done => {
          const app = (stream, headers) => {
            stream.respond({ ':status': 200 })
            stream.end()
          }

          appListener = server(app, port => {
            agent.assertFirstTraceSpan(span => {
              assertObjectContains(span, {
                resource: 'HTTP',
                meta: {
                  'span.kind': 'client',
                  'http.request.method': '_OTHER',
                  'http.request.method_original': 'PROPFIND',
                  'url.full': `${protocol}://localhost:${port}/user`,
                  'server.address': 'localhost',
                },
                metrics: {
                  'http.response.status_code': 200,
                  'server.port': port,
                },
              })
              assert.ok(!Object.hasOwn(span.meta, 'http.method'))
              assert.ok(!Object.hasOwn(span.meta, 'http.url'))
              assert.ok(!Object.hasOwn(span.meta, 'http.status_code'))
              assert.ok(!Object.hasOwn(span.meta, 'out.host'))
            }).then(done).catch(done)

            const client = http2.connect(`${protocol}://localhost:${port}`).on('error', done)
            const req = client.request({ ':path': '/user', ':method': 'PROPFIND' })
            req.on('error', done)
            req.end()
          })
        })

        it('sets error.type to the status code on a 5xx response', done => {
          const app = (stream, headers) => {
            stream.respond({ ':status': 503 })
            stream.end()
          }

          appListener = server(app, port => {
            agent.assertFirstTraceSpan(span => {
              assertObjectContains(span, {
                error: 1,
                meta: { 'error.type': '503' },
                metrics: { 'http.response.status_code': 503 },
              })
            }).then(done).catch(done)

            const client = http2.connect(`${protocol}://localhost:${port}`).on('error', done)
            const req = client.request({ ':path': '/broken' })
            req.on('error', done)
            req.end()
          })
        })
        it('redacts credentials in url.full', async () => {
          const app = stream => {
            stream.respond({ ':status': 200 })
            stream.end()
          }
          appListener = server(app, () => {})
          await once(appListener, 'listening')
          const port = appListener.address().port
          const client = http2.connect(`${protocol}://username:password@localhost:${port}`)
          try {
            await once(client, 'connect')
            const traceReceived = agent.assertFirstTraceSpan(span => {
              assert.strictEqual(
                span.meta['url.full'],
                `${protocol}://REDACTED:REDACTED@localhost:${port}/user`
              )
            })
            const request = client.request({ ':path': '/user' })
            const responseReceived = once(request, 'response')
            const requestClosed = once(request, 'close')
            request.resume()
            request.end()
            const [, [headers]] = await Promise.all([traceReceived, responseReceived, requestClosed])
            assert.strictEqual(headers[':status'], 200)
          } finally {
            client.close()
          }
        })
      })

      for (const { description, statuses, validateStatus, errorStatuses } of [
        { description: 'default', errorStatuses: [400, 499, 500, 599] },
        { description: 'explicit default-shaped', statuses: '400-499', errorStatuses: [400, 499] },
        { description: 'custom', statuses: '200', errorStatuses: [200] },
        {
          description: 'custom validation',
          statuses: '400-599',
          validateStatus: () => true,
          errorStatuses: /** @type {number[]} */ ([]),
        },
      ]) {
        describe(`with OTel semantics and ${description} client statuses`, () => {
          let responseStatus

          beforeEach(async () => {
            process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
            if (statuses === undefined) {
              delete process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES
            } else {
              process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES = statuses
            }
            await agent.load('http2', { server: false, client: validateStatus ? { validateStatus } : {} })
            http2 = require(loadPlugin)
            appListener = server(stream => {
              stream.respond({ ':status': responseStatus })
              stream.end()
            }, () => {})
            await once(appListener, 'listening')
          })

          afterEach(() => {
            delete process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES
            delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
          })

          for (const status of [200, 399, 400, 499, 500, 599]) {
            it(`classifies status ${status} using the configured range origin`, async () => {
              responseStatus = status
              const port = appListener.address().port
              const expectedError = errorStatuses.includes(status) ? 1 : 0
              const client = http2.connect(`${protocol}://localhost:${port}`)
              try {
                await Promise.all([
                  agent.assertFirstTraceSpan(span => {
                    assert.strictEqual(span.error, expectedError)
                    assert.strictEqual(span.meta['error.type'], expectedError ? String(status) : undefined)
                    assert.strictEqual(span.metrics['http.response.status_code'], status)
                  }),
                  (async () => {
                    const request = client.request({ ':path': '/user' })
                    request.end()
                    const [headers] = await once(request, 'response')
                    request.resume()
                    await once(request, 'end')
                    assert.strictEqual(headers[':status'], status)
                  })(),
                ])
              } finally {
                client.close()
              }
            })
          }
        })
      }

      describe('without configuration', () => {
        beforeEach(() => {
          return agent.load('http2', { server: false })
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        const spanProducerFn = (done) => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user', ':method': 'GET' })
            req.on('error', done)

            req.end()
            setTimeout(done, 10)
          })
        }

        withPeerService(
          () => tracer,
          'http2',
          spanProducerFn,
          'localhost',
          'out.host'
        )

        withNamingSchema(
          (done) => spanProducerFn((err) => err && done(err)),
          rawExpectedSchema.client
        )

        it('should do automatic instrumentation', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, SERVICE_NAME)
                assert.strictEqual(traces[0][0].type, 'http')
                assert.strictEqual(traces[0][0].resource, 'GET')
                assert.strictEqual(traces[0][0].meta['span.kind'], 'client')
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/user`)
                assert.strictEqual(traces[0][0].meta['http.method'], 'GET')
                assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
                assert.strictEqual(traces[0][0].meta.component, 'http2')
                assert.strictEqual(traces[0][0].meta['_dd.integration'], 'http2')
                assert.strictEqual(traces[0][0].meta['out.host'], 'localhost')
                assert.strictEqual(traces[0][0].metrics['network.destination.port'], port)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user', ':method': 'GET' })
            req.on('error', done)

            req.end()
          })
        })

        it('should support request configuration without a path and method', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['span.kind'], 'client')
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/`)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({})
              .on('error', done)

            req.end()
          })
        })

        it('should support connect configuration with a URL object', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/user`)
              })
              .then(done)
              .catch(done)

            const uri = {
              protocol: `${protocol}:`,
              hostname: 'localhost',
              port,
            }

            const client = http2
              .connect(uri)
              .on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })

        it('should remove the query string from the URL', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/user`)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user?foo=bar' })
            req.on('error', done)

            req.end()
          })
        })

        // TODO this breaks on node 12+ (maybe before?)
        it.skip('should support a URL object and an options object, with the string URL taking precedence', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/user`)
              })
              .then(done)
              .catch(done)

            const correctConfig = {
              protocol: `${protocol}:`,
              host: 'localhost',
              port,
            }

            const incorrectConfig = {
              protocol: `${protocol}:`,
              host: 'remotehost',
              port: 1337,
            }

            let client
            if (protocol === 'https') {
              client = http2.connect(incorrectConfig, correctConfig)
            } else {
              client = http2.connect(correctConfig, incorrectConfig)
            }

            client.on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })

        // TODO this breaks on node 12+ (maybe before?)
        it.skip('should support a string URL and an options object, with the string URL taking precedence', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/user`)
              })
              .then(done)
              .catch(done)

            const correctConfig = {
              protocol: `${protocol}:`,
              host: 'localhost',
              port,
            }

            const incorrectConfig = {
              protocol: `${protocol}:`,
              host: 'remotehost',
              port: 1337,
            }

            let client
            if (protocol === 'https') {
              client = http2.connect(`${protocol}://remotehost:1337`, correctConfig)
            } else {
              client = http2.connect(`${protocol}://localhost:${port}`, incorrectConfig)
            }

            client.on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })

        it('should use the correct defaults when not specified', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/`)
              })
              .then(done)
              .catch(done)

            const uri = {
              protocol: `${protocol}:`,
              port,
            }

            const client = http2
              .connect(uri)
              .on('error', done)

            const req = client.request({})
            req.on('error', done)

            req.end()
          })
        })

        it('should inject its parent span in the headers', done => {
          const app = (stream, headers) => {
            assert.strictEqual(typeof headers['x-datadog-trace-id'], 'string')
            assert.strictEqual(typeof headers['x-datadog-parent-id'], 'string')

            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({})
            req.on('error', done)

            req.end()
          })
        })

        it('should skip injecting if the Authorization header contains an AWS signature', done => {
          const app = (stream, headers) => {
            try {
              assert.strictEqual(headers['x-datadog-trace-id'], undefined)
              assert.strictEqual(headers['x-datadog-parent-id'], undefined)

              stream.respond({
                ':status': 200,
              })
              stream.end()

              done()
            } catch (e) {
              done(e)
            }
          }

          appListener = server(app, port => {
            const headers = {
              Authorization: 'AWS4-HMAC-SHA256 ...',
            }
            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request(headers)
            req.on('error', done)

            req.end()
          })
        })

        it('should skip injecting if one of the Authorization headers contains an AWS signature', done => {
          const app = (stream, headers) => {
            try {
              assert.strictEqual(headers['x-datadog-trace-id'], undefined)
              assert.strictEqual(headers['x-datadog-parent-id'], undefined)

              stream.respond({
                ':status': 200,
              })
              stream.end()

              done()
            } catch (e) {
              done(e)
            }
          }

          appListener = server(app, port => {
            const headers = {
              Authorization: ['AWS4-HMAC-SHA256 ...'],
            }
            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request(headers)
            req.on('error', done)

            req.end()
          })
        })

        it('should skip injecting if the X-Amz-Signature header is set', done => {
          const app = (stream, headers) => {
            try {
              assert.strictEqual(headers['x-datadog-trace-id'], undefined)
              assert.strictEqual(headers['x-datadog-parent-id'], undefined)

              stream.respond({
                ':status': 200,
              })
              stream.end()

              done()
            } catch (e) {
              done(e)
            }
          }

          appListener = server(app, port => {
            const headers = {
              'X-Amz-Signature': 'abc123',
            }
            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request(headers)
            req.on('error', done)

            req.end()
          })
        })

        it('should skip injecting if the X-Amz-Signature query param is set', done => {
          const app = (stream, headers) => {
            try {
              assert.strictEqual(headers['x-datadog-trace-id'], undefined)
              assert.strictEqual(headers['x-datadog-parent-id'], undefined)

              stream.respond({
                ':status': 200,
              })
              stream.end()

              done()
            } catch (e) {
              done(e)
            }
          }

          appListener = server(app, port => {
            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/?X-Amz-Signature=abc123' })
            req.on('error', done)

            req.end()
          })
        })

        it('should run the callback in the parent context', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const span = tracer.startSpan('test')

            tracer.scope().activate(span, () => {
              const req = client.request({ ':path': '/user' })
              req.on('response', (headers, flags) => {
                assert.strictEqual(tracer.scope().active(), span)
                done()
              })

              req.on('error', done)

              req.end()
            })
          })
        })

        it('should handle connection errors', done => {
          let error

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta[ERROR_TYPE], error.name)
              assert.strictEqual(traces[0][0].meta[ERROR_MESSAGE], error.message)
              assert.strictEqual(traces[0][0].meta[ERROR_STACK], error.stack)
              assert.strictEqual(traces[0][0].meta.component, 'http2')
              assert.strictEqual(traces[0][0].metrics['network.destination.port'], 7357)
            })
            .then(done)
            .catch(done)

          const client = http2.connect(`${protocol}://localhost:7357`)
            .on('error', (err) => {})

          const req = client.request({ ':path': '/user' })
            .on('error', (err) => { error = err })

          req.end()
        })

        it('should not record HTTP 5XX responses as errors by default', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 500,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].error, 0)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/' })
            req.on('error', done)

            req.end()
          })
        })

        it('should record HTTP 4XX responses as errors by default', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 400,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].error, 1)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/' })
            req.on('error', done)

            req.end()
          })
        })

        it('should only record a request once', done => {
          require(loadPlugin)
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                const spans = traces[0]
                assert.strictEqual(spans.length, 3)
              })
              .then(done)
              .catch(done)

            // Activate a new parent span so we capture any double counting that may happen, otherwise double-counts
            // would be siblings and our test would only capture 1 as a false positive.
            const span = tracer.startSpan('http-test')
            tracer.scope().activate(span, () => {
              const client = http2.connect(`${protocol}://localhost:${port}`)
                .on('error', done)

              client.request({ ':path': '/test-1' })
                .on('error', done)
                .end()

              client.request({ ':path': '/user?test=2' })
                .on('error', done)
                .end()

              span.finish()
            })
          })
        })
      })

      describe('with service configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              service: 'custom',
            },
          }

          return agent.load('http2', config)
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        it('should be configured with the correct values', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, 'custom')
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })
      })

      describe('with late plugin initialization and an external subscriber', () => {
        let ch
        let sub

        beforeEach(() => {
          return agent.load('http2', { server: false })
            .then(() => {
              ch = require('dc-polyfill').channel('apm:http2:client:request:start')
              sub = () => {}
              tracer = require('../../dd-trace')
              http2 = require('http2')
            })
        })

        afterEach(() => {
          ch.unsubscribe(sub)
        })

        it('should not crash', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            ch.subscribe(sub)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            tracer.use('http2', false)

            const req = client.request({ ':path': '/user', ':method': 'GET' })
            req.on('error', done)
            req.on('response', () => done())

            tracer.use('http2', true)

            req.end()
          })
        })
      })

      describe('with validateStatus configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              validateStatus: status => status < 500,
            },
          }

          return agent.load('http2', config)
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        it('should use the supplied function to decide if a response is an error', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 500,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].error, 1)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })
      })

      describe('with configured HTTP client error statuses', () => {
        beforeEach(() => {
          process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES = '200-201,202'

          return agent.load('http2', { server: false })
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES
        })

        it('should mark a configured status code as an error', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
                assert.strictEqual(traces[0][0].error, 1)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })

        it('should not mark a status code outside of the configured statuses as an error', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 500,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.status_code'], '500')
                assert.strictEqual(traces[0][0].error, 0)
              })
              .then(done)
              .catch(done)

            const client = http2
              .connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            const req = client.request({ ':path': '/user' })
            req.on('error', done)

            req.end()
          })
        })
      })

      describe('with splitByDomain configuration', () => {
        let config
        let serverPort

        beforeEach(() => {
          config = {
            server: false,
            client: {
              splitByDomain: true,
            },
          }

          return agent.load('http2', config)
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        withNamingSchema(
          (done) => {
            const app = (stream, headers) => {
              stream.respond({
                ':status': 200,
              })
              stream.end()
            }
            appListener = server(app, port => {
              serverPort = port

              const client = http2
                .connect(`${protocol}://localhost:${port}`)
                .on('error', done)

              const req = client.request({ ':path': '/user', ':method': 'GET' })
              req.on('error', done)

              req.end()
            })
          },
          {
            v0: {
              serviceName: () => `localhost:${serverPort}`,
              opName: 'http.request',
            },
            v1: {
              serviceName: () => `localhost:${serverPort}`,
              opName: 'http.client.request',
            },
          }
        )

        it('should use the remote endpoint as the service name', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, `localhost:${port}`)
              })
              .then(done)
              .catch(done)

            const client = http2.connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            client.request({ ':path': '/user' })
              .on('error', done)
              .end()
          })
        })
      })

      describe('with headers configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              headers: [':path', 'x-foo', 'set-cookie'],
            },
          }

          return agent.load('http2', config)
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        it('should add tags for the configured headers', done => {
          const app = (stream, headers) => {
            stream.respond({
              'x-foo': 'bar',
              'set-cookie': ['a=1', 'b=2'],
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                const meta = traces[0][0].meta

                assert.strictEqual(meta[`${HTTP_REQUEST_HEADERS}.:path`], '/user')
                assert.strictEqual(meta[`${HTTP_RESPONSE_HEADERS}.x-foo`], 'bar')
                assert.strictEqual(meta[`${HTTP_RESPONSE_HEADERS}.set-cookie`], 'a=1,b=2')
              })
              .then(done)
              .catch(done)

            const client = http2.connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            client.request({ ':path': '/user' })
              .on('error', done)
              .end()
          })
        })
      })

      describe('with blocklist configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              blocklist: [/\/user/],
            },
          }

          return agent.load('http2', config)
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        it('should skip recording if the url matches an item in the blocklist', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertNoTraces(() => {
                throw new Error('Blocklisted requests should not be recorded.')
              }, { timeoutMs: 100 })
              .then(done, done)

            const client = http2.connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            client.request({ ':path': '/user' })
              .on('error', done)
              .end()
          })
        })
      })

      describe('with filter configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              filter: (url) => !url.includes('/health'),
            },
          }

          return agent.load('http2', config)
            .then(() => {
              http2 = require(loadPlugin)
            })
        })

        it('should skip recording if the url is filtered out', done => {
          const app = (stream, headers) => {
            stream.respond({
              ':status': 200,
            })
            stream.end()
          }

          appListener = server(app, port => {
            agent
              .assertNoTraces(() => {
                throw new Error('filtered requests should not be recorded.')
              }, { timeoutMs: 100 })
              .then(done, done)

            const client = http2.connect(`${protocol}://localhost:${port}`)
              .on('error', done)

            client.request({ ':path': '/health' })
              .on('error', done)
              .end()
          })
        })
      })
    })
  })
})
