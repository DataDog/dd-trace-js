'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const { afterEach, before, beforeEach, describe, it } = require('mocha')
const { satisfies } = require('semver')

const agent = require('../../dd-trace/test/plugins/agent')

/** @import { OutgoingHttpHeader } from 'node:http' */

describe('Plugin', () => {
  describe('http2/client', () => {
    describe('resource name quantization', () => {
      let http2
      let appListener

      function server (listener, options) {
        const server = require('http2').createServer(options)
        server.on('stream', stream => {
          stream.respond({ ':status': 200 })
          stream.end()
        })
        server.listen(0, 'localhost', () => {
          listener((/** @type {import('net').AddressInfo} */ (server.address())).port)
        })
        return server
      }

      function request (port, path, headers) {
        const client = http2.connect(`http://localhost:${port}`)
        const req = client.request({ ':path': path, ...headers })
        req.on('response', () => {
          req.resume()
          req.on('end', () => client.close())
        })
        req.end()
        return client
      }

      /**
       * @param {import('node:http2').OutgoingHttpHeaders | (OutgoingHttpHeader | undefined)[]} headers
       * @param {string} resource
       * @param {import('node:http2').ServerOptions} [options]
       */
      async function traceRequest (headers, resource, options) {
        const port = await new Promise(resolve => {
          appListener = server(resolve, options)
        })
        const session = http2.connect(`http://localhost:${port}`)
        try {
          await once(session, 'remoteSettings')
          const trace = agent.assertFirstTraceSpan({ resource })
          const stream = once(appListener, 'stream')
          const req = session.request(headers)
          const end = once(req, 'end')
          req.resume()
          req.end()
          const [, [, wireHeaders]] = await Promise.all([trace, stream, end])
          return wireHeaders
        } finally {
          session.destroy()
        }
      }

      beforeEach(() => {
        appListener = null
      })

      afterEach(() => {
        if (appListener) {
          appListener.close()
        }
        return agent.close()
      })

      describe('when disabled', () => {
        beforeEach(() => {
          return agent.load('http2', { server: false }).then(() => {
            http2 = require('http2')
          })
        })

        it('uses the bare method as the resource name', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET' }).then(done).catch(done)

            request(port, '/users/123').on('error', done)
          })
        })

        it('uses the bare method for a classic CONNECT request', async () => {
          const headers = await traceRequest({ ':method': 'CONNECT', ':authority': 'example.test:443' }, 'CONNECT')
          assert.strictEqual(headers[':path'], undefined)
          assert.strictEqual(headers[':method'], 'CONNECT')
        })
      })

      describe('when enabled', () => {
        beforeEach(() => {
          process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'
          return agent.load('http2', { server: false }).then(() => {
            http2 = require('http2')
          })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
        })

        it('appends the quantized path to the method', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET /users/*' }).then(done).catch(done)

            request(port, '/users/123').on('error', done)
          })
        })

        it('keeps the asterisk in server-wide OPTIONS', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'OPTIONS *' }).then(done).catch(done)

            request(port, '*', { ':method': 'OPTIONS' }).on('error', done)
          })
        })

        it('uses the method alone for a classic CONNECT request', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'CONNECT' }).then(done).catch(done)

            request(port, undefined, { ':method': 'CONNECT', ':authority': 'example.test:443' }).on('error', done)
          })
        })

        it('uses the default path for an extended CONNECT request', async () => {
          const headers = await traceRequest(
            { ':method': 'CONNECT', ':protocol': 'websocket' },
            'CONNECT /',
            { settings: { enableConnectProtocol: true } }
          )
          assert.strictEqual(headers[':path'], '/')
        })

        describe('with raw headers', () => {
          before(function () {
            // Node.js added request header arrays in v22.17.0 and v24.0.0.
            if (satisfies(process.versions.node, '<22.17.0 || 23.x')) this.skip()
          })

          it('uses the method and path from raw headers', async () => {
            const headers = await traceRequest(
              [':Method', 'POST', ':Path', '/users/123?view=compact', 'x-request', 'test'],
              'POST /users/*'
            )
            assert.strictEqual(headers[':method'], 'POST')
            assert.strictEqual(headers[':path'], '/users/123?view=compact')
            assert.strictEqual(headers['x-request'], 'test')
          })

          it('uses singleton arrays in raw pseudo-headers', async () => {
            const headers = await traceRequest([':method', ['POST'], ':path', ['/users/123']], 'POST /users/*')
            assert.strictEqual(headers[':method'], 'POST')
            assert.strictEqual(headers[':path'], '/users/123')
          })

          it('keeps classic CONNECT pathless with raw headers', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':authority', 'example.test:443', ':path', undefined],
              'CONNECT'
            )
            assert.strictEqual(headers[':path'], undefined)
            assert.strictEqual(headers[':method'], 'CONNECT')
          })

          it('uses the default path for extended CONNECT with raw headers', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':protocol', ['websocket']],
              'CONNECT /',
              { settings: { enableConnectProtocol: true } }
            )
            assert.strictEqual(headers[':path'], '/')
            assert.strictEqual(headers[':protocol'], 'websocket')
          })

          it('uses the default path for a numeric protocol header', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':protocol', 1],
              'CONNECT /',
              { settings: { enableConnectProtocol: true } }
            )
            assert.strictEqual(headers[':path'], '/')
            assert.strictEqual(headers[':protocol'], '1')
          })
        })

        it('keeps the query string out of the resource name', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET /users/*' }).then(done).catch(done)

            request(port, '/users/123?token=secret').on('error', done)
          })
        })
      })

      // OTel span naming takes precedence, matching dd-trace-go.
      describe('when OTel semantics are also enabled', () => {
        beforeEach(() => {
          process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'
          process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
          return agent.load('http2', { server: false }).then(() => {
            http2 = require('http2')
          })
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
          delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
        })

        it('uses the OTel resource name without the path', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET' }).then(done).catch(done)

            request(port, '/users/123').on('error', done)
          })
        })
      })
    })
  })
})
