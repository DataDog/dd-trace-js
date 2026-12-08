'use strict'

const tracer = require('dd-trace').init({ startupLogs: false, flushInterval: 10 })
const assert = require('node:assert/strict')

let calls = 0

function stopAfterBlocking () {
  assert.strictEqual(tracer.appsec.blockRequest(), true)
  throw new Error('handler stopped after blocking')
}

const server = globalThis.Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch (request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/programmatic') stopAfterBlocking()
    if (pathname === '/error-handler' || pathname === '/async-error-handler') throw new Error(pathname)
    return new Response(`fetch:${++calls}`)
  },
  error (error) {
    if (error.message === '/async-error-handler') return Promise.resolve().then(stopAfterBlocking)
    if (error.message === '/error-handler') return stopAfterBlocking()
    throw error
  },
  routes: { '/native/:id': { GET () { return new Response(`route:${++calls}`) } } },
})

process.send({ port: server.port })
