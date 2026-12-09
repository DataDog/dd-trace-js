'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')

const { afterEach, beforeEach, describe, it } = require('mocha')

const agent = require('../../dd-trace/test/plugins/agent')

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

        it('lets standard header handling read the CONNECT protocol', async () => {
          const port = await new Promise(resolve => {
            appListener = server(resolve)
          })
          const session = http2.connect(`http://localhost:${port}`)
          let protocolReads = 0
          let headerReads = 0
          try {
            const trace = agent.assertFirstTraceSpan({ resource: 'CONNECT' })
            const req = session.request({
              ':method': 'CONNECT',
              ':authority': 'example.test:443',
              get ':protocol' () {
                protocolReads++
                return undefined
              },
              get 'x-test-header' () {
                headerReads++
                return 'test'
              },
            })
            req.resume()
            req.end()
            await Promise.all([trace, once(req, 'end')])
            assert.strictEqual(protocolReads, headerReads)
          } finally {
            session.destroy()
          }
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
          const port = await new Promise(resolve => {
            appListener = server(resolve, { settings: { enableConnectProtocol: true } })
          })
          const session = http2.connect(`http://localhost:${port}`)
          try {
            await once(session, 'remoteSettings')
            const trace = agent.assertFirstTraceSpan({ resource: 'CONNECT /' })
            const req = session.request({ ':method': 'CONNECT', ':protocol': 'websocket' })
            req.resume()
            req.end()
            await Promise.all([trace, once(req, 'end')])
          } finally {
            session.destroy()
          }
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
