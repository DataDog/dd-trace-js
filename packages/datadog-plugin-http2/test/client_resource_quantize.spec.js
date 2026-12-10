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
       * @param {Parameters<typeof agent.assertFirstTraceSpan>[0]} [expectedSpan]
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
          const trace = expectedSpan && agent.assertFirstTraceSpan(expectedSpan)
          const stream = once(appListener, 'stream')
          const req = session.request(headers)
          const end = once(req, 'end')
          req.resume()
          req.end()
          const [, [, wireHeaders]] = await Promise.all([trace, stream, end])
          return wireHeaders
        } finally {
          session.destroy()
          appListener.close()
          appListener = null
        }
      }

      /**
       * @param {string} resource
       * @param {string} [rawResource]
       * @param {'http.url' | 'url.full'} [urlTag]
       * @param {string} [userinfo] credentials with the trailing @
       */
      function testAsteriskTarget (resource, rawResource = resource, urlTag = 'http.url', userinfo = '') {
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
              assert.strictEqual(span.resource, raw ? rawResource : resource)
              spanUrl = span.meta[urlTag]
            }, undefined, userinfo)

            assert.strictEqual(wireHeaders[':method'], 'OPTIONS')
            assert.strictEqual(wireHeaders[':path'], '*')
            const origin = `http://${wireHeaders[':authority']}`
            assert.strictEqual(filterUrl, raw ? `${origin}/` : `${origin}*`)
            const url = new URL(origin)
            if (userinfo) {
              url.username = 'REDACTED'
              url.password = 'REDACTED'
            }
            assert.strictEqual(spanUrl, url.href)
          })
        }
      }

      function testRawSingletonAccessor () {
        it('lets Node read a path stored in a raw singleton array', async function () {
          if (!supportsRawHeaders) this.skip()

          const paths = ['/users/123']
          let path = '/users/123'
          Object.defineProperty(paths, 0, {
            get () {
              const current = path
              path = '/other/456'
              return current
            },
          })

          const headers = await traceRequest([':path', paths])
          assert.strictEqual(headers[':path'], '/users/123')
        })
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

        testAsteriskTarget('OPTIONS', 'GET')
        testRawSingletonAccessor()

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
          const headers = await traceRequest({ ':method': ['POST'], ':path': ['/users/123?view=compact'] }, span => {
            assert.strictEqual(span.resource, 'POST /users/*')
            assert.match(span.meta['http.url'], /^http:\/\/localhost:\d+\/users\/123$/)
          })
          assert.strictEqual(headers[':method'], 'POST')
          assert.strictEqual(headers[':path'], '/users/123?view=compact')
        })

        testAsteriskTarget('OPTIONS *')
        testRawSingletonAccessor()

        it('uses the default method and path with empty headers', async () => {
          const headers = await traceRequest({}, { resource: 'GET /' })
          assert.strictEqual(headers[':method'], 'GET')
          assert.strictEqual(headers[':path'], '/')
        })

        it('injects trace context with an empty authorization header', async () => {
          const headers = await traceRequest({ authorization: '' }, { resource: 'GET /' })
          assert.strictEqual(headers.authorization, '')
          assert.ok(headers['x-datadog-trace-id'])
        })

        it('lets Node coerce an object-valued method', async () => {
          let method = 'GET'
          const requestMethod = {
            toString () {
              const current = method
              method = 'POST'
              return current
            },
          }
          const headers = await traceRequest({ ':method': requestMethod, ':path': '/users/123' })
          assert.strictEqual(headers[':method'], 'GET')
        })

        for (const raw of [false, true]) {
          const shape = raw ? 'raw' : 'object'
          it(`uses a Buffer path in ${shape} headers`, async function () {
            if (raw && !supportsRawHeaders) this.skip()

            const path = Buffer.from('/users/123?view=compact')
            const requestHeaders = raw ? [':path', path] : { ':path': path }
            const headers = await traceRequest(requestHeaders, { resource: 'GET /users/*' })
            assert.strictEqual(headers[':path'], '/users/123?view=compact')
          })
        }

        it('uses the bare method for a Buffer with custom string conversion', async () => {
          const path = Buffer.from('/other/456')
          path.toString = () => '/users/123'
          const headers = await traceRequest({ ':path': path }, { resource: 'GET' })
          assert.strictEqual(headers[':path'], '/users/123')
        })

        it('lets Node stringify a Buffer with an overridden prototype method', async () => {
          const path = Buffer.from('/users/123')
          const toString = Buffer.prototype.toString
          let wirePath = '/users/123'
          Buffer.prototype.toString = function () {
            if (this !== path) {
              return Reflect.apply(toString, this, arguments)
            }
            const current = wirePath
            wirePath = '/other/456'
            return current
          }

          try {
            const headers = await traceRequest({ ':path': path }, { resource: 'GET' })
            assert.strictEqual(headers[':path'], '/users/123')
          } finally {
            Buffer.prototype.toString = toString
          }
        })

        it('uses Node defaults for inherited and nonenumerable pseudo-headers', async () => {
          const requestHeaders = Object.create({ ':path': '/users/123' })
          Object.defineProperty(requestHeaders, ':method', { value: 'POST' })
          const headers = await traceRequest(requestHeaders, { resource: 'GET /' })
          assert.strictEqual(headers[':path'], '/')
          assert.strictEqual(headers[':method'], 'GET')
        })

        it('uses the observed method for a proxied path', async () => {
          const path = new Proxy(['/users/123'], {})
          const headers = await traceRequest({ ':method': ['POST'], ':path': path }, { resource: 'POST' })
          assert.strictEqual(headers[':path'], '/users/123')
          assert.strictEqual(headers[':method'], 'POST')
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
            let filterUrl
            agent.reload('http2', {
              server: false,
              filter (url) {
                filterUrl = url
                return true
              },
            })
            const headers = await traceRequest(
              [':Method', 'POST', ':Path', '/users/123?view=compact', 'x-request', 'test'],
              span => {
                assert.strictEqual(span.resource, 'POST /users/*')
                assert.match(span.meta['http.url'], /^http:\/\/localhost:\d+\/users\/123$/)
              }
            )
            assert.strictEqual(headers[':method'], 'POST')
            assert.strictEqual(headers[':path'], '/users/123?view=compact')
            assert.strictEqual(headers['x-request'], 'test')
            assert.strictEqual(filterUrl, `http://${headers[':authority']}/`)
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

          it('uses the default path when Node coerces a Buffer protocol header', async () => {
            const headers = await traceRequest(
              [':method', 'CONNECT', ':protocol', Buffer.from('websocket')],
              { resource: 'CONNECT /' },
              { settings: { enableConnectProtocol: true } }
            )
            assert.strictEqual(headers[':path'], '/')
            assert.strictEqual(headers[':protocol'], 'websocket')
          })

          it('uses the bare method when the raw path slot is an accessor', async () => {
            function rawHeaders () {
              const headers = [':method', 'POST', ':path', '/users/123']
              let pathNumber = 1
              Object.defineProperty(headers, 3, { get: () => `/users/${pathNumber++}` })
              return headers
            }

            agent.reload('http2', { enabled: false })
            const nativeHeaders = await traceRequest(rawHeaders())

            agent.reload('http2', { server: false })
            const headers = await traceRequest(rawHeaders(), { resource: 'POST' })
            assert.strictEqual(headers[':path'], nativeHeaders[':path'])
            assert.strictEqual(headers[':method'], 'POST')
          })

          it('uses the bare method when the raw header name is an accessor', async () => {
            const requestHeaders = [':path', '/users/123']
            Object.defineProperty(requestHeaders, 0, { get: () => ':path' })
            const headers = await traceRequest(requestHeaders, { resource: 'GET' })
            assert.strictEqual(headers[':path'], '/users/123')
          })

          it('uses the default path when a raw path value is missing', async () => {
            const requestHeaders = [':method', 'POST', ':path']
            requestHeaders.length = 4
            const headers = await traceRequest(requestHeaders, { resource: 'POST /' })
            assert.strictEqual(headers[':path'], '/')
            assert.strictEqual(headers[':method'], 'POST')
          })

          it('uses the observed method when a raw path value is inherited', async () => {
            const requestHeaders = [':method', 'POST', ':path']
            requestHeaders.length = 4
            Object.setPrototypeOf(requestHeaders, Object.create(Array.prototype, { 3: { value: '/users/123' } }))
            const headers = await traceRequest(requestHeaders, { resource: 'POST' })
            assert.strictEqual(headers[':path'], '/users/123')
            assert.strictEqual(headers[':method'], 'POST')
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

        testAsteriskTarget('OPTIONS', 'GET', 'url.full')
        testAsteriskTarget('OPTIONS', 'GET', 'url.full', 'user:secret@')
        testRawSingletonAccessor()
      })
    })
  })
})
