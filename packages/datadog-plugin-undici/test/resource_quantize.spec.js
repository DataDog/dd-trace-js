'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { createServer } = require('node:net')

const { afterEach, beforeEach, describe, it } = require('mocha')

const satisfies = require('../../../vendor/dist/semifies')
const { NODE_MAJOR } = require('../../../version')
const agent = require('../../dd-trace/test/plugins/agent')
const { withVersions } = require('../../dd-trace/test/setup/mocha')

describe('Plugin', () => {
  let express
  let fetch
  let appListener

  describe('undici-fetch', () => {
    withVersions('undici', 'undici', NODE_MAJOR < 20 ? '<7.11.0' : '*', (version, moduleName, resolvedVersion) => {
      describe('resource name quantization', () => {
        function server (app, listener) {
          const server = require('http').createServer(app)
          server.listen(0, 'localhost', () => {
            listener?.((/** @type {import('net').AddressInfo} */ (server.address())).port)
          })
          return server
        }

        function app () {
          const app = express()
          app.get('/users/:id', (req, res) => {
            res.status(200).send()
          })
          return app
        }

        beforeEach(() => {
          appListener = null
        })

        afterEach(() => {
          if (appListener) {
            appListener.close()
          }
          express = null
          return agent.close()
        })

        describe('when disabled', () => {
          beforeEach(() => {
            return agent.load('undici', { service: 'test' }).then(() => {
              express = require('express')
              fetch = require(`../../../versions/undici@${version}`, {}).get()
            })
          })

          it('uses the bare method as the resource name', done => {
            appListener = server(app(), port => {
              agent.assertFirstTraceSpan({ resource: 'GET' }).then(done).catch(done)

              fetch.fetch(`http://localhost:${port}/users/123`, { method: 'GET' })
            })
          })
        })

        describe('when enabled', () => {
          beforeEach(() => {
            process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'
            return agent.load('undici', { service: 'test' }).then(() => {
              express = require('express')
              fetch = require(`../../../versions/undici@${version}`, {}).get()
            })
          })

          afterEach(() => {
            delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
          })

          it('appends the quantized path to the method', done => {
            appListener = server(app(), port => {
              agent.assertFirstTraceSpan({ resource: 'GET /users/*' }).then(done).catch(done)

              fetch.fetch(`http://localhost:${port}/users/123`, { method: 'GET' })
            })
          })

          it('quantizes the destination path of an absolute-form request target', async function () {
            if (!satisfies(resolvedVersion, '>=4.7.0')) {
              this.skip()
              return
            }

            const port = await new Promise(resolve => {
              appListener = server((req, res) => res.end(), resolve)
            })
            const client = new fetch.Client(`http://localhost:${port}`)

            async function sendRequest () {
              const { body } = await client.request({ method: 'GET', path: 'http://example.test/users/123?view=full' })
              await body.text()
            }

            try {
              await Promise.all([
                agent.assertFirstTraceSpan({ resource: 'GET /users/*' }),
                sendRequest(),
              ])
            } finally {
              await client.close()
            }
          })

          it('quantizes an absolute-form target for the lowercase connect method', async function () {
            if (!satisfies(resolvedVersion, '>=4.7.0')) {
              this.skip()
              return
            }

            let requestHead = ''
            appListener = createServer(socket => {
              socket.setEncoding('latin1')
              socket.on('data', function readHead (chunk) {
                requestHead += chunk
                if (requestHead.includes('\r\n\r\n')) {
                  socket.off('data', readHead)
                  socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                }
              })
            })
            appListener.listen(0, 'localhost')
            await once(appListener, 'listening')

            const { port } = /** @type {import('node:net').AddressInfo} */ (appListener.address())
            const client = new fetch.Client(`http://localhost:${port}`)
            const path = 'http://example.test/users/123?view=full'
            try {
              const [response] = await Promise.all([
                client.request({ method: 'connect', path }),
                agent.assertFirstTraceSpan({ resource: 'CONNECT /users/*' }),
              ])
              await response.body.text()
              assert.strictEqual(response.statusCode, 200)
              assert.strictEqual(requestHead.split('\r\n', 1)[0], `connect ${path} HTTP/1.1`)
            } finally {
              await client.close()
            }
          })

          it('keeps the query string out of the resource name', done => {
            appListener = server(app(), port => {
              agent.assertFirstTraceSpan({ resource: 'GET /users/*' }).then(done).catch(done)

              fetch.fetch(`http://localhost:${port}/users/123?token=secret`, { method: 'GET' })
            })
          })

          it('uses the method alone for a classic CONNECT request', async function () {
            // Undici 5.6.0 first accepts authority-form CONNECT targets.
            if (!satisfies(resolvedVersion, '>=5.6.0')) {
              this.skip()
              return
            }

            appListener = require('http').createServer()
            appListener.on('connect', (req, socket) => {
              socket.end('HTTP/1.1 200 Connection Established\r\n\r\n')
            })
            appListener.listen(0, 'localhost')
            await once(appListener, 'listening')

            const port = (/** @type {import('net').AddressInfo} */ (appListener.address())).port
            const client = new fetch.Client(`http://localhost:${port}`)
            try {
              const trace = agent.assertFirstTraceSpan({ resource: 'CONNECT' })
              const connection = client.connect({ path: 'example.test:443' }).then(({ socket }) => socket.destroy())
              await Promise.all([trace, connection])
            } finally {
              await client.close()
            }
          })

          /**
           * @param {string} resource
           * @param {(client: import('undici').Client, origin: string) =>
           *   Promise<Pick<import('undici').Dispatcher.ConnectData, 'socket'>>} connect
           * @param {import('node:http2').Settings} [settings]
           */
          async function traceHttp2Connect (resource, connect, settings) {
            const key = readFileSync(require.resolve('../../datadog-plugin-http2/test/ssl/test.key'))
            const cert = readFileSync(require.resolve('../../datadog-plugin-http2/test/ssl/test.crt'))
            appListener = require('node:http2').createSecureServer({ key, cert, settings })
            appListener.on('stream', stream => {
              stream.respond({ ':status': 200 })
              stream.end()
            })
            appListener.listen(0, 'localhost')
            await once(appListener, 'listening')

            const port = (/** @type {import('net').AddressInfo} */ (appListener.address())).port
            const origin = `https://localhost:${port}`
            const client = new fetch.Client(origin, { allowH2: true, connect: { rejectUnauthorized: false } })
            try {
              const trace = agent.assertFirstTraceSpan({ resource })
              const wire = once(appListener, 'stream')
              const [, [, headers]] = await Promise.all([trace, wire, closeConnection()])
              return headers
            } finally {
              await client.close()
            }

            async function closeConnection () {
              const { socket } = await connect(client, origin)
              const closed = once(socket, 'close')
              socket.resume()
              socket.end()
              await closed
            }
          }

          it('uses the method alone when Undici supplies a default path for HTTP/2 CONNECT', async function () {
            // Undici 5.26.0 stopped sending :path for HTTP/2 CONNECT.
            if (!satisfies(resolvedVersion, '>=5.26.0')) {
              this.skip()
              return
            }

            const headers = await traceHttp2Connect('CONNECT',
              (client, origin) => fetch.connect(origin, { dispatcher: client }))
            assert.strictEqual(headers[':method'], 'CONNECT')
            assert.strictEqual(headers[':path'], undefined)
            assert.strictEqual(headers[':protocol'], undefined)
          })

          for (const method of [undefined, 'CONNECT']) {
            const resourceMethod = method ?? 'GET'
            it(`keeps the path for an HTTP/2 WebSocket upgrade with the ${resourceMethod} method`, async function () {
              // Undici 7.17.0 added WebSocket upgrades over HTTP/2.
              if (!satisfies(resolvedVersion, '>=7.17.0')) {
                this.skip()
                return
              }

              const path = '/users/123?view=full'
              const headers = await traceHttp2Connect(`${resourceMethod} /users/*`,
                client => client.upgrade({ method, path, protocol: 'websocket' }),
                { enableConnectProtocol: true })
              assert.strictEqual(headers[':method'], 'CONNECT')
              assert.strictEqual(headers[':path'], path)
              assert.strictEqual(headers[':protocol'], 'websocket')
            })
          }
        })

        // OTel span naming takes precedence, matching dd-trace-go.
        describe('when OTel semantics are also enabled', () => {
          beforeEach(() => {
            process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'
            process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
            return agent.load('undici', { service: 'test' }).then(() => {
              express = require('express')
              fetch = require(`../../../versions/undici@${version}`, {}).get()
            })
          })

          afterEach(() => {
            delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
            delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
          })

          it('uses the OTel resource name without the path', done => {
            appListener = server(app(), port => {
              agent.assertFirstTraceSpan({ resource: 'GET' }).then(done).catch(done)

              fetch.fetch(`http://localhost:${port}/users/123`, { method: 'GET' })
            })
          })
        })
      })
    })
  })
})
