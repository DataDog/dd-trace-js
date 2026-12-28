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
  let sandbox
  let server
  let url
  let intercepted

  before(async () => {
    // The Test Optimization exporter captures these when the tracer starts, before test code runs.
    captureHttpClients()
    server = http.createServer((req, res) => {
      if (req.url === '/reset') return req.socket.destroy()
      req.resume()
      req.once('end', () => {
        if (req.url === '/unavailable') res.statusCode = 503
        res.end('ok')
      })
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
    sandbox = sinon.createSandbox()
    intercepted = sandbox.stub().callsFake(() => {
      const req = new PassThrough()
      req.setTimeout = () => req
      process.nextTick(() => req.destroy(new TypeError('Network error')))
      return req
    })
    sandbox.replace(http, 'request', intercepted)
    sandbox.replace(https, 'request', intercepted)
  })

  afterEach(() => {
    sandbox.restore()
  })

  let restoreGlobalAgents

  /**
   * @param {object} httpAgent
   * @param {object} httpsAgent
   */
  function replaceGlobalAgents (httpAgent, httpsAgent) {
    const { globalAgent: previousHttpAgent } = http
    const { globalAgent: previousHttpsAgent } = https
    http.globalAgent = httpAgent
    https.globalAgent = httpsAgent
    restoreGlobalAgents = () => {
      http.globalAgent = previousHttpAgent
      https.globalAgent = previousHttpsAgent
    }
  }

  // global-agent's createGlobalProxyAgent(), which bootstrap() also calls, replaces the global agents along with the
  // request functions. Its proxy agents do not extend http.Agent, and only bootstrap() sets globalThis.GLOBAL_AGENT.
  function installGlobalProxyAgents () {
    class ProxyAgent {}
    replaceGlobalAgents(new ProxyAgent(), new ProxyAgent())
  }

  afterEach(() => {
    restoreGlobalAgents?.()
    restoreGlobalAgents = undefined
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

  describe('after test setup replaces the global agents with ordinary agents', () => {
    beforeEach(() => {
      replaceGlobalAgents(new http.Agent(), new https.Agent())
    })

    it('sends Test Optimization HTTP requests past HTTP exports replaced after Test Optimization starts', (done) => {
      const options = { url, path: '/api/v2/citestcycle', method: 'POST', retry: false }
      exporterRequest(Buffer.from('payload'), options, expectDelivered(done))
    })

    it('sends Test Optimization HTTPS requests past HTTP exports replaced after Test Optimization starts', (done) => {
      // The test server only speaks HTTP, so the captured HTTPS client fails the TLS handshake instead of the mock.
      const options = { url: `https://127.0.0.1:${url.port}`, path: '/api/v2/citestcycle', method: 'POST', retry: false }
      exporterRequest(Buffer.from('payload'), options, (error) => {
        try {
          assert.ok(error)
          assert.notStrictEqual(error.message, 'Network error')
          sinon.assert.notCalled(intercepted)
          done()
        } catch (assertionError) {
          done(assertionError)
        }
      })
    })
  })

  describe('while global-agent routes HTTP through a proxy', () => {
    beforeEach(installGlobalProxyAgents)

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
      resource: { DD_TAGS: { 'runtime-id': '1' } },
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

  describe('after ordinary agents replace the global agents while global-agent runs', () => {
    afterEach(() => {
      delete globalThis.GLOBAL_AGENT
    })

    /**
     * @param {() => void} done
     */
    function expectPatchedFunctionUsedTwice (done) {
      return (error) => {
        try {
          assert.strictEqual(error?.message, 'Network error')
          sinon.assert.calledTwice(intercepted)
          done()
        } catch (assertionError) {
          done(assertionError)
        }
      }
    }

    it('keeps sending through the patched HTTP exports that createGlobalProxyAgent() installed', (done) => {
      const options = { url, path: '/api/v2/citestcycle', method: 'POST', retry: false }
      installGlobalProxyAgents()
      exporterRequest(Buffer.from('payload'), options, () => {
        restoreGlobalAgents()
        replaceGlobalAgents(new http.Agent(), new https.Agent())
        exporterRequest(Buffer.from('payload'), options, expectPatchedFunctionUsedTwice(done))
      })
    })

    it('keeps sending through the patched HTTP exports while bootstrap() has set globalThis.GLOBAL_AGENT', (done) => {
      globalThis.GLOBAL_AGENT = {}
      replaceGlobalAgents(new http.Agent(), new https.Agent())
      const options = { url, path: '/api/v2/citestcycle', method: 'POST', retry: false }
      exporterRequest(Buffer.from('payload'), options, () => {
        exporterRequest(Buffer.from('payload'), options, expectPatchedFunctionUsedTwice(done))
      })
    })
  })

  describe('when global-agent installs a proxy between request attempts', () => {
    let clock

    beforeEach(() => {
      clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      server.once('request', installGlobalProxyAgents)
    })

    /**
     * Runs the retry delay after the first attempt reaches the server, until the retry goes out.
     */
    async function runRetryDelay () {
      for (let i = 0; i < 100 && intercepted.notCalled; i++) {
        await new Promise(resolve => setImmediate(resolve))
        await clock.tickAsync(1000)
      }
    }

    it('sends the shared transport retry through the patched HTTP exports', async () => {
      const options = { url, path: '/reset', method: 'POST', bypassInterceptors: true }
      const completed = new Promise(resolve => request(Buffer.from('payload'), options, resolve))
      await runRetryDelay()
      const error = await completed

      assert.strictEqual(error?.message, 'Network error')
      sinon.assert.calledOnce(intercepted)
    })

    it('sends the Test Optimization API request retry through the patched HTTP exports', async () => {
      const options = { url, path: '/unavailable', method: 'POST' }
      const completed = new Promise(resolve => testOptimizationRequest('{}', options, resolve))
      await runRetryDelay()
      const error = await completed

      assert.strictEqual(error?.message, 'Network error')
      sinon.assert.calledOnce(intercepted)
    })
  })

  it('uses the live HTTP modules until Test Optimization starts', () => {
    const freshClients = proxyquire('../../src/exporters/common/http-clients', {})

    assert.strictEqual(freshClients.getHttpClient('http:'), http)
    assert.strictEqual(freshClients.getHttpClient('https:'), https)
  })
})
