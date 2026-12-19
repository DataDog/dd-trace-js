'use strict'

const { setImmediate } = require('node:timers/promises')

const log = require('../../../dd-trace/src/log')
const { FIPS_MODE_ENABLED } = require('../fips')
const { getAPIKey } = require('./api-key')
const { isExtensionRunning } = require('./extension')
const { getEnhancedMetricTags } = require('./enhanced-metrics')
const { writeMetricToStdout } = require('./metric-log')
const { Distribution } = require('./model')
const { LambdaDogStatsD } = require('./dogstatsd')

const METRICS_BATCH_SEND_INTERVAL = 10_000
const HISTORICAL_METRICS_THRESHOLD_HOURS = 4 * 60 * 60 * 1000

/**
 * @typedef {object} MetricsConfig
 * @property {boolean} shouldRetryMetrics Retry the final private API batch.
 * @property {string} apiKey Plaintext API key.
 * @property {string} apiKeyKMS Encrypted API key.
 * @property {string} apiKeySecretARN Secret containing the API key.
 * @property {string} siteURL Datadog site.
 * @property {boolean} logForwarding Send custom metrics through stdout without an extension.
 * @property {boolean} enhancedMetrics Emit enhanced Lambda metrics.
 * @property {string} [datadogLambdaVersion] Raw published shim version.
 */

class MetricsListener {
  #config
  #kmsClient
  #tracer
  #currentProcessor
  #apiKey
  #statsDClient
  #isExtensionRunning
  #globalTags = []

  /**
   * @param {{ decrypt(key: string): Promise<string> }} kmsClient Source wrapper-time KMS service.
   * @param {MetricsConfig} config Normalized Lambda wrapper configuration.
   * @param {{ dogstatsd?: { flush(): void } }} [tracer] Initialized tracer; absent in metrics-only mode.
   */
  constructor (kmsClient, config, tracer) {
    this.#kmsClient = kmsClient
    this.#config = config
    this.#tracer = tracer
    this.#statsDClient = new LambdaDogStatsD()
  }

  /**
   * @param {unknown} event Invocation event, unused by the source listener.
   * @param {import('./enhanced-metrics').MetricContext} [context] Lambda context.
   */
  async onStartInvocation (event, context) {
    if (this.#isExtensionRunning === undefined) {
      this.#isExtensionRunning = await isExtensionRunning()
      log.debug('Extension present: %s', this.#isExtensionRunning)
    }
    if (this.#isExtensionRunning) {
      this.#globalTags = this.#getGlobalTags(context)
      return
    }
    if (this.#config.logForwarding) return
    // Resolve temporary AWS credentials on first invocation, never during proactive initialization.
    this.#apiKey ??= getAPIKey(this.#config, this.#kmsClient)
    this.#currentProcessor = this.#createProcessor(this.#apiKey)
  }

  async onCompleteInvocation () {
    // Independent, best effort public flush precedes the awaited private pipeline, as in shim #873.
    try {
      const dogstatsd = this.#tracer?.dogstatsd
      if (typeof dogstatsd?.flush === 'function') dogstatsd.flush()
    } catch (error) {
      log.debug('Unable to flush tracer metrics: %s', error)
    }
    try {
      if (this.#currentProcessor !== undefined) {
        const processor = await this.#currentProcessor
        // Pending distribution callbacks must run before the final API batch is collected.
        await setImmediate()
        await processor.flush()
      }
      if (this.#isExtensionRunning) await this.#statsDClient.flush()
    } catch (error) {
      if (error instanceof Error) log.error('failed to flush metrics: %s', error)
    }
    // DD_LOCAL_TESTING was explicitly retired; no extension-local Flush endpoint is carried forward.
    this.#currentProcessor = undefined
  }

  /**
   * @param {string} name Metric name.
   * @param {number} value Metric value.
   * @param {Date} metricTime Point timestamp.
   * @param {boolean} forceAsync Force stdout when the extension is absent.
   * @param {...string} tags Metric tags.
   */
  sendDistributionMetricWithDate (name, value, metricTime, forceAsync, ...tags) {
    if (this.#isExtensionRunning) {
      if (new Date(Date.now() - HISTORICAL_METRICS_THRESHOLD_HOURS) > metricTime) {
        log.warn('Timestamp %s is older than 4 hours, not submitting metric %s', metricTime.toISOString(), name)
        return
      }
      this.#statsDClient.distribution(name, value, metricTime.getTime() / 1000, tags)
      return
    }
    if (this.#config.logForwarding || forceAsync) {
      writeMetricToStdout(name, value, metricTime, tags)
      return
    }
    if (FIPS_MODE_ENABLED) {
      log.debug('FIPS mode is enabled, so sending metrics via the Datadog API is not possible. %s',
        '(1) Install the extension, (2) enable log forwarding, or (3) disable FIPS mode.')
      return
    }
    if (this.#globalTags?.length > 0) tags = [...tags, ...this.#globalTags]
    const distribution = new Distribution(name, [{ timestamp: metricTime, value }], ...tags)
    if (!this.#apiKey) {
      log.error('api key not configured, see https://dtdg.co/sls-node-metrics')
      return
    }
    if (this.#currentProcessor === undefined) {
      log.error("can't send metrics, datadog lambda handler not set up.")
    } else {
      this.#currentProcessor.then(processor => processor.addMetric(distribution))
    }
  }

  /**
   * @param {string} name Metric name.
   * @param {number} value Metric value.
   * @param {boolean} forceAsync Force stdout when the extension is absent.
   * @param {...string} tags Metric tags.
   */
  sendDistributionMetric (name, value, forceAsync, ...tags) {
    this.sendDistributionMetricWithDate(name, value, new Date(), forceAsync, ...tags)
  }

  /** @param {Promise<string>} apiKey Lazily resolved API key. */
  async #createProcessor (apiKey) {
    const { APIClient } = require('./api')
    const { Processor } = require('./processor')
    const key = await apiKey
    const client = new APIClient(key, `https://api.${this.#config.siteURL}`)
    const processor = new Processor(client, METRICS_BATCH_SEND_INTERVAL, this.#config.shouldRetryMetrics)
    processor.startProcessing()
    return processor
  }

  /**
   * @param {import('./enhanced-metrics').MetricContext} [context] Lambda context.
   * @returns {string[]} Tags for the source extension path.
   */
  #getGlobalTags (context) {
    const tags = getEnhancedMetricTags(context, this.#config.datadogLambdaVersion)
    if (context?.invokedFunctionArn) {
      const parts = context.invokedFunctionArn.split(':')
      if (parts.length > 7) parts.pop()
      tags.push(`function_arn:${parts.join(':')}`)
    }
    return tags
  }
}

module.exports = { MetricsListener }
