'use strict'

require('dd-trace').init()

const http = require('node:http')
const net = require('node:net')

const server = http.createServer((req, res) => {
  res.end('ok')
})

// Raw sockets send the requests so the HTTP client instrumentation does not create client spans.
function request (port, method) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`${method} /sampled HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    })
    socket.on('data', () => {})
    socket.on('error', reject)
    socket.on('close', resolve)
  })
}

server.listen(0, '127.0.0.1', async () => {
  const { port } = server.address()
  try {
    await request(port, 'POST')
    await request(port, 'GET')
  } finally {
    server.close()
  }
})
