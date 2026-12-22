'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const { describe, it, beforeEach, afterEach } = require('mocha')

const agent = require('../../dd-trace/test/plugins/agent')

describe('Plugin', () => {
  describe('http/client', () => {
    describe('resource name quantization', () => {
      let http
      let appListener

      function server (listener) {
        const server = require('http').createServer((req, res) => {
          res.writeHead(200)
          res.end()
        })
        server.listen(0, 'localhost', () => {
          listener((/** @type {import('net').AddressInfo} */ (server.address())).port)
        })
        return server
      }

      afterEach(async () => {
        if (appListener) {
          appListener.close()
          appListener = null
        }
        await agent.close()
      })

      describe('when disabled', () => {
        beforeEach(async () => {
          await agent.load('http', { server: false })
          http = require('http')
        })

        it('uses the bare method as the resource name', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET' }).then(done).catch(done)

            http.get(`http://localhost:${port}/users/123`, res => res.resume())
          })
        })

        // Node sends `String(path)` for a non-string path, such as an array from a repeated query parameter.
        it('strips the query from a non-string path in http.url', async () => {
          const port = await new Promise(resolve => {
            appListener = server(resolve)
          })
          const trace = agent.assertFirstTraceSpan(span => {
            assert.strictEqual(span.resource, 'GET')
            assert.strictEqual(span.meta['http.url'], `http://localhost:${port}/users/123`)
          })
          const path = ['/users/123?token=secret']
          const request = http.get({ hostname: 'localhost', port, path }, res => res.resume())

          await Promise.all([trace, once(request, 'response')])
        })
      })

      describe('when enabled', () => {
        beforeEach(async () => {
          process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'
          await agent.load('http', { server: false })
          http = require('http')
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
        })

        it('appends the quantized path to the method', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET /users/*' }).then(done).catch(done)

            http.get(`http://localhost:${port}/users/123`, res => res.resume())
          })
        })

        it('keeps server-wide OPTIONS distinct from a quantized path', async () => {
          const port = await new Promise(resolve => {
            appListener = server(resolve)
          })

          for (const [path, resource] of [['*', 'OPTIONS *'], ['/123', 'OPTIONS /*']]) {
            const trace = agent.assertFirstTraceSpan({ resource })
            const request = http.request({ hostname: 'localhost', port, method: 'OPTIONS', path }, res => res.resume())
            request.end()
            await Promise.all([trace, once(request, 'response')])
          }
        })

        it('quantizes the destination path of an absolute-form request target', async () => {
          const port = await new Promise(resolve => {
            appListener = server(resolve)
          })
          const trace = agent.assertFirstTraceSpan({ resource: 'GET /users/*' })
          const request = http.get({
            hostname: 'localhost',
            port,
            path: 'http://example.test/users/123?view=full',
          }, response => response.resume())

          await Promise.all([trace, once(request, 'response')])
        })

        // Before the path was coerced, quantization did not complete for this array.
        it('quantizes a non-string path as the string Node sends', async () => {
          const port = await new Promise(resolve => {
            appListener = server(resolve)
          })
          const trace = agent.assertFirstTraceSpan(span => {
            assert.strictEqual(span.resource, 'GET /*/')
            assert.strictEqual(span.meta['http.url'], `http://localhost:${port}/a,b,/`)
          })
          const request = http.get({ hostname: 'localhost', port, path: ['/a', 'b', '/'] }, res => res.resume())

          await Promise.all([trace, once(request, 'response')])
        })

        it('preserves API version segments', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET /v2/lots/*/photos' }).then(done).catch(done)

            http.get(`http://localhost:${port}/v2/lots/8675309/photos`, res => res.resume())
          })
        })

        it('keeps the query string out of the resource name', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET /users/*' }).then(done).catch(done)

            http.get(`http://localhost:${port}/users/123?token=secret`, res => res.resume())
          })
        })

        it('leaves a path with no quantizable segment untouched', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET /health/status' }).then(done).catch(done)

            http.get(`http://localhost:${port}/health/status`, res => res.resume())
          })
        })
      })

      // OTel span naming takes precedence, matching dd-trace-go.
      describe('when OTel semantics are also enabled', () => {
        beforeEach(async () => {
          process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE = 'true'
          process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED = 'true'
          await agent.load('http', { server: false })
          http = require('http')
        })

        afterEach(() => {
          delete process.env.DD_TRACE_HTTP_CLIENT_RESOURCE_NAME_QUANTIZE
          delete process.env.DD_TRACE_OTEL_SEMANTICS_ENABLED
        })

        it('uses the OTel resource name without the path', done => {
          appListener = server(port => {
            agent.assertFirstTraceSpan({ resource: 'GET' }).then(done).catch(done)

            http.get(`http://localhost:${port}/users/123`, res => res.resume())
          })
        })
      })
    })
  })
})
