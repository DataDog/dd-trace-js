'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const http = require('node:http')
const { describe, it, afterEach, beforeEach } = require('mocha')
const sinon = require('sinon')

require('../../setup/core')

const log = require('../../../src/log')
const OtlpHttpExporterBase = require('../../../src/opentelemetry/otlp/otlp_http_exporter_base')
const { version: tracerVersion } = require('../../../../../package.json')

const proxyEnvironmentNames = [
  'ALL_PROXY',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'all_proxy',
  'https_proxy',
  'http_proxy',
  'no_proxy',
]

describe('OtlpHttpExporterBase', () => {
  let originalEnvironment

  beforeEach(() => {
    originalEnvironment = new Map()
    for (const name of proxyEnvironmentNames) {
      originalEnvironment.set(name, process.env[name])
      delete process.env[name]
    }
  })

  afterEach(() => {
    sinon.restore()
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  it('captures startup resource values independently of later source changes', () => {
    const resource = { 'service.name': 'initial-service', list: ['initial'] }
    const exporter = new OtlpHttpExporterBase('http://collector/v1/logs', {}, 1000, 'http/json', 'logs', resource)
    const snapshot = exporter.getStartupResourceAttributes()

    resource['service.name'] = 'changed-service'
    resource.list.push('changed')

    assert.deepEqual(snapshot, { 'service.name': 'initial-service', list: ['initial'] })
    assert.strictEqual(exporter.getStartupResourceAttributes(), snapshot)
  })

  it('sends a User-Agent header identifying the tracer version', () => {
    const exporter = new OtlpHttpExporterBase('https://intake.example/path', undefined, 1000, 'http/protobuf', 'traces')

    assert.strictEqual(exporter.options.headers['User-Agent'], `dd-trace-js/${tracerVersion}`)
  })

  it('does not set an agent for an HTTPS endpoint when no proxy is configured', () => {
    const exporter = new OtlpHttpExporterBase('https://intake.example/path', undefined, 1000, 'http/protobuf', 'traces')

    assert.strictEqual(exporter.options.agent, undefined)
  })

  it('does not set an agent for an HTTP endpoint even when a proxy is configured', () => {
    process.env.https_proxy = 'http://127.0.0.1:9999'

    const exporter = new OtlpHttpExporterBase('http://intake.example/path', undefined, 1000, 'http/protobuf', 'traces')

    assert.strictEqual(exporter.options.agent, undefined)
  })

  it('routes an HTTPS endpoint through the configured proxy agent', () => {
    process.env.https_proxy = 'http://127.0.0.1:9999'

    const exporter = new OtlpHttpExporterBase('https://intake.example/path', undefined, 1000, 'http/protobuf', 'traces')

    assert.ok(exporter.options.agent)
    assert.strictEqual(exporter.options.agent.proxy.hostname, '127.0.0.1')
    assert.strictEqual(exporter.options.agent.proxy.port, '9999')
  })

  describe('sendPayload', () => {
    let error
    let errorWithoutTelemetry

    beforeEach(() => {
      error = sinon.stub(log, 'error')
      errorWithoutTelemetry = sinon.stub(log, 'errorWithoutTelemetry')
    })

    /**
     * Sends a payload to a local server and resolves with the result.
     *
     * @param {import('node:http').RequestListener} onRequest
     * @returns {Promise<{ code: number, error?: Error }>}
     */
    async function sendTo (onRequest) {
      const server = http.createServer(onRequest).listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        const url = `http://127.0.0.1:${server.address().port}/v1/traces`
        const exporter = new OtlpHttpExporterBase(url, undefined, 10_000, 'http/json', 'traces')
        return await new Promise(resolve => exporter.sendPayload('{}', resolve))
      } finally {
        server.closeAllConnections()
        server.close()
      }
    }

    it('does not log a successful export', async () => {
      const result = await sendTo((req, res) => res.writeHead(299).end())

      assert.deepStrictEqual(result, { code: 0 })
      sinon.assert.notCalled(error)
      sinon.assert.notCalled(errorWithoutTelemetry)
    })

    for (const status of [300, 403, 503]) {
      it(`logs the status but not the body of an HTTP ${status} response`, async () => {
        const result = await sendTo((req, res) => res.writeHead(status).end('response body'))

        assert.strictEqual(result.code, 1)
        assert.strictEqual(result.error.message, `HTTP ${status}: response body`)
        sinon.assert.calledOnceWithExactly(
          errorWithoutTelemetry, 'Error sending OTLP %s: HTTP %s', 'traces', status
        )
        sinon.assert.notCalled(error)
      })
    }

    it('logs a response that the server does not finish', async () => {
      const result = await sendTo((req, res) => {
        res.writeHead(200, { 'Content-Length': 10 })
        res.write('a', () => res.destroy())
      })

      assert.strictEqual(result.code, 1)
      assert.strictEqual(result.error.code, 'ECONNRESET')
      sinon.assert.calledOnceWithExactly(error, 'Error sending OTLP %s:', 'traces', result.error)
      sinon.assert.notCalled(errorWithoutTelemetry)
    })

    it('logs a connection that the server closes without a response', async () => {
      const result = await sendTo(req => req.destroy())

      assert.strictEqual(result.code, 1)
      assert.strictEqual(result.error.code, 'ECONNRESET')
      sinon.assert.calledOnceWithExactly(error, 'Error sending OTLP %s:', 'traces', result.error)
      sinon.assert.notCalled(errorWithoutTelemetry)
    })

    it('logs a timeout once and not as the connection error that follows', () => {
      const req = Object.assign(new EventEmitter(), {
        write () {},
        end () {},
        destroy: sinon.stub(),
      })
      sinon.stub(http, 'request').returns(req)
      const resultCallback = sinon.stub()
      const exporter = new OtlpHttpExporterBase(
        'http://intake.example/path', undefined, 1000, 'http/protobuf', 'traces'
      )

      exporter.sendPayload(Buffer.alloc(0), resultCallback)
      req.emit('timeout')
      req.emit('error', new Error('socket hang up'))

      sinon.assert.calledOnce(req.destroy)
      sinon.assert.calledOnce(resultCallback)
      const result = resultCallback.firstCall.args[0]
      assert.strictEqual(result.code, 1)
      assert.strictEqual(result.error.message, 'Request timeout')
      sinon.assert.calledOnceWithExactly(error, 'Error sending OTLP %s:', 'traces', result.error)
    })
  })

  describe('setUrl', () => {
    it('picks up a proxy agent when re-targeted to an HTTPS endpoint', () => {
      const exporter = new OtlpHttpExporterBase(
        'http://intake.example/path', undefined, 1000, 'http/protobuf', 'traces'
      )
      assert.strictEqual(exporter.options.agent, undefined)

      process.env.https_proxy = 'http://127.0.0.1:9999'
      exporter.setUrl('https://intake.example/other-path')

      assert.ok(exporter.options.agent)
      assert.strictEqual(exporter.options.agent.proxy.hostname, '127.0.0.1')
      assert.strictEqual(exporter.options.agent.proxy.port, '9999')
    })

    it('clears the agent when re-targeted from HTTPS to HTTP', () => {
      process.env.https_proxy = 'http://127.0.0.1:9999'
      const exporter = new OtlpHttpExporterBase(
        'https://intake.example/path', undefined, 1000, 'http/protobuf', 'traces'
      )
      assert.ok(exporter.options.agent)

      exporter.setUrl('http://intake.example/other-path')

      assert.strictEqual(exporter.options.agent, undefined)
    })

    for (const url of ['not a URL', 'ftp://intake.example/other-path']) {
      it(`keeps the current target when re-targeted to ${url}`, () => {
        const exporter = new OtlpHttpExporterBase(
          'http://intake.example/path', undefined, 1000, 'http/protobuf', 'traces'
        )
        const error = sinon.stub(log, 'error')

        exporter.setUrl(url)

        assert.strictEqual(exporter.options.hostname, 'intake.example')
        assert.strictEqual(exporter.options.port, '')
        assert.strictEqual(exporter.options.path, '/path')
        assert.strictEqual(exporter.options.agent, undefined)
        assert.strictEqual(exporter.telemetryTags[0], 'protocol:http')
        sinon.assert.calledOnce(error)
      })
    }

    it('keeps the current target when proxy configuration is invalid', () => {
      const exporter = new OtlpHttpExporterBase(
        'http://intake.example/path', undefined, 1000, 'http/protobuf', 'traces'
      )
      const error = sinon.stub(log, 'error')
      process.env.HTTPS_PROXY = '://invalid'

      exporter.setUrl('https://other.example/other-path')

      assert.strictEqual(exporter.options.hostname, 'intake.example')
      assert.strictEqual(exporter.options.path, '/path')
      assert.strictEqual(exporter.options.agent, undefined)
      assert.strictEqual(exporter.telemetryTags[0], 'protocol:http')
      sinon.assert.calledOnce(error)
    })
  })
})
