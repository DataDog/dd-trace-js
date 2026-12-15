'use strict'

const { Writable } = require('node:stream')
const { formatWithOptions } = require('node:util')

const { channel } = require('dc-polyfill')

const { LOG } = require('../../../../ext/formats')
const { SPAN_TYPE } = require('../../../../ext/tags')
const { storage } = require('../../../datadog-core')
const FinalFlushRequestTracker = require('../exporters/common/final-flush-request-tracker')
const request = require('../exporters/common/request')
const log = require('../log')
const Plugin = require('../plugins/plugin')

const MAX_BATCH_BYTES = 5 * 1024 * 1024
const MAX_BATCH_LOGS = 1000
const BATCH_FLUSH_INTERVAL = 1000
const FINAL_FLUSH_TIMEOUT = 60_000
const CONSOLE_METHOD_TO_STATUS = {
  error: 'error',
  warn: 'warn',
}
const TEST_OPTIMIZATION_SPAN_TYPES = new Set(['test', 'test_session_end', 'test_suite_end'])
const consoleConfigureCh = channel('ci:log-submission:console:configure')
const legacyStorage = storage('legacy')

/**
 * @returns {Error & { code: string }}
 */
function createFinalFlushTimeoutError () {
  return Object.assign(
    new Error('Timed out waiting for automatic log submission to flush'),
    { code: 'ERR_DD_LOG_SUBMISSION_FLUSH_TIMEOUT' }
  )
}

/**
 * @param {import('../config/config-base')} config
 * @returns {URL | void}
 */
function getLogSubmissionUrl (config) {
  if (config.DD_AGENTLESS_LOG_SUBMISSION_URL) {
    try {
      const url = new URL(config.DD_AGENTLESS_LOG_SUBMISSION_URL)
      if (url.protocol === 'http:' || url.protocol === 'https:') return url

      log.error('Unsupported automatic log submission URL protocol: %s', url.protocol)
    } catch {
      log.error('Could not parse DD_AGENTLESS_LOG_SUBMISSION_URL')
    }
    return
  }

  const hostname = `http-intake.logs.${config.agent.DD_SITE}`.toLowerCase()
  try {
    const url = new URL(`https://${hostname}`)
    if (url.hostname === hostname) return url
  } catch {}

  log.error('Could not parse automatic log submission site: %s', config.agent.DD_SITE)
}

/**
 * @param {unknown} config
 * @returns {import('../config/config-base')}
 */
function asTracerConfig (config) {
  return /** @type {import('../config/config-base')} */ (config)
}

/**
 * @param {import('../config/config-base')} config
 * @param {string} source
 */
function getLogSubmissionPath (config, source) {
  return `/api/v2/logs?${new URLSearchParams({ ddsource: source, service: config.resource.DD_SERVICE })}`
}

/**
 * @param {object | undefined} store
 */
function getTestOptimizationSpan (store) {
  const activeSpan = store?.span
  if (activeSpan && TEST_OPTIMIZATION_SPAN_TYPES.has(activeSpan.context().getTag(SPAN_TYPE))) {
    return activeSpan
  }

  // Child instrumentation spans replace store.span, so recover the enclosing test from their trace.
  const traceSpans = activeSpan?.context()._trace?.started
  if (traceSpans) {
    let nestedTestSuiteSpan
    for (const span of traceSpans) {
      const spanType = span.context().getTag(SPAN_TYPE)
      if (spanType === 'test') return span
      if (spanType === 'test_suite_end') nestedTestSuiteSpan = span
    }
    if (nestedTestSuiteSpan) return nestedTestSuiteSpan
  }

  const testSuiteSpan = store?.testSuiteSpan
  if (testSuiteSpan?.context().getTag(SPAN_TYPE) === 'test_suite_end') return testSuiteSpan
}

class LogSubmissionPlugin extends Plugin {
  static id = 'log-submission'

  /** @type {string[]} */
  #batch = []
  #batchBytes = 2
  #batchSource
  /** @type {import('../config/config-base') | undefined} */
  #config
  #logSubmissionUrl
  #requestTracker
  #timer
  #beforeExitHandler = () => this.#flushLogs()
  #createWinstonJsonFormat
  #getConsoleLogHolder = () => {
    if (!this._enabled ||
        !this.#logSubmissionUrl ||
        !this.#config?.isCiVisibility ||
        !this.#config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED) return

    const store = legacyStorage.getStore()
    if (store?.noop) return
    const span = getTestOptimizationSpan(store)
    if (!span) return

    const logHolder = {}
    this.tracer.inject(span, LOG, logHolder)
    return logHolder.dd ? logHolder : undefined
  }

  #winstonStreamClass
  // Winston formats records inside its transports, not at logger.write time, so (unlike Bunyan/Pino)
  // the instrumentation can't publish a post-format line. A Stream transport pipes format.json()
  // output through this Writable into the shared sender, reusing Winston's own cycle-safe serializer.
  #winstonOutput = new Writable({
    decodeStrings: false,
    write: (message, encoding, callback) => {
      this.#enqueueLog({ source: 'winston', message })
      callback()
    },
  })

  /**
   * @param {object} tracer
   * @param {unknown} tracerConfig
   */
  constructor (tracer, tracerConfig) {
    super(tracer, asTracerConfig(tracerConfig))
    this.#requestTracker = new FinalFlushRequestTracker(
      (done) => {
        this.#flushLogs()
        done?.()
      },
      createFinalFlushTimeoutError
    )

    // The main-module hook (configure) and the logger.js hook (add-transport) can fire in either
    // order depending on how Winston is required, so buffer loggers that arrive before configure.
    const pendingWinstonLoggers = new Set()
    const addWinstonTransport = (logger) => {
      if (!this.#winstonStreamClass || !this.#createWinstonJsonFormat) {
        pendingWinstonLoggers.add(logger)
        return
      }

      logger.add(new this.#winstonStreamClass({
        format: this.#createWinstonJsonFormat(),
        stream: this.#winstonOutput,
      }))
    }

    this.addSub('ci:log-submission:winston:configure', ({ StreamTransport, createJsonFormat }) => {
      this.#winstonStreamClass = StreamTransport
      this.#createWinstonJsonFormat = createJsonFormat

      for (const logger of pendingWinstonLoggers) {
        addWinstonTransport(logger)
      }
      pendingWinstonLoggers.clear()
    })

    this.addSub('ci:log-submission:winston:add-transport', addWinstonTransport)

    this.addSub('ci:log-submission:log', (payload) => {
      this.#enqueueLog(payload)
    })
    this.addSub('ci:log-submission:console', ({ args, logHolder, method }) => {
      let message
      try {
        message = formatWithOptions({}, ...args)
      } catch (error) {
        log.error('Could not format console log for automatic submission', error)
        return
      }

      this.#enqueueLog({
        source: 'nodejs',
        message: { dd: logHolder.dd, message, status: CONSOLE_METHOD_TO_STATUS[method] },
      })
    })
    this.addSub('ci:log-submission:flush', ({ onDone } = {}) => {
      if (!onDone) {
        this.#flushLogs()
        return
      }

      this.#requestTracker.flush(onDone, {
        deadline: Date.now() + FINAL_FLUSH_TIMEOUT,
      })
    })
  }

  /**
   * @param {boolean | (Record<string, unknown> & { enabled: boolean })} config
   */
  configure (config) {
    if (this._enabled) this.#flushLogs()

    const isEnabled = typeof config === 'boolean' ? config : config.enabled
    this.#config = isEnabled && typeof config !== 'boolean' ? asTracerConfig(config) : undefined
    this.#logSubmissionUrl = this.#config
      ? getLogSubmissionUrl(this.#config)
      : undefined
    super.configure(config)
    if (this._enabled &&
        this.#logSubmissionUrl &&
        this.#config?.isCiVisibility &&
        this.#config.DD_AGENTLESS_LOG_SUBMISSION_ENABLED) {
      consoleConfigureCh.publish({ getLogHolder: this.#getConsoleLogHolder })
    }

    const beforeExitHandlers = globalThis[Symbol.for('dd-trace')].beforeExitHandlers
    if (this._enabled) {
      beforeExitHandlers.add(this.#beforeExitHandler)
    } else {
      beforeExitHandlers.delete(this.#beforeExitHandler)
    }
  }

  /**
   * @param {{ source: string, message: string | Record<string, unknown> }} payload
   */
  #enqueueLog ({ source, message }) {
    if (!this.#logSubmissionUrl) return

    let serializedMessage
    try {
      serializedMessage = typeof message === 'string' ? message : JSON.stringify(message)
    } catch (error) {
      log.error('Could not serialize %s log for automatic submission', source, error)
      return
    }
    if (serializedMessage === undefined) return

    const messageBytes = Buffer.byteLength(serializedMessage)
    if (messageBytes + 2 > MAX_BATCH_BYTES) {
      log.error('Could not submit %s log because it exceeds the %d byte payload limit', source, MAX_BATCH_BYTES)
      return
    }

    if (this.#batch.length > 0 &&
        (this.#batchSource !== source || this.#batchBytes + messageBytes + 1 > MAX_BATCH_BYTES)) {
      this.#flushLogs()
      if (!this.#logSubmissionUrl) return
    }

    this.#batchSource = source
    if (this.#batch.length > 0) this.#batchBytes++
    this.#batch.push(serializedMessage)
    this.#batchBytes += messageBytes

    if (this.#batch.length === MAX_BATCH_LOGS || this.#batchBytes === MAX_BATCH_BYTES) {
      this.#flushLogs()
    } else if (this.#timer === undefined) {
      this.#timer = setTimeout(() => this.#flushLogs(), BATCH_FLUSH_INTERVAL)
      this.#timer.unref?.()
    }
  }

  #flushLogs () {
    clearTimeout(this.#timer)
    this.#timer = undefined

    const config = this.#config
    if (this.#batch.length === 0 || !this.#logSubmissionUrl || !config) return

    const source = this.#batchSource
    const data = `[${this.#batch.join(',')}]`
    this.#batch = []
    this.#batchBytes = 2
    this.#batchSource = undefined
    const options = {
      path: getLogSubmissionPath(config, source),
      method: 'POST',
      headers: {
        'DD-API-KEY': config.DD_API_KEY,
        'Content-Type': 'application/json',
      },
      url: this.#logSubmissionUrl,
    }
    // Test Optimization submits logs from test processes, where HTTP mocks can intercept them.
    if (config.isCiVisibility) options.bypassInterceptors = true

    try {
      this.#requestTracker.send(request, data, options, error => {
        if (error) log.error('Error submitting %s logs', source, error)
      })
    } catch (error) {
      this.#logSubmissionUrl = undefined
      log.error('Error submitting %s logs', source, error)
    }
  }
}

module.exports = LogSubmissionPlugin
