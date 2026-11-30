'use strict'

const log = require('../../log')
const { createServerlessDeliveryTracker } = require('../../serverless')
const { Writer, PEER_TAG_STATS_PATH } = require('./writer')

class SpanStatsExporter {
  #serverlessDeliveryTracker

  constructor ({ url, onResponseAddress }) {
    this.#serverlessDeliveryTracker = createServerlessDeliveryTracker()
    this._url = url
    this._writer = new Writer({
      url: this._url,
      deliveryTracker: this.#serverlessDeliveryTracker,
      onResponseAddress,
    })
  }

  export (payload, done) {
    try {
      this._writer.write(payload, this.#serverlessDeliveryTracker ? undefined : done)
    } catch (error) {
      if (!done) throw error
      log.error('Failed to flush span stats: %s', error.message)
    }
    this.#serverlessDeliveryTracker?.waitForIdle(done)
  }

  flush (done) {
    this._writer.flush(this.#serverlessDeliveryTracker ? undefined : done)
    this.#serverlessDeliveryTracker?.waitForIdle(done)
  }
}

module.exports = {
  PEER_TAG_STATS_PATH,
  SpanStatsExporter,
}
