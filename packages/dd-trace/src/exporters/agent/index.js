'use strict'

const { URL } = require('url')

const { channel } = require('dc-polyfill')

const log = require('../../log')
const { createServerlessDeliveryTracker } = require('../../serverless')
const Writer = require('./writer')

// Only one exporter is live in a process, so a MicroVM identity refresh drops the latest one's spans
// buffered before the snapshot.
let liveWriter
channel('datadog:identity:refresh').subscribe(() => liveWriter?.resetPendingBatch())

class AgentExporter {
  #timer
  #serverlessDeliveryTracker

  constructor (config, prioritySampler) {
    this.#serverlessDeliveryTracker = createServerlessDeliveryTracker()
    this._config = config
    const { lookup, protocolVersion, stats = {}, apmTracingEnabled, flushInterval } = config
    this._url = config.url

    const headers = {}
    if (stats.DD_TRACE_STATS_COMPUTATION_ENABLED || apmTracingEnabled === false) {
      headers['Datadog-Client-Computed-Stats'] = 'yes'
    }

    this._writer = new Writer({
      url: this._url,
      prioritySampler,
      lookup,
      protocolVersion,
      flushInterval,
      headers,
      deliveryTracker: this.#serverlessDeliveryTracker,
    })
    liveWriter = this._writer

    globalThis[Symbol.for('dd-trace')].beforeExitHandlers.add(this.flush.bind(this))
  }

  setUrl (url) {
    try {
      url = new URL(url)
      this._url = url
      this._writer.setUrl(url)
    } catch (e) {
      log.warn(e.stack)
    }
  }

  export (spans) {
    const appended = this._writer.append(spans)

    const { flushInterval } = this._config

    if (flushInterval === 0) {
      this._writer.flush()
    } else if (this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this._writer.flush()
        this.#timer = undefined
      }, flushInterval)
      this.#timer.unref?.()
    }

    return appended
  }

  flush (done) {
    clearTimeout(this.#timer)
    this.#timer = undefined

    if (!this.#serverlessDeliveryTracker) {
      try {
        return this._writer.flush(done)
      } catch (error) {
        log.error('Failed to flush traces: %s', error.message)
        done?.()
        return
      }
    }

    try {
      this._writer.flush()
    } catch (error) {
      log.error('Failed to flush traces: %s', error.message)
    }
    this.#serverlessDeliveryTracker.waitForIdle(done)
  }
}

module.exports = AgentExporter
