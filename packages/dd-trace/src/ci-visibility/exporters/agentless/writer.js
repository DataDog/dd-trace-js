'use strict'
const getConfig = require('../../../config')
const { EVP_SUBDOMAIN_HEADER_NAME } = require('../../../evp_proxy/constants')
const { joinEVPProxyPath } = require('../../../evp_proxy/path')
const { safeJSONStringify } = require('../../../exporters/common/util')
const log = require('../../../log')

const {
  incrementCountMetric,
  distributionMetric,
  monotonicNow,
  TELEMETRY_ENDPOINT_PAYLOAD_REQUESTS,
  TELEMETRY_ENDPOINT_PAYLOAD_BYTES,
  TELEMETRY_ENDPOINT_PAYLOAD_REQUESTS_MS,
  TELEMETRY_ENDPOINT_PAYLOAD_REQUESTS_ERRORS,
  TELEMETRY_ENDPOINT_PAYLOAD_DROPPED,
} = require('../../../ci-visibility/telemetry')
const { AgentlessCiVisibilityEncoder } = require('../../../encode/agentless-ci-visibility')
const BaseWriter = require('../../../exporters/common/writer')
const { getAgent } = require('../agents')
const request = require('../request')
const TestOptimizationRequestTracker = require('./request-tracker')

const REQUEST_TAGS = { endpoint: 'test_cycle' }
const COMPRESSED_REQUEST_TAGS = { endpoint: 'test_cycle', rq_compressed: 'true' }

class Writer extends BaseWriter {
  #isGzipCompatible
  #requestTracker

  constructor ({ url, tags, evpProxyPrefix = '', isGzipCompatible = evpProxyPrefix === '' }) {
    super({ ...arguments[0], retainOnBackpressure: true })
    this.#isGzipCompatible = isGzipCompatible
    this.#requestTracker = new TestOptimizationRequestTracker(this)
    this._url = url
    this._encoder = new AgentlessCiVisibilityEncoder(this, { tags })
    this._evpProxyPrefix = evpProxyPrefix
  }

  /**
   * Flushes buffered events, waiting for tracked requests during finalization.
   *
   * @param {(error?: Error) => void} [done]
   * @param {{ deadline?: number }} [options]
   */
  flush (done, options) {
    this.#requestTracker.flush(done, options)
  }

  _sendPayload (data, _, done, flushOptions) {
    const options = {
      path: '/api/v2/citestcycle',
      method: 'POST',
      headers: {
        'dd-api-key': getConfig().DD_API_KEY,
        'Content-Type': 'application/msgpack',
      },
      timeout: 15_000,
      url: this._url,
      agent: getAgent(this._url),
      deadline: flushOptions?.deadline,
      gzip: this.#isGzipCompatible,
    }

    if (this._evpProxyPrefix) {
      options.path = joinEVPProxyPath(this._evpProxyPrefix, '/api/v2/citestcycle')
      delete options.headers['dd-api-key']
      options.headers[EVP_SUBDOMAIN_HEADER_NAME] = 'citestcycle-intake'
    }

    // eslint-disable-next-line eslint-rules/eslint-log-printf-style
    log.debug(() => `Request to the intake: ${safeJSONStringify({ ...options, agent: undefined })}`)

    const startRequestTime = monotonicNow()

    distributionMetric(TELEMETRY_ENDPOINT_PAYLOAD_BYTES, { endpoint: 'test_cycle' }, Buffer.byteLength(data))

    // The request layer decides synchronously whether the payload is compressed.
    let compressed = false
    const send = (body, requestOptions, callback) => {
      compressed = request(body, requestOptions, callback)
    }

    this.#requestTracker.send(send, data, options, (err, res, statusCode) => {
      distributionMetric(
        TELEMETRY_ENDPOINT_PAYLOAD_REQUESTS_MS,
        { endpoint: 'test_cycle' },
        monotonicNow() - startRequestTime
      )
      if (err) {
        incrementCountMetric(
          TELEMETRY_ENDPOINT_PAYLOAD_REQUESTS_ERRORS,
          { endpoint: 'test_cycle', statusCode, errorType: statusCode ? undefined : err.code }
        )
        incrementCountMetric(
          TELEMETRY_ENDPOINT_PAYLOAD_DROPPED,
          { endpoint: 'test_cycle', statusCode, errorType: statusCode ? undefined : err.code }
        )
        log.error('Error sending CI agentless payload', err)
        done(err)
        return
      }
      log.debug('Response from the intake:', res)
      done()
    })
    incrementCountMetric(TELEMETRY_ENDPOINT_PAYLOAD_REQUESTS, compressed ? COMPRESSED_REQUEST_TAGS : REQUEST_TAGS)
  }

  addMetadataTags (tags, sessionId) {
    this._encoder.addMetadataTags(tags, sessionId)
  }
}

module.exports = Writer
