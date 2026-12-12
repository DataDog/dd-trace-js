'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { once } = require('node:events')
const { PassThrough, Readable } = require('node:stream')

const { channel } = require('dc-polyfill')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

require('../setup/core')
const { captureHttpClients } = require('../../src/exporters/common/http-clients')
const request = require('../../src/exporters/common/request')
const exporterRequest = require('../../src/ci-visibility/exporters/request')
const testOptimizationRequest = require('../../src/ci-visibility/requests/request')
const videoRequest = require('../../src/ci-visibility/requests/video-request')
const LogSubmissionPlugin = require('../../src/log-submission/log-submission-plugin')
const { sendData } = require('../../src/telemetry/send-data')

const logSubmissionCh = channel('ci:log-submission:log')

describe('Test Optimization requests and HTTP interceptors', () => {
  let server
  let url
  let intercepted

  before(async () => {
    // The Test Optimization exporter captures these when the tracer starts, before test code runs.
    captureHttpClients()
    server = http.createServer((req, res) => {
      req.resume()
      req.once('end', () => res.end('ok'))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    url = new URL(`http://127.0.0.1:${server.address().port}`)
  })

  after(() => {
    server.close()
  })

  beforeEach(() => {
    // HTTP mocking libraries such as nock and MSW replace these exports when a test sets them up, and fail requests
    // that no mock handles.
    intercepted = sinon.stub().callsFake(() => {
      const req = new PassThrough()
      req.setTimeout = () => req
      process.nextTick(() => req.destroy(new TypeError('Network error')))
      return req
    })
    sinon.replace(http, 'request', intercepted)
    sinon.replace(https, 'request', intercepted)
  })

  afterEach(() => {
    sinon.restore()
  })

  /**
   * @param {(error: Error|null) => void} done
   * @returns {(error: Error|null, result?: string|null, statusCode?: number) => void}
   */
  function expectDelivered (done) {
    return (error, result, statusCode) => {
      try {
        assert.ifError(error)
        assert.strictEqual(result, 'ok')
        assert.strictEqual(statusCode, 200)
        sinon.assert.notCalled(intercepted)
        done()
      } catch (assertionError) {
        done(assertionError)
      }
    }
  }

  it('leaves requests from other products to the replaced HTTP exports', (done) => {
    const options = { url, path: '/v0.4/traces', method: 'PUT', retry: false }
    request(Buffer.from('payload'), options, (error) => {
      try {
        assert.strictEqual(error?.message, 'Network error')
        sinon.assert.calledOnce(intercepted)
        done()
      } catch (assertionError) {
        done(assertionError)
      }
    })
  })

  it('sends Test Optimization exporter payloads past HTTP exports replaced after Test Optimization starts', (done) => {
    const options = { url, path: '/api/v2/citestcycle', method: 'POST', retry: false }
    exporterRequest(Buffer.from('payload'), options, expectDelivered(done))
  })

  it('sends Test Optimization API requests past HTTP exports replaced after Test Optimization starts', (done) => {
    const options = { url, path: '/api/v2/libraries/tests/services/setting', method: 'POST' }
    testOptimizationRequest('{}', options, expectDelivered(done))
  })

  it('sends Test Optimization video uploads past HTTP exports replaced after Test Optimization starts', (done) => {
    const options = { url, path: '/upload', method: 'POST', headers: { 'Content-Type': 'video/webm' } }
    videoRequest(Readable.from('video-content'), options, expectDelivered(done))
  })

  describe('while global-agent routes HTTP through a proxy', () => {
    beforeEach(() => {
      globalThis.GLOBAL_AGENT = { HTTP_PROXY: 'http://proxy.example:8201', HTTPS_PROXY: null, NO_PROXY: null }
    })

    afterEach(() => {
      delete globalThis.GLOBAL_AGENT
    })

    /**
     * @param {(error: Error|null) => void} done
     * @returns {(error: Error|null) => void}
     */
    function expectPatchedFunctionsUsed (done) {
      return (error) => {
        try {
          assert.strictEqual(error?.message, 'Network error')
          sinon.assert.calledOnce(intercepted)
          done()
        } catch (assertionError) {
          done(assertionError)
        }
      }
    }

    it('sends Test Optimization exporter payloads through the patched HTTP exports', (done) => {
      const options = { url, path: '/api/v2/citestcycle', method: 'POST', retry: false }
      exporterRequest(Buffer.from('payload'), options, expectPatchedFunctionsUsed(done))
    })

    it('sends Test Optimization API requests through the patched HTTP exports', (done) => {
      const options = { url, path: '/api/v2/libraries/tests/services/setting', method: 'POST', retry: false }
      testOptimizationRequest('{}', options, expectPatchedFunctionsUsed(done))
    })

    it('sends Test Optimization video uploads through the patched HTTP exports', (done) => {
      const options = { url, path: '/upload', method: 'POST', headers: { 'Content-Type': 'video/webm' }, retry: false }
      videoRequest(Readable.from('video-content'), options, expectPatchedFunctionsUsed(done))
    })
  })

  it('sends Test Optimization telemetry past HTTP exports replaced after Test Optimization starts', (done) => {
    const received = once(server, 'request')
    const config = {
      agent: { DD_TRACE_AGENT_URL: url },
      isCiVisibility: true,
      tags: { 'runtime-id': '1' },
      testOptimization: { DD_CIVISIBILITY_AGENTLESS_ENABLED: false },
      tracing: { DD_TRACE_SPAN_ATTRIBUTE_SCHEMA: 'v0' },
    }
    const application = { language_name: 'nodejs', tracer_version: '0.0.0' }
    sendData(config, application, { hostname: 'test-host' }, 'app-heartbeat', {}, (error) => {
      received.then(([req]) => {
        assert.ifError(error)
        assert.strictEqual(req.url, '/telemetry/proxy/api/v2/apmtelemetry')
        sinon.assert.notCalled(intercepted)
        done()
      }).catch(done)
    })
  })

  it('submits Test Optimization logs past HTTP exports replaced after Test Optimization starts', async () => {
    const beforeExitHandlers = globalThis[Symbol.for('dd-trace')].beforeExitHandlers
    const previousHandlers = new Set(beforeExitHandlers)
    const plugin = new LogSubmissionPlugin({ inject () {} }, {})
    plugin.configure({
      enabled: true,
      isCiVisibility: true,
      DD_AGENTLESS_LOG_SUBMISSION_ENABLED: true,
      DD_AGENTLESS_LOG_SUBMISSION_URL: url.href,
      DD_API_KEY: 'test-api-key',
      resource: { DD_SERVICE: 'test-service' },
      agent: { DD_SITE: 'datadoghq.com' },
    })
    try {
      const received = once(server, 'request')
      logSubmissionCh.publish({ source: 'bunyan', message: '{"msg":"hello"}\n' })
      const flush = [...beforeExitHandlers].find(handler => !previousHandlers.has(handler))
      flush()

      const [req] = await received
      assert.strictEqual(new URL(req.url, url).pathname, '/api/v2/logs')
      sinon.assert.notCalled(intercepted)
    } finally {
      plugin.configure(false)
    }
  })

  it('uses the live HTTP modules until Test Optimization starts', () => {
    const freshClients = proxyquire('../../src/exporters/common/http-clients', {})

    assert.strictEqual(freshClients.getHttpClient('http:'), http)
    assert.strictEqual(freshClients.getHttpClient('https:'), https)
  })
})
