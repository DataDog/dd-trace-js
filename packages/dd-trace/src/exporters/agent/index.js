'use strict'

const { URL } = require('url')
const log = require('../../log')
const { createServerlessDeliveryTracker } = require('../../serverless')
const Writer = require('./writer')

class AgentExporter {
  #timer
  #serverlessDeliveryTracker

  constructor (config, prioritySampler) {
    this.#serverlessDeliveryTracker = createServerlessDeliveryTracker()
    this._config = config
    const { lookup, stats = {}, apmTracingEnabled } = config
    const { DD_TRACE_AGENT_PROTOCOL_VERSION: protocolVersion, DD_TRACE_AGENT_URL } = config.agent
    const { DD_TRACE_FLUSH_INTERVAL: flushInterval } = config.flush
    this._url = DD_TRACE_AGENT_URL

    const headers = {}
    if (stats.DD_TRACE_STATS_COMPUTATION_ENABLED || config.tracing.DD_APM_TRACING_ENABLED === false) {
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

    const { DD_TRACE_FLUSH_INTERVAL: flushInterval } = this._config.flush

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
