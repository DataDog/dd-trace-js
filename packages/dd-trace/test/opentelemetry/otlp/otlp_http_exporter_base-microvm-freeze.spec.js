'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

require('../../setup/core')

describe('OtlpHttpExporterBase while the MicroVM is frozen', () => {
  let OtlpHttpExporterBase
  let lifecycle
  let log
  let server
  let received
  let url

  beforeEach(async () => {
    const load = proxyquire.noPreserveCache()
    lifecycle = load('../../../src/microvm-lifecycle', {
      './serverless': { IS_AWS_LAMBDA_MICROVM: true },
    })
    log = { debug: sinon.stub(), error: sinon.stub(), warn: sinon.stub() }
    OtlpHttpExporterBase = load('../../../src/opentelemetry/otlp/otlp_http_exporter_base', {
      '../../log': log,
      '../../microvm-lifecycle': lifecycle,
      '../../serverless': {
        createServerlessDeliveryTracker: () => undefined,
        IS_AWS_LAMBDA_MICROVM: true,
      },
    })

    received = []
    server = http.createServer(req => {
      req.on('error', () => {})
      received.push(req)
      server.emit('received', req)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    url = `http://127.0.0.1:${server.address().port}/v1/logs`
  })

  afterEach(() => {
    server.closeAllConnections()
    server.close()
    sinon.restore()
  })

  /**
   * @param {import('../../../src/opentelemetry/otlp/otlp_http_exporter_base')} exporter
   * @returns {Promise<{ code: number, error?: Error & { code?: string } }>}
   */
  function send (exporter) {
    return new Promise(resolve => exporter.sendPayload(Buffer.from('payload'), resolve))
  }

  it('opens no request and reports the frozen error while frozen', async () => {
    const exporter = new OtlpHttpExporterBase(url, undefined, 10_000, 'http/protobuf', 'logs')
    lifecycle.freeze()

    const result = await send(exporter)

    assert.strictEqual(result.code, 1)
    assert.strictEqual(result.error.code, 'ERR_DD_MICROVM_FROZEN')
    assert.deepStrictEqual(received, [])
  })

  it('cancels an export in flight at the freeze without logging an error', async () => {
    const exporter = new OtlpHttpExporterBase(url, undefined, 10_000, 'http/protobuf', 'logs')
    const arrived = once(server, 'received')
    const result = send(exporter)
    const [req] = await arrived
    const closed = new Promise(resolve => req.on('close', resolve))

    lifecycle.freeze()

    const { code, error } = await result
    assert.strictEqual(code, 1)
    assert.strictEqual(error.code, 'ERR_DD_MICROVM_FROZEN')
    await closed
    await new Promise(resolve => setImmediate(resolve))
    sinon.assert.notCalled(log.error)
  })
})
