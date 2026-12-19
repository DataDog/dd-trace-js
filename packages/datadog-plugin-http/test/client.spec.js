'use strict'

const fs = require('fs')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const path = require('path')

const { satisfies } = require('semver')
const tags = require('../../../ext/tags')
const { storage } = require('../../datadog-core')
const agent = require('../../dd-trace/test/plugins/agent')
const { withNamingSchema, withPeerService } = require('../../dd-trace/test/setup/mocha')
const key = fs.readFileSync(path.join(__dirname, './ssl/test.key'))
const cert = fs.readFileSync(path.join(__dirname, './ssl/test.crt'))
const { ERROR_MESSAGE, ERROR_TYPE, ERROR_STACK } = require('../../dd-trace/src/constants')
const { assertObjectContains } = require('../../../integration-tests/helpers')
const { rawExpectedSchema } = require('./naming')

const HTTP_REQUEST_HEADERS = tags.HTTP_REQUEST_HEADERS
const HTTP_RESPONSE_HEADERS = tags.HTTP_RESPONSE_HEADERS
const NODE_MAJOR = parseInt(process.versions.node.split('.')[0], 10)
const SERVICE_NAME = 'test'

describe('Plugin', () => {
  let express
  let http
  let appListener
  let tracer

  ['http', 'https', 'node:http', 'node:https'].forEach(pluginToBeLoaded => {
    const protocol = pluginToBeLoaded.split(':')[1] || pluginToBeLoaded

    describe(pluginToBeLoaded, () => {
      function server (app, listener, hostname = 'localhost') {
        let server
        if (pluginToBeLoaded === 'https') {
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
          server = require('https').createServer({ key, cert }, app)
        } else if (pluginToBeLoaded === 'node:https') {
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
          server = require('node:https').createServer({ key, cert }, app)
        } else if (pluginToBeLoaded === 'http') {
          server = require('http').createServer(app)
        } else {
          server = require('node:http').createServer(app)
        }
        server.listen(0, hostname, () => {
          listener((/** @type {import('net').AddressInfo} */ (server.address())).port)
        })
        return server
      }

      beforeEach(() => {
        appListener = null
      })

      afterEach(async () => {
        if (appListener) {
          appListener.close()
        }
        await agent.close()
      })

      describe('with OTel semantics enabled', () => {
        beforeEach(async () => {
          process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
          tracer = await agent.load('http', { server: false })
          http = require(pluginToBeLoaded)
          express = require('express')
        })

        afterEach(() => {
          delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
        })

        it('applies query obfuscation after configuration reloads and repeated requests', async () => {
          appListener = server((req, res) => res.end(), () => {})
          await once(appListener, 'listening')
          const base = `${protocol}://localhost:${appListener.address().port}/user`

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
            agent.reload('http', config)
            for (let attempt = 0; attempt < 2; attempt++) {
              const traceReceived = agent.assertFirstTraceSpan(span => {
                assert.strictEqual(span.meta['url.full'], query === undefined ? base : `${base}?${query}`)
              })
              const request = http.get(`${base}?active=true&password=secret`, response => {
                assert.strictEqual(response.statusCode, 200)
                response.resume()
              })
              await Promise.all([traceReceived, once(request, 'close')])
            }
          }
        })

        it('records the OpenTelemetry client attributes before the trace context is injected', async () => {
          const injected = []
          const originalInject = tracer._tracer.inject
          tracer._tracer.inject = function (span, ...args) {
            injected.push({ ...span.context().getTags() })
            return originalInject.call(this, span, ...args)
          }
          try {
            appListener = server((req, res) => res.end(), () => {})
            await once(appListener, 'listening')
            const { port } = appListener.address()
            const traceReceived = agent.assertFirstTraceSpan(() => {})
            const request = http.get(`${protocol}://localhost:${port}/user?a=1`, response => response.resume())
            await Promise.all([traceReceived, once(request, 'close')])

            assert.strictEqual(injected.length, 1)
            assertObjectContains(injected[0], {
              'http.request.method': 'GET',
              'url.full': `${protocol}://localhost:${port}/user?a=1`,
              'server.address': 'localhost',
              'server.port': port,
            })
            for (const key of ['http.method', 'http.url', 'out.host', 'http.status_code', 'network.destination.port']) {
              assert.ok(!Object.hasOwn(injected[0], key), `${key} must not be recorded in OTel mode`)
            }
          } finally {
            tracer._tracer.inject = originalInject
          }
        })

        it('emits OpenTelemetry client attributes and omits the Datadog ones', async () => {
          const app = express()
          app.all('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, () => {})
          await once(appListener, 'listening')
          const { port } = appListener.address()
          const traceReceived = agent.assertFirstTraceSpan(span => {
            // OpenTelemetry attribute names are present...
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
            // ...and the Datadog ones are absent.
            assert.ok(!Object.hasOwn(span.meta, 'http.method'))
            assert.ok(!Object.hasOwn(span.meta, 'http.url'))
            assert.ok(!Object.hasOwn(span.meta, 'http.status_code'))
            assert.ok(!Object.hasOwn(span.meta, 'out.host'))
            assert.ok(!Object.hasOwn(span.meta, 'error.type'))
            assert.ok(!Object.hasOwn(span.meta, 'operation.name'))
            assert.ok(!Object.hasOwn(span.meta, 'span.type'))
          })
          const request = http.request(`${protocol}://localhost:${port}/user`, { method: 'PROPFIND' }, response => response.resume())
          request.end()
          await Promise.all([traceReceived, once(request, 'close')])
        })

        describe('with a tag sampling rule on an OpenTelemetry attribute', () => {
          for (const [attribute, value] of [['http.request.method', 'GET'], ['server.address', 'localhost']]) {
            it(`samples a root client span at inject using ${attribute}`, async () => {
              await agent.close()
              tracer = await agent.load('http', { server: false }, {
                samplingRules: [{ tags: { [attribute]: value }, sampleRate: 0 }],
              })
              http = require(pluginToBeLoaded)
              let priority
              appListener = server((req, res) => {
                priority = req.headers['x-datadog-sampling-priority']
                res.end()
              }, () => {})
              await once(appListener, 'listening')
              const { port } = appListener.address()
              const request = http.get(`${protocol}://localhost:${port}/user`, response => response.resume())
              await once(request, 'close')

              // The rule rejects the trace when the request is sent, before any response arrives.
              assert.strictEqual(priority, '-1')
            })
          }
        })

        for (const scenario of [
          { name: 'brackets an IPv6 literal in url.full', hostname: '::1' },
          { name: 'brackets an IPv6 literal with an implicit default port', hostname: '::1', defaultPort: true },
          {
            name: 'brackets an IPv6 literal with an explicit default port',
            hostname: '::1',
            defaultPort: true,
            explicitPort: true,
          },
          { name: 'redacts credentials in url.full', auth: 'username:password' },
          { name: 'uses both OTel placeholders for a colonless auth option', auth: 'username', options: true },
        ]) {
          it(scenario.name, async () => {
            const hostname = scenario.hostname ?? 'localhost'
            const app = express()
            app.get('/user', (req, res) => res.status(200).send())
            appListener = server(app, () => {}, hostname)
            await once(appListener, 'listening')

            const port = appListener.address().port
            const defaultPort = protocol === 'https' ? 443 : 80
            const localAgent = scenario.defaultPort ? new http.Agent() : undefined
            if (localAgent) localAgent.defaultPort = port

            const urlHost = hostname === '::1' ? '[::1]' : hostname
            const urlPort = scenario.defaultPort ? '' : `:${port}`
            const redactedAuth = scenario.auth ? 'REDACTED:REDACTED@' : ''
            const traceReceived = agent.assertFirstTraceSpan(span => {
              assert.strictEqual(span.meta['url.full'], `${protocol}://${redactedAuth}${urlHost}${urlPort}/user`)
              assert.strictEqual(span.meta['server.address'], hostname)
              assert.strictEqual(span.metrics['server.port'], scenario.defaultPort ? defaultPort : port)
            })

            const auth = scenario.auth ? `${scenario.auth}@` : ''
            const targetPort = scenario.explicitPort ? `:${defaultPort}` : urlPort
            const target = scenario.options
              ? { protocol: `${protocol}:`, hostname, port, path: '/user', auth: scenario.auth }
              : `${protocol}://${auth}${urlHost}${targetPort}/user`
            const request = http.request(target, { agent: localAgent }, res => res.resume())
            const requestClosed = once(request, 'close')
            request.end()
            try {
              await Promise.all([traceReceived, requestClosed])
            } finally {
              localAgent?.destroy()
            }
          })
        }

        for (const method of ['GET', 'PROPFIND']) {
          it(`exports the ${method} client resource and URL`, async () => {
            appListener = server((req, res) => res.end(), () => {})
            await once(appListener, 'listening')
            const { port } = appListener.address()
            const traceReceived = agent.assertFirstTraceSpan(span => {
              assert.strictEqual(span.resource, method === 'GET' ? 'GET' : 'HTTP')
              assert.strictEqual(span.meta['url.full'], `${protocol}://localhost:${port}/user`)
            })
            const request = http.request(`${protocol}://localhost:${port}/user`, { method }, response => response.resume())
            request.end()
            await Promise.all([traceReceived, once(request, 'close')])
          })
        }

        it('sets error.type to the status code on a 4xx client response', done => {
          const app = express()
          app.get('/bad', (req, res) => {
            res.status(400).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan(span => {
              assertObjectContains(span, {
                meta: { 'error.type': '400' },
                metrics: { 'http.response.status_code': 400 },
                error: 1,
              })
            }).then(done).catch(done)

            const req = http.request(`${protocol}://localhost:${port}/bad`, res => {
              res.on('data', () => {})
            })
            req.end()
          })
        })

        it('marks a 5xx client response as an error, unlike the Datadog default', done => {
          const app = express()
          app.get('/broken', (req, res) => {
            res.status(503).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan(span => {
              assertObjectContains(span, {
                meta: { 'error.type': '503' },
                metrics: { 'http.response.status_code': 503 },
                error: 1,
              })
            }).then(done).catch(done)

            const req = http.request(`${protocol}://localhost:${port}/broken`, res => {
              res.on('data', () => {})
            })
            req.end()
          })
        })

        it('includes the query string in url.full (obfuscation preserved)', done => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan(span => {
              assertObjectContains(span, {
                meta: { 'url.full': `${protocol}://localhost:${port}/user?foo=bar` },
              })
            }).then(done).catch(done)

            const req = http.request(`${protocol}://localhost:${port}/user?foo=bar`, res => {
              res.on('data', () => {})
            })
            req.end()
          })
        })
      })

      for (const { description, statuses, validateStatus, errorStatuses } of [
        { description: 'default', errorStatuses: [400, 499, 500, 599, 600] },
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
            await agent.load('http', { server: false, client: validateStatus ? { validateStatus } : {} })
            http = require(pluginToBeLoaded)
            appListener = server((req, res) => {
              res.writeHead(responseStatus)
              res.end()
            }, () => {})
            await once(appListener, 'listening')
          })

          afterEach(() => {
            delete process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES
            delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
          })

          for (const status of [200, 399, 400, 499, 500, 599, 600]) {
            it(`classifies status ${status} using the configured range origin`, async () => {
              responseStatus = status
              const port = appListener.address().port
              const expectedError = errorStatuses.includes(status) ? 1 : 0
              await Promise.all([
                agent.assertFirstTraceSpan(span => {
                  assert.strictEqual(span.error, expectedError)
                  assert.strictEqual(span.meta['error.type'], expectedError ? String(status) : undefined)
                  assert.strictEqual(span.metrics['http.response.status_code'], status)
                }),
                (async () => {
                  const request = http.get(`${protocol}://localhost:${port}/user`)
                  const [response] = await once(request, 'response')
                  response.resume()
                  await once(response, 'end')
                  assert.strictEqual(response.statusCode, status)
                })(),
              ])
            })
          }
        })
      }

      describe('without configuration', () => {
        beforeEach(async () => {
          tracer = await agent.load('http', { server: false })
          http = require(pluginToBeLoaded)
          express = require('express')
        })

        const spanProducerFn = (done) => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })
          appListener = server(app, () => {
            const port = appListener.address().port
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })
            req.end()
            done()
          })
        }

        withPeerService(
          () => tracer,
          'http',
          spanProducerFn,
          'localhost',
          'out.host'
        )

        withNamingSchema(
          (done) => spanProducerFn((err) => err && done(err)),
          rawExpectedSchema.client
        )

        it('should do automatic instrumentation', done => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan({
              service: SERVICE_NAME,
              type: 'http',
              resource: 'GET',
              meta: {
                'span.kind': 'client',
                'http.url': `${protocol}://localhost:${port}/user`,
                'http.method': 'GET',
                'http.status_code': '200',
                component: 'http',
                '_dd.integration': 'http',
                'out.host': 'localhost',
              },
            })
              .then(done)
              .catch(done)

            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })

        it('should also support get()', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
              assert.notStrictEqual(traces[0][0], undefined)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.get(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })

        it('should support CONNECT', done => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan({
              service: SERVICE_NAME,
              type: 'http',
              resource: 'CONNECT',
              meta: {
                'span.kind': 'client',
                'http.url': `${protocol}://localhost:${port}/user`,
                'http.method': 'CONNECT',
                'http.status_code': '200',
                component: 'http',
                'out.host': 'localhost',
              },
            })
              .then(done)
              .catch(done)

            appListener.on('connect', (req, clientSocket, head) => {
              clientSocket.write('HTTP/1.1 200 Connection Established\r\n' +
                                  'Proxy-agent: Node.js-Proxy\r\n' +
                                  '\r\n')
              clientSocket.end()
              appListener.close()
            })

            const req = http.request({
              protocol: `${protocol}:`,
              port,
              method: 'CONNECT',
              hostname: 'localhost',
              path: '/user',
            })

            req.on('connect', (res, socket) => socket.end())
            req.on('error', () => {})
            req.end()
          })
        })

        it('should support connection upgrades', done => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan({
              service: SERVICE_NAME,
              type: 'http',
              resource: 'GET',
              meta: {
                'span.kind': 'client',
                'http.url': `${protocol}://localhost:${port}/user`,
                'http.method': 'GET',
                'http.status_code': '101',
                component: 'http',
              },
            })
              .then(done)
              .catch(done)

            appListener.on('upgrade', (req, socket, head) => {
              socket.write('HTTP/1.1 101 Web Socket Protocol Handshake\r\n' +
                            'Upgrade: WebSocket\r\n' +
                            'Connection: Upgrade\r\n' +
                            '\r\n')
              socket.pipe(socket)
            })

            const req = http.request({
              protocol: `${protocol}:`,
              port,
              hostname: 'localhost',
              path: '/user',
              headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
              },
            })

            req.on('upgrade', (res, socket) => socket.end())
            req.on('error', () => {})
            req.end()
          })
        })

        it('should support configuration as an URL object', done => {
          const app = express()
          app.get('/user', (req, res) => {
            res.status(200).send()
          })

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
              path: '/user',
            }
            const req = http.request(uri)

            req.end()
          })
        })

        it('should remove the query string from the URL', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan({
              meta: {
                'http.status_code': '200',
                'http.url': `${protocol}://localhost:${port}/user`,
              },
            })
              .then(done)
              .catch(done)

            const req = http.request(`${protocol}://localhost:${port}/user?foo=bar`, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })

        // Merging no longer happens since Node 20
        {
          const mergedUrlOptionsTest = NODE_MAJOR < 20 ? it : it.skip
          const mergedUrlOptionsTitle = 'should support a string URL and an options object, ' +
            'which merges and takes precedence'

          mergedUrlOptionsTest(mergedUrlOptionsTitle, done => {
            const app = express()

            app.get('/user', (req, res) => {
              res.status(200).send()
            })

            appListener = server(app, port => {
              agent.assertFirstTraceSpan({
                meta: {
                  'http.status_code': '200',
                  'http.url': `${protocol}://localhost:${port}/user`,
                },
              })
                .then(done)
                .catch(done)

              const req = http.request(`${protocol}://localhost:${port}/another-path`, { path: '/user' })

              req.end()
            })
          })
        }

        it('should support a URL object and an options object, which merges and takes precedence', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan({
              meta: {
                'http.status_code': '200',
                'http.url': `${protocol}://localhost:${port}/user`,
              },
            })
              .then(done)
              .catch(done)

            const uri = {
              protocol: `${protocol}:`,
              hostname: 'localhost',
              port,
              pathname: '/another-path',
            }
            const req = http.request(uri, { path: '/user' })

            req.end()
          })
        })

        it('should support configuration as an WHATWG URL object', done => {
          const app = express()

          appListener = server(app, port => {
            const url = new URL(`${protocol}://localhost:${port}/user`)

            app.get('/user', (req, res) => res.status(200).send())

            agent.assertFirstTraceSpan({
              meta: {
                'http.status_code': '200',
                'http.url': `${protocol}://localhost:${port}/user`,
              },
            }).then(done, done)

            const req = http.request(url)
            req.end()
          })
        })

        it('should use the correct defaults when not specified', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].meta['http.url'], `${protocol}://localhost:${port}/`)
              })
              .then(done)
              .catch(done)

            const req = http.request({
              protocol: `${protocol}:`,
              port,
            })

            req.end()
          })
        })

        it('should not require consuming the data', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.notStrictEqual(traces[0][0], undefined)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`)

            req.end()
          })
        })

        it('should wait for other listeners before resuming the response stream', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send('OK')
          })

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              setTimeout(() => {
                assert.strictEqual(res.listenerCount('error'), 0)
                res.on('data', () => done())
              })
            })

            req.end()
          })
        })

        it('should inject its parent span in the headers', done => {
          const app = express()

          app.get('/user', (req, res) => {
            assert.strictEqual(typeof req.get('x-datadog-trace-id'), 'string')
            assert.strictEqual(typeof req.get('x-datadog-parent-id'), 'string')

            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`)

            req.end()
          })
        })

        it('should inject tracing header into request without mutating the header', done => {
          // ensures that the tracer clones request headers instead of mutating.
          // Fixes aws-sdk InvalidSignatureException, more info:
          // https://github.com/open-telemetry/opentelemetry-js-contrib/issues/1609#issuecomment-1826167348

          const app = express()

          const originalHeaders = {
            Authorization: 'AWS4-HMAC-SHA256 ...',
          }

          app.get('/', (req, res) => {
            try {
              assert.strictEqual(typeof req.get('x-datadog-trace-id'), 'string')
              assert.strictEqual(typeof req.get('x-datadog-parent-id'), 'string')

              assert.strictEqual(originalHeaders['x-datadog-trace-id'], undefined)
              assert.strictEqual(originalHeaders['x-datadog-parent-id'], undefined)

              res.status(200).send()

              done()
            } catch (e) {
              done(e)
            }
          })

          appListener = server(app, port => {
            const req = http.request({
              port,
              headers: originalHeaders,
            })

            req.end()
          })
        })

        it('should run the callback in the parent context', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send('OK')
          })

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              assert.strictEqual(tracer.scope().active(), null)
              done()
            })

            req.end()
          })
        })

        it('should run the event listeners in the parent context', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send('OK')
          })

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              const span = tracer.scope().active()

              res.on('data', () => {})
              res.on('end', () => {
                assert.strictEqual(tracer.scope().active(), span)
                done()
              })
            })

            req.end()
          })
        })

        it('should run the response event in the request context', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send('OK')
          })

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, () => {})

            req.on('response', () => {
              assert.notStrictEqual(tracer.scope().active(), null)
              done()
            })

            req.end()
          })
        })

        it('should handle connection errors', done => {
          let error

          agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0], {
                error: 1,
                meta: {
                  [ERROR_TYPE]: error.name,
                  [ERROR_MESSAGE]: error.message || error.code,
                  [ERROR_STACK]: error.stack,
                  component: 'http',
                },
              })
            })
            .then(done)
            .catch(done)

          const req = http.request(`${protocol}://localhost:7357/user`)

          req.on('error', err => {
            error = err
          })

          req.end()
        })

        it('should not record HTTP 5XX responses as errors by default', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(500).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 0)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.end()
          })
        })

        it('should record HTTP 4XX responses as errors by default', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(400).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 1)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.end()
          })
        })

        it('should record destroyed requests as errors', done => {
          const app = express()

          app.get('/user', (req, res) => {})

          let error

          agent
            .assertSomeTraces(traces => {
              assertObjectContains(traces[0][0], {
                error: 1,
                meta: {
                  [ERROR_MESSAGE]: error.message,
                  [ERROR_TYPE]: error.name,
                  [ERROR_STACK]: error.stack,
                  component: 'http',
                },
              })

              assert.ok(!('http.status_code' in traces[0][0].meta))
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.on('error', err => {
              error = err
            })

            req.destroy()
          })
        })

        it('should not record aborted requests as errors', done => {
          const app = express()

          app.get('/user', (req, res) => {})

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 0)
              assert.ok(!('http.status_code' in traces[0][0].meta))
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.on('abort', () => {})

            req.abort()
          })
        })

        describe('socket idle timeouts', () => {
          const idleTimeout = 50
          let finishedResponses

          beforeEach(() => {
            finishedResponses = []
            agent.reload('http', {
              server: false,
              client: {
                hooks: {
                  request (span, req, res) {
                    finishedResponses.push(res?.readableEnded)
                  },
                },
              },
            })
          })

          afterEach(() => {
            appListener?.closeAllConnections()
          })

          async function listen (handler) {
            appListener = server(handler, () => {})
            await once(appListener, 'listening')
            return `${protocol}://localhost:${appListener.address().port}/user`
          }

          for (const source of ['default agent', 'custom agent', 'request option', 'setTimeout']) {
            const test = source === 'default agent' && !satisfies(process.version, '>=19') ? it.skip : it

            test(`keeps the span open after a timeout from the ${source}`, async () => {
              const partialBody = source === 'setTimeout'
              const url = await listen((req, res) => {
                if (partialBody) {
                  res.write('first chunk')
                }
              })
              const requestReceived = once(appListener, 'request')
              const timeoutAgent = source === 'custom agent' ? new http.Agent({ timeout: idleTimeout }) : undefined
              const options = { agent: timeoutAgent, timeout: source === 'request option' ? idleTimeout : undefined }
              const makeRequest = source === 'default agent' ? http.get : http.request
              const req = makeRequest(url, options, res => {
                res.resume()
                if (partialBody) {
                  req.setTimeout(idleTimeout)
                }
              })
              const requestTimeout = once(req, 'timeout')
              if (makeRequest === http.request) {
                req.end()
              }

              try {
                const [[, res]] = await Promise.all([requestReceived, requestTimeout])
                const finishesAtTimeout = finishedResponses.length
                let recordedSpan
                const traceReceived = agent.assertFirstTraceSpan(span => { recordedSpan = span })
                const requestClosed = once(req, 'close')
                res.end('last chunk')
                await Promise.all([requestClosed, traceReceived])

                assert.strictEqual(finishesAtTimeout, 0)
                assert.deepStrictEqual(finishedResponses, [true])
                assert.strictEqual(recordedSpan.error, 0)
                assert.strictEqual(recordedSpan.meta['http.status_code'], '200')
              } finally {
                timeoutAgent?.destroy()
              }
            }).timeout(10000)
          }

          for (const method of ['destroy', 'abort']) {
            it(`records the request error when a timeout handler calls ${method}() before headers`, async () => {
              const url = await listen(() => {})
              const req = http.request(url)
              const timeout = once(req, 'timeout')
              req.setTimeout(idleTimeout)
              req.end()
              await timeout

              const finishesAtTimeout = finishedResponses.length
              const error = method === 'destroy' ? new Error('Request cancelled after socket timeout') : undefined
              let recordedSpan
              const traceReceived = agent.assertFirstTraceSpan(span => { recordedSpan = span })
              const requestError = once(req, 'error')
              const requestClosed = new Promise(resolve => req.once('close', resolve))
              if (error) {
                req.destroy(error)
              } else {
                req.abort()
              }
              const [[emittedError]] = await Promise.all([requestError, requestClosed, traceReceived])

              if (error) {
                assert.strictEqual(emittedError, error)
              } else {
                assert.strictEqual(emittedError.code, 'ECONNRESET')
              }
              assert.strictEqual(finishesAtTimeout, 0)
              assert.deepStrictEqual(finishedResponses, [undefined])
              assertObjectContains(recordedSpan, {
                error: 1,
                meta: { [ERROR_MESSAGE]: emittedError.message, [ERROR_TYPE]: emittedError.name },
              })
              assert.ok(!('http.status_code' in recordedSpan.meta))
            })
          }

          it('finishes a queued request on abort without waiting for a socket', async () => {
            const url = await listen(() => {})
            const socketPool = new http.Agent({ maxSockets: 1 })
            const requestReceived = once(appListener, 'request')
            http.get(url, { agent: socketPool }, res => res.resume())

            try {
              const [, activeResponse] = await requestReceived
              const req = http.get(url, { agent: socketPool })
              let finishesAtAbort
              req.once('abort', () => {
                finishesAtAbort = finishedResponses.length
                activeResponse.end()
              })
              const requestClosed = once(req, 'close')
              req.abort()
              await requestClosed

              assert.strictEqual(finishesAtAbort, 1)
            } finally {
              socketPool.destroy()
            }
          })

          for (const method of ['destroy', 'abort']) {
            it(`records the response error when a timeout handler calls ${method}() after headers`, async () => {
              const url = await listen((req, res) => {
                res.write('first chunk')
              })
              const req = http.get(url, res => {
                res.resume()
                req.setTimeout(idleTimeout)
              })
              const [[res]] = await Promise.all([once(req, 'response'), once(req, 'timeout')])
              assert.deepStrictEqual(finishedResponses, [])

              let recordedSpan
              const traceReceived = agent.assertFirstTraceSpan(span => { recordedSpan = span })
              const responseError = once(res, 'error')
              const requestClosed = once(req, 'close')
              req[method]()
              const [[error]] = await Promise.all([responseError, requestClosed, traceReceived])

              assert.strictEqual(error.code, 'ECONNRESET')
              assert.deepStrictEqual(finishedResponses, [false])
              assertObjectContains(recordedSpan, {
                error: 1,
                meta: {
                  [ERROR_MESSAGE]: error.message,
                  [ERROR_TYPE]: error.name,
                  'http.status_code': '200',
                },
              })
            })
          }

          for (const complete of [false, true]) {
            const outcome = complete ? 'a success' : 'an error'
            it(`records ${outcome} when a ${complete ? 'complete' : 'partial'} response is destroyed`, async () => {
              const url = await listen((req, res) => {
                if (complete) {
                  res.end()
                } else {
                  res.write('first chunk')
                }
              })
              const req = http.get(url)
              const [res] = await once(req, 'response')
              if (!complete) {
                const timeout = once(req, 'timeout')
                req.setTimeout(idleTimeout)
                await timeout
              }
              assert.strictEqual(res.complete, complete)
              assert.deepStrictEqual(finishedResponses, [])

              const traceReceived = agent.assertFirstTraceSpan(span => {
                assertObjectContains(span, { error: complete ? 0 : 1, meta: { 'http.status_code': '200' } })
                assert.ok(!(ERROR_MESSAGE in span.meta))
                assert.ok(!(ERROR_TYPE in span.meta))
              })
              const requestClosed = once(req, 'close')
              res.destroy()
              await Promise.all([requestClosed, traceReceived])

              assert.strictEqual(res.errored, null)
              assert.deepStrictEqual(finishedResponses, [false])
            })
          }
        })

        it('should only record a request once', done => {
          // Make sure both plugins are loaded, which could cause double-counting.
          if (pluginToBeLoaded.includes('node:')) {
            require('node:http')
            require('node:https')
          } else {
            require('http')
            require('https')
          }

          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              const spans = traces[0]
              assert.strictEqual(spans.length, 3)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            // Activate a new parent span so we capture any double counting that may happen, otherwise double-counts
            // would be siblings and our test would only capture 1 as a false positive.
            const span = tracer.startSpan('http-test')
            tracer.scope().activate(span, () => {
              // Test `http(s).request
              const req = http.request(`${protocol}://localhost:${port}/user?test=request`, res => {
                res.on('data', () => {})
              })
              req.end()

              // Test `http(s).get`
              http.get(`${protocol}://localhost:${port}/user?test=get`, res => {
                res.on('data', () => {})
              })

              span.finish()
            })
          })
        })

        it('should record when the request was aborted', done => {
          const app = express()

          app.get('/abort', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].service, SERVICE_NAME)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/abort`)

            req.abort()
          })
        })

        it('should use the correct fallback protocol', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent.assertFirstTraceSpan({
              meta: {
                'http.status_code': '200',
                'http.url': `${protocol}://localhost:${port}/user`,
              },
            })
              .then(done)
              .catch(done)

            const req = http.request({
              hostname: 'localhost',
              port,
              path: '/user?foo=bar',
            }, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })

        it('should not update the span after the request is finished', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assertObjectContains(traces[0][1], {
                  error: 0,
                  meta: {
                    'http.status_code': '200',
                    'http.url': `${protocol}://localhost:${port}/user`,
                  },
                })
              })
              .then(done)
              .catch(done)

            tracer.trace('test.request', (span, finish) => {
              const req = http.request(`${protocol}://localhost:${port}/user`, res => {
                res.on('data', () => {})
                res.on('end', () => {
                  setTimeout(finish)
                })
              })

              req.end()
            })
          })
        })

        {
          const noopRequestTest = protocol === 'http' ? it : it.skip

          noopRequestTest('should skip requests marked as noop', done => {
            const app = express()

            app.get('/user', (req, res) => {
              res.status(200).send()
            })

            agent
              .assertNoTraces(() => {
                throw new Error('Noop request was traced.')
              }, { timeoutMs: 100 })
              .then(done, done)

            appListener = server(app, port => {
              const store = storage('legacy').getStore()

              storage('legacy').enterWith({ noop: true })
              const req = http.request(tracer._tracer._url.href)

              req.on('error', () => {})
              req.end()

              storage('legacy').enterWith(store)
            })
          })
        }

        it('should record unfinished http requests as error spans', done => {
          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 1)
              assert.ok(!('http.status_code' in traces[0][0].meta))
            })
            .then(done)
            .catch(done)

          try {
            http.request('http://httpbin.org/get', { headers: { BadHeader: 'a\nb' } }, res => {
              res.on('data', () => { })
            })
          } catch {
            // expected to throw error
          }
        })
      })

      describe('with late plugin initialization and an external subscriber', () => {
        let ch
        let sub

        beforeEach(() => {
          return agent.load('http', { server: false })
            .then(() => {
              ch = require('dc-polyfill').channel('apm:http:client:request:start')
              sub = () => {}
              tracer = require('../../dd-trace')
              http = require(pluginToBeLoaded)
            })
        })

        afterEach(() => {
          ch.unsubscribe(sub)
        })

        it('should not crash', done => {
          const app = (req, res) => {
            res.end()
          }

          appListener = server(app, port => {
            ch.subscribe(sub)

            tracer.use('http', false)

            const req = http.request(`${protocol}://localhost:${port}`, res => {
              res.on('error', done)
              res.on('data', () => {})
              res.on('end', () => done())
            })
            req.on('error', done)

            tracer.use('http', true)

            req.end()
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

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        it('should be configured with the correct values', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].service, 'custom')
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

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

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        it('should use the supplied function to decide if a response is an error', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(500).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].error, 1)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.end()
          })
        })
      })

      describe('with configured HTTP client error statuses', () => {
        beforeEach(() => {
          process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES = '200-201,202'

          return agent.load('http', { server: false })
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_CLIENT_ERROR_STATUSES
        })

        it('should mark a configured status code as an error', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.status_code'], '200')
              assert.strictEqual(traces[0][0].error, 1)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })

        it('should not mark a status code outside of the configured statuses as an error', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(500).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].meta['http.status_code'], '500')
              assert.strictEqual(traces[0][0].error, 0)
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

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

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        withNamingSchema(
          () => {
            const app = express()
            app.get('/user', (req, res) => {
              res.status(200).send()
            })
            appListener = server(app, port => {
              serverPort = port
              const req = http.request(`${protocol}://localhost:${port}/user`, res => {
                res.on('data', () => {})
              })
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
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0][0].service, `localhost:${port}`)
              })
              .then(done)
              .catch(done)

            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })
      })

      describe('with headers configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              headers: ['host', 'x-foo', 'x-bar:http.bar', 'x-baz:http.baz', 'X-Request-Id', 'set-cookie'],
            },
          }

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        it('should add tags for the configured headers', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.setHeader('x-foo', 'foo')
            res.setHeader('x-bar', 'bar')
            res.status(200).send()
          })

          appListener = server(app, port => {
            agent
              .assertSomeTraces(traces => {
                const meta = traces[0][0].meta

                assert.strictEqual(meta[`${HTTP_REQUEST_HEADERS}.host`], `localhost:${port}`)
                assert.strictEqual(meta[`${HTTP_REQUEST_HEADERS}.x-request-id`], 'request-id')
                assert.strictEqual(meta['http.baz'], 'baz')
                assert.strictEqual(meta[`${HTTP_RESPONSE_HEADERS}.x-foo`], 'foo')
                assert.strictEqual(meta['http.bar'], 'bar')
              })
              .then(done)
              .catch(done)

            const url = `${protocol}://localhost:${port}/user`
            const headers = { 'x-baz': 'baz', 'X-Request-Id': 'request-id' }
            const req = http.request(url, { headers }, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })

        it('should support adding request headers', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              const meta = traces[0][0].meta

              assert.strictEqual(meta[`${HTTP_REQUEST_HEADERS}.x-foo`], 'bar')
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req.setHeader('x-foo', 'bar')
            req.end()
          })
        })

        it('should support adding request headers when header set as an array', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              const meta = traces[0][0].meta

              assert.strictEqual(meta[`${HTTP_REQUEST_HEADERS}.x-foo`], 'bar1,bar2')
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.setHeader('x-foo', ['bar1', 'bar2'])
            req.end()
          })
        })

        it('should support adding response headers that arrive as an array', done => {
          const app = (req, res) => {
            res.setHeader('set-cookie', ['a=1', 'b=2'])
            res.end()
          }

          agent
            .assertSomeTraces(traces => {
              const meta = traces[0][0].meta

              assert.strictEqual(meta[`${HTTP_RESPONSE_HEADERS}.set-cookie`], 'a=1,b=2')
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => { })
            })

            req.end()
          })
        })
      })

      describe('with hooks configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              hooks: {
                request: (span, req, res) => {
                  span.setTag('resource.name', `${req.method} ${req._route}`)
                },
              },
            },
          }

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        it('should run the request hook before the span is finished', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0][0].resource, 'GET /user')
            })
            .then(done)
            .catch(done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req._route = '/user'

            req.end()
          })
        })
      })

      describe('with propagationBlocklist configuration', () => {
        let config

        beforeEach(() => {
          config = {
            server: false,
            client: {
              propagationBlocklist: [/\/users/],
            },
          }

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        it('should skip injecting if the url matches an item in the propagationBlacklist', done => {
          const app = express()

          app.get('/users', (req, res) => {
            try {
              assert.strictEqual(req.get('x-datadog-trace-id'), undefined)
              assert.strictEqual(req.get('x-datadog-parent-id'), undefined)

              res.status(200).send()

              done()
            } catch (e) {
              done(e)
            }
          })

          appListener = server(app, port => {
            const req = http.request({
              port,
              path: '/users',
            })

            req.end()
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

          return agent.load('http', config)
            .then(() => {
              http = require(pluginToBeLoaded)
              express = require('express')
            })
        })

        it('should skip recording if the url matches an item in the blocklist', done => {
          const app = express()

          app.get('/user', (req, res) => {
            res.status(200).send()
          })

          agent
            .assertNoTraces(() => {
              throw new Error('Blocklisted requests should not be recorded.')
            }, { timeoutMs: 100 })
            .then(done, done)

          appListener = server(app, port => {
            const req = http.request(`${protocol}://localhost:${port}/user`, res => {
              res.on('data', () => {})
            })

            req.end()
          })
        })
      })

      describe('with filter configuration', () => {
        describe('when filter is only applied to client', () => {
          beforeEach(() => {
            const config = {
              server: false,
              client: {
                filter: (url) => !url.includes('/health'),
              },
            }

            return agent.load('http', config)
              .then(() => {
                http = require(pluginToBeLoaded)
                express = require('express')
              })
          })

          it('should skip recording if the filter function returns false', done => {
            const app = express()

            app.get('/health', (req, res) => {
              res.status(200).send()
            })

            agent
              .assertNoTraces(() => {
                throw new Error('Filtered requests should not be recorded.')
              }, { timeoutMs: 100 })
              .then(done, done)

            appListener = server(app, port => {
              const req = http.request(`${protocol}://localhost:${port}/health`, res => {
                res.on('data', () => {})
              })
              req.end()
            })
          })
        })

        // This tests that multiple filters do not conflict
        describe('when both server and client apply a filter', () => {
          beforeEach(() => {
            const config = {
              server: {
                filter: (url) => !url.includes('/health'),
              },
              client: {
                filter: () => true,
              },
            }

            return agent.load('http', config)
              .then(() => {
                http = require(pluginToBeLoaded)
                express = require('express')
              })
          })

          it('should record only the client span', done => {
            const allSpans = []
            const app = express()

            app.get('/health', (req, res) => {
              res.status(200).send()
            })

            agent
              .assertSomeTraces(traces => {
                allSpans.push(...traces.flat())
                const clientSpans = allSpans.filter(span => span.meta['span.kind'] === 'client')
                const serverSpans = allSpans.filter(span => span.meta['span.kind'] === 'server')

                assert.strictEqual(clientSpans.length, 1)
                assert.strictEqual(serverSpans.length, 0)
              })
              .then(done)
              .catch(done)

            appListener = server(app, port => {
              const req = http.request(`${protocol}://localhost:${port}/health`, res => {
                res.on('data', () => {})
              })
              req.end()
            })
          })
        })
      })
    })
  })
})
