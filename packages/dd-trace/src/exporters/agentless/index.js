'use strict'

const { URL } = require('node:url')
const os = require('node:os')

const log = require('../../log')
const { containerId } = require('../common/docker')
const Writer = require('./writer')
const { computeIntakeUrl } = require('./intake')

/**
 * Agentless exporter for APM trace intake.
 * Sends traces directly to the Datadog intake without requiring a local agent.
 * Batches multiple traces per request using timer-based flushing.
 */
class AgentlessExporter {
  #timer
  #config

  /**
   * @param {object} config - Configuration object
   * @param {object} config.agent
   * @param {string} [config.agent.DD_SITE] - The Datadog site. Defaults to 'datadoghq.com'.
   * @param {{ DD_TRACE_FLUSH_INTERVAL: number }} config.flush - Batch flush interval in ms
   * @param {object} config.serviceIdentity
   * @param {string} [config.serviceIdentity.DD_ENV] - Environment name
   * @param {object} config.serviceIdentity.DD_TAGS - Tags including runtime-id
   */
  constructor (config) {
    this.#config = config
    const site = config.agent.DD_SITE ?? 'datadoghq.com'

    try {
      // Agentless traffic carries the Datadog API key, so the intake is always an https endpoint
      // derived from the site; never config.agent.DD_TRACE_AGENT_URL (the agent's cleartext http) or the key leaks.
      this._url = new URL(computeIntakeUrl(site))
    } catch (err) {
      log.error('Invalid site for agentless exporter. site=%s. Error: %s', site, err.message)
      this._url = null
    }

    const metadata = {
      hostname: os.hostname(),
      // Read live off `config` (instead of copying the value) so a later change
      // (e.g. a MicroVM clone resume) is picked up by the next data-pipeline export.
      get env () { return config.serviceIdentity.DD_ENV },
      get runtimeID () { return config.serviceIdentity.DD_TAGS['runtime-id'] },
    }
    if (containerId) metadata.containerId = containerId

    this._writer = new Writer({
      url: this._url,
      site,
      metadata,
    })

    const ddTrace = globalThis[Symbol.for('dd-trace')]
    if (ddTrace?.beforeExitHandlers) {
      ddTrace.beforeExitHandlers.add(this.flush.bind(this))
    } else {
      log.error('dd-trace global not properly initialized. beforeExit handler not registered for agentless exporter.')
    }
  }

  /**
   * Sets the intake URL.
   * @param {string} urlString - The new intake URL
   */
  setUrl (urlString) {
    try {
      const url = new URL(urlString)
      this._url = url
      this._writer.setUrl(url)
      return true
    } catch (err) {
      log.error(
        'Invalid URL for agentless exporter: %s. Using previous URL: %s. Error: %s',
        urlString,
        this._url?.href || 'none',
        err.message
      )
      return false
    }
  }

  /**
   * Exports a trace. Traces are batched and flushed on a timer.
   * @param {object[]} spans - Array of spans (all from the same trace)
   */
  export (spans) {
    const appended = this._writer.append(spans)

    const { DD_TRACE_FLUSH_INTERVAL: flushInterval } = this.#config.flush

    if (flushInterval === 0) {
      try {
        this._writer.flush()
      } catch (err) {
        log.error('Failed to flush traces: %s', err.message)
      }
    } else if (this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        try {
          this._writer.flush()
        } catch (err) {
          log.error('Failed to flush traces on timer: %s', err.message)
        }
        this.#timer = undefined
      }, flushInterval)
      this.#timer.unref?.()
    }

    return appended
  }

  /**
   * Flushes any pending traces immediately. Clears the batch timer.
   * @param {Function} [done] - Callback when flush is complete
   */
  flush (done = () => {}) {
    clearTimeout(this.#timer)
    this.#timer = undefined
    try {
      this._writer.flush(done)
    } catch (err) {
      log.error('Failed to flush traces: %s', err.message)
      done()
    }
  }
}

module.exports = AgentlessExporter
