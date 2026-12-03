'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')

require('../../setup/core')

describe('profiling AgentExporter while the MicroVM is frozen', () => {
  let AgentExporter
  let exporter
  let lifecycle
  let onRequest
  let received
  let server

  beforeEach(async () => {
    const load = proxyquire.noPreserveCache()
    lifecycle = load('../../../src/microvm-lifecycle', {
      './serverless': { IS_AWS_LAMBDA_MICROVM: true },
    })
    ;({ AgentExporter } = load('../../../src/profiling/exporters/agent', {
      '../../microvm-lifecycle': lifecycle,
    }))

    received = []
    onRequest = undefined
    server = http.createServer((req, res) => {
      received.push(req.url)
      if (onRequest) return onRequest(req, res)
      req.resume()
      req.on('end', () => res.end('{}'))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')

    exporter = createExporter(10_000)
  })

  afterEach(() => {
    server.closeAllConnections()
    server.close()
  })

  function createExporter (uploadTimeout) {
    return new AgentExporter({
      url: new URL(`http://127.0.0.1:${server.address().port}`),
      DD_PROFILING_UPLOAD_TIMEOUT: uploadTimeout,
      env: 'test-env',
      service: 'test-service',
      version: '1.2.3',
      hostname: 'test-host',
    })
  }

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

  it('does not retry an upload after a freeze and a thaw that came while the retry was waiting', async () => {
    // A 400 ms upload timeout gives a retry delay of 100 to 200 ms.
    exporter = createExporter(400)
    onRequest = (req, res) => {
      req.resume()
      req.on('end', () => {
        res.statusCode = 503
        res.end()
      })
    }
    const exported = exportProfile()
    while (received.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    await new Promise(resolve => setTimeout(resolve, 30))

    // The thaw comes before the retry would have fired, so only a cancelled retry stays unsent.
    lifecycle.freeze()
    lifecycle.thaw()
    await exported
    await new Promise(resolve => setTimeout(resolve, 300))

    assert.deepStrictEqual(received, ['/profiling/v1/input'])
  })

  it('aborts an upload in flight at the freeze', async () => {
    let closed
    onRequest = req => {
      // The aborted request also emits 'error', which events.once would turn into a rejection.
      req.on('error', () => {})
      closed = new Promise(resolve => req.once('close', resolve))
    }
    const exported = exportProfile()
    while (received.length === 0) await new Promise(resolve => setTimeout(resolve, 5))

    lifecycle.freeze()
    lifecycle.thaw()

    // Left alone, the request would stay open until its socket timeout, over a second later.
    const outcome = await Promise.race([
      closed.then(() => 'closed'),
      new Promise(resolve => setTimeout(resolve, 300, 'still open')),
    ])
    await exported

    assert.strictEqual(outcome, 'closed')
    assert.deepStrictEqual(received, ['/profiling/v1/input'])
  })
})
