'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { once } = require('node:events')
const { PassThrough, Readable } = require('node:stream')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

require('../setup/core')
const { captureHttpClients } = require('../../src/exporters/common/http-clients')
const request = require('../../src/exporters/common/request')
const exporterRequest = require('../../src/ci-visibility/exporters/request')
const testOptimizationRequest = require('../../src/ci-visibility/requests/request')
const videoRequest = require('../../src/ci-visibility/requests/video-request')

describe('Test Optimization requests and HTTP interceptors', () => {
  let server
  let url
  let intercepted
  let receivedPaths

  before(async () => {
    // The Test Optimization exporter captures these when the tracer starts, before test code runs.
    captureHttpClients()
    server = http.createServer((req, res) => {
      receivedPaths.push(req.url)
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
    receivedPaths = []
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

  describe('with global-agent routing HTTP through a proxy', () => {
    // Only reachable through the proxy, which the local server plays.
    const agentUrl = new URL('http://datadog-agent.invalid:8126')

    beforeEach(() => {
      globalThis.GLOBAL_AGENT = { HTTP_PROXY: url.href, HTTPS_PROXY: null, NO_PROXY: null }
    })

    afterEach(() => {
      delete globalThis.GLOBAL_AGENT
    })

    /**
     * @param {string} path
     * @param {(error: Error|null) => void} done
     * @returns {(error: Error|null, result?: string|null, statusCode?: number) => void}
     */
    function expectProxied (path, done) {
      return expectDelivered((error) => {
        if (error) return done(error)
        try {
          assert.deepStrictEqual(receivedPaths, [`http://datadog-agent.invalid:8126${path}`])
          done()
        } catch (assertionError) {
          done(assertionError)
        }
      })
    }

    it('sends Test Optimization exporter payloads to the Agent through the proxy', (done) => {
      const path = '/evp_proxy/v4/api/v2/citestcycle'
      exporterRequest(Buffer.from('payload'), { url: agentUrl, path, method: 'POST', retry: false },
        expectProxied(path, done))
    })

    it('sends Test Optimization API requests to the Agent through the proxy', (done) => {
      const path = '/evp_proxy/v4/api/v2/libraries/tests/services/setting'
      testOptimizationRequest('{}', { url: agentUrl, path, method: 'POST' }, expectProxied(path, done))
    })

    it('sends Test Optimization video uploads to the Agent through the proxy', (done) => {
      const path = '/evp_proxy/v4/api/v2/upload'
      videoRequest(Readable.from('video-content'), { url: agentUrl, path, method: 'POST', headers: {} },
        expectProxied(path, done))
    })

    it('leaves requests from other products to the patched HTTP exports', (done) => {
      request(Buffer.from('payload'), { url: agentUrl, path: '/v0.4/traces', method: 'PUT', retry: false }, (error) => {
        try {
          assert.strictEqual(error?.message, 'Network error')
          sinon.assert.calledOnce(intercepted)
          assert.deepStrictEqual(receivedPaths, [])
          done()
        } catch (assertionError) {
          done(assertionError)
        }
      })
    })
  })

  it('uses the live HTTP modules until Test Optimization starts', () => {
    const freshClients = proxyquire('../../src/exporters/common/http-clients', {})

    assert.strictEqual(freshClients.getHttpClient('http:'), http)
    assert.strictEqual(freshClients.getHttpClient('https:'), https)
  })
})
