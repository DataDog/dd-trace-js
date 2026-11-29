'use strict'

const tracer = require('dd-trace').init()

const http = require('node:http')

const server = http.createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://localhost')
  if (pathname === '/marker') {
    // A root span carries the runtime-id tag, so each marker reports the identity it was exported under.
    tracer.scope().activate(null, () => {
      tracer.trace('microvm.marker', { tags: { marker: searchParams.get('name') } }, () => {})
    })
  }
  res.end()
}).listen(0, () => {
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
  process.send({ port })
})
