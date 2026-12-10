'use strict'

const tracer = require('dd-trace').init({ startupLogs: false, flushInterval: 10 })
const assert = require('node:assert/strict')

let calls = 0
const blockingError = new Error('handler stopped after blocking')

tracer.use('http', {
  server: {
    hooks: {
      request (span, req, res) {
        if (req.url === '/completed') {
          span.setTag('test.block_result', String(tracer.appsec.blockRequest(req, res)))
        }
      },
    },
  },
})

function stopAfterBlocking () {
  assert.strictEqual(tracer.appsec.blockRequest(), true)
  throw blockingError
}

const server = globalThis.Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch (request, server) {
    const url = URL.parse(request.url)
    if (url === null) return new Response('unparsed')
    const { pathname } = url
    if (pathname === '/programmatic') stopAfterBlocking()
    if (pathname === '/async-programmatic') return Promise.resolve().then(stopAfterBlocking)
    if (pathname === '/ws') {
      const upgraded = server.upgrade(request)
      const blocked = tracer.appsec.blockRequest()
      tracer.scope().active().setTag('test.block_result', String(blocked))
      if (upgraded) return
    }
    if (pathname === '/error-handler' || pathname === '/async-error-handler' || pathname === '/unhandled-error') {
      throw new Error(pathname)
    }
    return new Response(`fetch:${++calls}`)
  },
  error (error) {
    if (error === blockingError) {
      tracer.scope().active().setTag('test.error_handler_called', 'true')
      return new Response('app error', { status: 502 })
    }
    if (error.message === '/async-error-handler') return Promise.resolve().then(stopAfterBlocking)
    if (error.message === '/error-handler') return stopAfterBlocking()
    throw error
  },
  routes: { '/native/:id': { GET () { return new Response(`route:${++calls}`) } } },
  websocket: { message (ws, message) { ws.send(message) } },
})

process.once('message', async ({ path }) => {
  let rejectedWithOriginalError = false
  try {
    await server.fetch(new Request(new URL(path, server.url)))
  } catch (error) {
    rejectedWithOriginalError = error === blockingError
  }
  process.send({ event: 'direct', rejectedWithOriginalError })
})

process.send({ port: server.port })
