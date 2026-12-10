'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const { afterEach, before, beforeEach, describe, it } = require('mocha')
const { satisfies } = require('semver')

const agent = require('../../dd-trace/test/plugins/agent')

/** @import { OutgoingHttpHeader } from 'node:http' */

// Node.js added request header arrays in v22.17.0 and v24.0.0.
const supportsRawHeaders = !satisfies(process.versions.node, '<22.17.0 || 23.x')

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
       * @param {Parameters<typeof agent.assertFirstTraceSpan>[0]} expectedSpan
       * @param {import('node:http2').ServerOptions} [options]
       * @param {string} [userinfo] credentials with the trailing @
       */
      async function traceRequest (headers, expectedSpan, options, userinfo = '') {
        const port = await new Promise(resolve => {
          appListener = server(resolve, options)
        })
        const session = http2.connect(`http://${userinfo}localhost:${port}`)
        try {
          await once(session, 'remoteSettings')
          const trace = agent.assertFirstTraceSpan(expectedSpan)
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

      /**
       * @param {string} resource
       * @param {'http.url' | 'url.full'} [urlTag]
       * @param {string} [userinfo] credentials with the trailing @
       */
      function testAsteriskTarget (resource, urlTag = 'http.url', userinfo = '') {
        const suffix = userinfo ? ' and userinfo' : ''
        for (const raw of [false, true]) {
          const shape = raw ? 'raw' : 'object'
          it(`uses the origin URL for server-wide OPTIONS with ${shape} headers${suffix}`, async function () {
            if (raw && !supportsRawHeaders) {
              this.skip()
            }

            let filterUrl
            agent.reload('http2', {
              server: false,
              filter (url) {
                filterUrl = url
                return true
              },
            })

            const headers = raw ? [':method', 'OPTIONS', ':path', '*'] : { ':method': 'OPTIONS', ':path': '*' }
            let spanUrl
            const wireHeaders = await traceRequest(headers, span => {
              assert.strictEqual(span.resource, resource)
              spanUrl = span.meta[urlTag]
            }, undefined, userinfo)

            assert.strictEqual(wireHeaders[':method'], 'OPTIONS')
            assert.strictEqual(wireHeaders[':path'], '*')
            const url = new URL(filterUrl)
            assert.strictEqual(url.pathname, '/')
            assert.strictEqual(url.username, '')
            assert.strictEqual(url.password, '')
            if (userinfo) {
              url.username = 'REDACTED'
              url.password = 'REDACTED'
            }
            assert.strictEqual(spanUrl, url.href)
          })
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

        testAsteriskTarget('OPTIONS')

        it('uses the bare method for a classic CONNECT request', async () => {
          const headers = await traceRequest(
            { ':method': 'CONNECT', ':authority': 'example.test:443' },
            { resource: 'CONNECT' }
          )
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

        it('uses the path from a singleton array in object headers', async () => {
          const headers = await traceRequest({ ':method': 'POST', ':path': ['/users/123?view=compact'] }, span => {
            assert.strictEqual(span.resource, 'POST /users/*')
            assert.match(span.meta['http.url'], /^http:\/\/localhost:\d+\/users\/123$/)
          })
          assert.strictEqual(headers[':path'], '/users/123?view=compact')
        })

        testAsteriskTarget('OPTIONS *')

        it('uses the method alone for a classic CONNECT request', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'CONNECT' }).then(done).catch(done)

            request(port, undefined, { ':method': 'CONNECT', ':authority': 'example.test:443' }).on('error', done)
          })
        })

        it('uses the default path for an extended CONNECT request', async () => {
          const headers = await traceRequest(
            { ':method': 'CONNECT', ':protocol': 'websocket' },
            { resource: 'CONNECT /' },
            { settings: { enableConnectProtocol: true } }
          )
          assert.strictEqual(headers[':path'], '/')
        })

        describe('with raw headers', () => {
          before(function () {
            if (!supportsRawHeaders) this.skip()
          })

          it('uses the method and path from raw headers', async () => {
            const headers = await traceRequest(
              [':Method', 'POST', ':Path', '/users/123?view=compact', 'x-request', 'test'],
              { resource: 'POST /users/*' }
            )
            assert.strictEqual(headers[':method'], 'POST')
            assert.strictEqual(headers[':path'], '/users/123?view=compact')
            assert.strictEqual(headers['x-request'], 'test')
          })

          it('uses singleton arrays in raw pseudo-headers', async () => {
            const headers = await traceRequest(
              [':method', ['POST'], ':path', ['/users/123']],
              { resource: 'POST /users/*' }
            )
            assert.strictEqual(headers[':method'], 'POST')
            assert.strictEqual(headers[':path'], '/users/123')
          })

          it('keeps classic CONNECT pathless with raw headers', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':authority', 'example.test:443', ':path', undefined],
              { resource: 'CONNECT' }
            )
            assert.strictEqual(headers[':path'], undefined)
            assert.strictEqual(headers[':method'], 'CONNECT')
          })

          it('uses the default path for extended CONNECT with raw headers', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':protocol', ['websocket']],
              { resource: 'CONNECT /' },
              { settings: { enableConnectProtocol: true } }
            )
            assert.strictEqual(headers[':path'], '/')
            assert.strictEqual(headers[':protocol'], 'websocket')
          })

          it('uses the default path for a numeric protocol header', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':protocol', 1],
              { resource: 'CONNECT /' },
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

        testAsteriskTarget('OPTIONS', 'url.full')
        testAsteriskTarget('OPTIONS', 'url.full', 'user:secret@')
      })
    })
  })
})
