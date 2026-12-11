'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { once } = require('node:events')
const { Readable } = require('node:stream')

const { after, afterEach, before, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

require('../../setup/core')
const originalHttpsRequest = https.request
const { getHttpClient } = require('../../../src/exporters/common/http-clients')
const request = require('../../../src/exporters/common/request')
const testOptimizationRequest = require('../../../src/ci-visibility/requests/request')
const videoRequest = require('../../../src/ci-visibility/requests/video-request')

describe('exporters/common/http-clients', () => {
  let server
  let url
  let intercepted

  before(async () => {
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
    intercepted = sinon.stub().throws(new TypeError('Network error'))
    sinon.replace(http, 'request', intercepted)
    sinon.replace(https, 'request', intercepted)
  })

  afterEach(() => {
    sinon.restore()
  })

  it('sends exporter requests past HTTP exports replaced after the tracer loads', (done) => {
    const options = { url, path: '/api/v2/citestcycle', method: 'POST' }
    request(Buffer.from('payload'), options, (error, result, statusCode) => {
      assert.ifError(error)
      assert.strictEqual(result, 'ok')
      assert.strictEqual(statusCode, 200)
      sinon.assert.notCalled(intercepted)
      done()
    })
  })

  it('sends Test Optimization requests past HTTP exports replaced after the tracer loads', (done) => {
    const options = { url, path: '/api/v2/libraries/tests/services/setting', method: 'POST' }
    testOptimizationRequest('{}', options, (error, result, statusCode) => {
      assert.ifError(error)
      assert.strictEqual(result, 'ok')
      assert.strictEqual(statusCode, 200)
      sinon.assert.notCalled(intercepted)
      done()
    })
  })

  it('sends Test Optimization video requests past HTTP exports replaced after the tracer loads', (done) => {
    const options = { url, path: '/upload', method: 'POST', headers: { 'Content-Type': 'video/webm' } }
    videoRequest(Readable.from('video-content'), options, (error, result, statusCode) => {
      assert.ifError(error)
      assert.strictEqual(result, 'ok')
      assert.strictEqual(statusCode, 200)
      sinon.assert.notCalled(intercepted)
      done()
    })
  })

  it('uses the HTTPS request function captured when the tracer loads', () => {
    assert.strictEqual(getHttpClient('https:').request, originalHttpsRequest)
  })
})
