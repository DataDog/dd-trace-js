'use strict'

const { SpanStatsEncoder } = require('../../encode/span-stats')

const pkg = require('../../../../../package.json')

const BaseWriter = require('../common/writer')
const request = require('../common/request')
const log = require('../../log')

const PEER_TAG_STATS_PATH = '/v0.6/stats/peer-tags'

/** @typedef {{ Stats: { Stats: { PeerTags: string[] }[] }[] }} SpanStatsPayload */

class Writer extends BaseWriter {
  #onResponseAddress
  /** @type {SpanStatsPayload | undefined} */
  #peerTagPayload

  constructor ({ url, onResponseAddress }) {
    super(...arguments)
    this._url = url
    this.#onResponseAddress = onResponseAddress
    this._encoder = new SpanStatsEncoder(this)
  }

  /**
   * @param {SpanStatsPayload} payload
   * @param {() => void} [done]
   */
  write (payload, done) {
    // The encoder can start a flush synchronously from append().
    const hasPeerTags = payload.Stats.some(bucket => bucket.Stats.some(row => row.PeerTags.length > 0))
    this.#peerTagPayload = hasPeerTags ? payload : undefined
    try {
      this.append(payload)
      this.flush(done)
    } finally {
      this.#peerTagPayload = undefined
    }
  }

  _sendPayload (data, _, done) {
    const peerTagPayload = this.#peerTagPayload
    const path = peerTagPayload ? PEER_TAG_STATS_PATH : '/v0.6/stats'
    makeRequest(data, this._url, path, this.#onResponseAddress, (err, res) => {
      if (peerTagPayload && err?.status === 404) {
        const noPeerTags = []
        for (const bucket of peerTagPayload.Stats) {
          for (const row of bucket.Stats) row.PeerTags = noPeerTags
        }
        this.write(peerTagPayload, done)
        return
      }
      if (err) {
        log.error('Error sending span stats', err)
        done()
        return
      }
      log.debug('Response from the intake:', res)
      done()
    })
  }
}

function makeRequest (data, url, path, onResponseAddress, cb) {
  const options = {
    path,
    method: 'PUT',
    headers: {
      'Datadog-Meta-Lang': 'javascript',
      'Datadog-Meta-Tracer-Version': pkg.version,
      'Content-Type': 'application/msgpack',
    },
    url,
    onResponseAddress,
  }

  log.debug('Request to the intake: %j', options)

  request(data, options, (err, res) => {
    cb(err, res)
  })
}

module.exports = {
  Writer,
  PEER_TAG_STATS_PATH,
}
