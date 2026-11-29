'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')

require('../../setup/core')

describe('profiling AgentExporter while the MicroVM is frozen', () => {
  let exporter
  let lifecycle
  let received
  let server

  beforeEach(async () => {
    const load = proxyquire.noPreserveCache()
    lifecycle = load('../../../src/microvm-lifecycle', {})
    const { AgentExporter } = load('../../../src/profiling/exporters/agent', {
      '../../microvm-lifecycle': lifecycle,
    })

    received = []
    server = http.createServer((req, res) => {
      received.push(req.url)
      req.resume()
      req.on('end', () => res.end('{}'))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    exporter = new AgentExporter({
      url: new URL(`http://127.0.0.1:${server.address().port}`),
      DD_PROFILING_UPLOAD_TIMEOUT: 10_000,
      env: 'test-env',
      service: 'test-service',
      version: '1.2.3',
      hostname: 'test-host',
    })
  })

  afterEach(() => {
    server.closeAllConnections()
    server.close()
  })

  function exportProfile () {
    const now = new Date()
    return exporter.export({
      profiles: { wall: Buffer.from('wall profile') },
      infos: {},
      start: now,
      end: now,
      tags: {},
      endpointCounts: {},
    })
  }

  it('resolves without sending while frozen and sends again after the thaw', async () => {
    lifecycle.freeze()

    await exportProfile()

    assert.deepStrictEqual(received, [])

    lifecycle.thaw()
    await exportProfile()

    assert.deepStrictEqual(received, ['/profiling/v1/input'])
  })
})
