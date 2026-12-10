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

      /**
       * @param {boolean} quantize
       * @param {boolean} [otel]
       */
      async function loadPlugin (quantize, otel = false) {
        process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = String(quantize)
        process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = String(otel)
        await agent.load('http2', { server: false })
        http2 = require('http2')
      }

      /**
       * @param {import('node:http2').OutgoingHttpHeaders | (OutgoingHttpHeader | undefined)[]} headers
       * @param {Parameters<typeof agent.assertFirstTraceSpan>[0]} [expectedSpan]
       * @param {import('node:http2').ServerOptions} [options]
       * @param {string} [userinfo]
       */
      async function traceRequest (headers, expectedSpan, options, userinfo = '') {
        const server = http2.createServer(options)
        server.on('stream', stream => {
          stream.respond({ ':status': 200 })
          stream.end()
        })
        server.listen(0, 'localhost')
        await once(server, 'listening')
        const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
        const session = http2.connect(`http://${userinfo}localhost:${port}`)
        try {
          await once(session, 'remoteSettings')
          const trace = expectedSpan && agent.assertFirstTraceSpan(expectedSpan)
          const stream = once(server, 'stream')
          const request = session.request(headers)
          const end = once(request, 'end')
          request.resume()
          request.end()
          const [, [, wireHeaders]] = await Promise.all([trace, stream, end])
          return wireHeaders
        } finally {
          session.destroy()
          server.close()
        }
      }

      afterEach(() => {
        delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
        delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
        return agent.close()
      })

      for (const { mode, quantize, otel, objectResource, rawResource } of [
        { mode: 'disabled', quantize: false, otel: false, objectResource: 'OPTIONS', rawResource: 'GET' },
        { mode: 'enabled', quantize: true, otel: false, objectResource: 'OPTIONS *', rawResource: 'OPTIONS *' },
        { mode: 'OTel', quantize: true, otel: true, objectResource: 'OPTIONS', rawResource: 'GET' },
      ]) {
        for (const raw of [false, true]) {
          it(`preserves the OPTIONS * filter input with ${raw ? 'raw' : 'object'} headers in ${mode} mode`,
            async function () {
              if (raw && !supportsRawHeaders) this.skip()
              await loadPlugin(quantize, otel)
              let filterUrl
              agent.reload('http2', {
                server: false,
                filter (url) {
                  filterUrl = url
                  return true
                },
              })

              let spanUrl
              const requestHeaders = raw ? [':method', 'OPTIONS', ':path', '*'] : { ':method': 'OPTIONS', ':path': '*' }
              const wire = await traceRequest(requestHeaders, span => {
                assert.strictEqual(span.resource, raw ? rawResource : objectResource)
                spanUrl = span.meta[otel ? 'url.full' : 'http.url']
              }, undefined, otel ? 'user:secret@' : '')
              assert.strictEqual(wire[':method'], 'OPTIONS')
              assert.strictEqual(wire[':path'], '*')
              const origin = `http://${wire[':authority']}`
              assert.strictEqual(filterUrl, raw ? `${origin}/` : `${origin}*`)
              assert.strictEqual(spanUrl, otel ? origin.replace('://', '://REDACTED:REDACTED@') + '/' : `${origin}/`)
            })
        }
      }

      describe('with quantization enabled', () => {
        beforeEach(() => loadPlugin(true))

        for (const method of [undefined, 123]) {
          const expectedMethod = String(method ?? 'GET')
          it(`quantizes the path and omits the query for ${expectedMethod}`, async () => {
            const headers = await traceRequest({ ':method': method, ':path': '/users/123?token=secret' }, {
              resource: `${expectedMethod} /users/*`,
            })
            assert.strictEqual(headers[':method'], expectedMethod)
            assert.strictEqual(headers[':path'], '/users/123?token=secret')
          })
        }

        it('uses string singleton pseudo-headers', async () => {
          const headers = await traceRequest({ ':method': ['POST'], ':path': ['/users/123'] }, {
            resource: 'POST /users/*',
          })
          assert.strictEqual(headers[':method'], 'POST')
          assert.strictEqual(headers[':path'], '/users/123')
        })

        it('uses Node defaults and injects context with an empty authorization header', async () => {
          const headers = await traceRequest({ authorization: '' }, { resource: 'GET /' })
          assert.strictEqual(headers[':method'], 'GET')
          assert.strictEqual(headers[':path'], '/')
          assert.strictEqual(headers.authorization, '')
          assert.ok(headers['x-datadog-trace-id'])
        })

        it('uses the bare method for a classic CONNECT', async () => {
          const headers = await traceRequest({ ':method': 'CONNECT', ':authority': 'example.test:443' }, {
            resource: 'CONNECT',
          })
          assert.strictEqual(headers[':method'], 'CONNECT')
          assert.strictEqual(headers[':path'], undefined)
        })

        for (const path of [undefined, '/socket/123']) {
          it(`uses the ${path === undefined ? 'method' : 'supplied path'} for an extended CONNECT`, async () => {
            const headers = await traceRequest({ ':method': 'CONNECT', ':protocol': 'websocket', ':path': path }, {
              resource: path === undefined ? 'CONNECT' : 'CONNECT /socket/*',
            }, { settings: { enableConnectProtocol: true } })
            assert.strictEqual(headers[':protocol'], 'websocket')
            assert.strictEqual(headers[':path'], path ?? '/')
          })
        }

        it('leaves conversion of an object-valued method to Node', async () => {
          let method = 'GET'
          const requestMethod = {
            toString () {
              const value = method
              method = 'POST'
              return value
            },
          }
          const headers = await traceRequest({ ':method': requestMethod, ':path': '/users/123' }, { resource: 'GET' })
          assert.strictEqual(headers[':method'], 'GET')
        })

        it('uses the method alone and skips propagation for an opaque signed target', async () => {
          const path = '/users/123?X-Amz-Signature=abc123'
          const headers = await traceRequest({ ':path': Buffer.from(path) }, { resource: 'GET' })
          assert.strictEqual(headers[':path'], path)
          assert.strictEqual(headers['x-datadog-trace-id'], undefined)
        })

        it('uses Node defaults for inherited and nonenumerable pseudo-headers', async () => {
          const requestHeaders = Object.create({ ':path': '/users/123' })
          Object.defineProperty(requestHeaders, ':method', { value: 'POST' })
          const headers = await traceRequest(requestHeaders, { resource: 'GET /' })
          assert.strictEqual(headers[':method'], 'GET')
          assert.strictEqual(headers[':path'], '/')
        })

        describe('with raw headers', () => {
          before(function () {
            if (!supportsRawHeaders) this.skip()
          })

          it('uses raw pseudo-headers for the resource', async () => {
            const headers = await traceRequest(
              [':Method', 'POST', ':Path', '/users/123?view=compact', 'x-request', 'test'],
              { resource: 'POST /users/*' }
            )
            assert.strictEqual(headers[':method'], 'POST')
            assert.strictEqual(headers[':path'], '/users/123?view=compact')
            assert.strictEqual(headers['x-request'], 'test')
          })

          for (const singleton of [false, true]) {
            it(`leaves reading a ${singleton ? 'singleton' : 'raw'} path accessor to Node`, async () => {
              function rawHeaders () {
                const paths = ['/users/123']
                const headers = [':method', 'POST', ':path', singleton ? paths : paths[0]]
                let pathNumber = 1
                Object.defineProperty(singleton ? paths : headers, singleton ? 0 : 3, {
                  get: () => `/users/${pathNumber++}`,
                })
                return headers
              }

              agent.reload('http2', { enabled: false })
              const nativeHeaders = await traceRequest(rawHeaders())

              agent.reload('http2', { server: false })
              const headers = await traceRequest(rawHeaders(), { resource: 'POST' })
              assert.strictEqual(headers[':path'], nativeHeaders[':path'])
            })
          }

          it('uses the fallback when a raw header name is an accessor', async () => {
            const requestHeaders = [':path', '/users/123']
            Object.defineProperty(requestHeaders, 0, { get: () => ':path' })
            const headers = await traceRequest(requestHeaders, { resource: 'GET' })
            assert.strictEqual(headers[':path'], '/users/123')
          })

          it('uses the method alone when the raw path slot is absent', async () => {
            const requestHeaders = [':method', 'POST', ':path']
            requestHeaders.length = 4
            const headers = await traceRequest(requestHeaders, { resource: 'POST' })
            assert.strictEqual(headers[':path'], '/')
          })
        })
      })
    })
  })
})
