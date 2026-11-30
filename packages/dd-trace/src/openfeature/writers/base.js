'use strict'

const { channel } = require('dc-polyfill')

const request = require('../../exporters/common/request')

const log = require('../../log')
const { isFrozenError } = require('../../microvm-lifecycle')
const tracerVersion = require('../../../../../package.json').version

const identityRefreshChannel = channel('datadog:identity:refresh')

const EVP_ORIGIN_HEADERS = {
  'DD-EVP-ORIGIN': 'dd-trace-js',
  'DD-EVP-ORIGIN-VERSION': tracerVersion,
}

/**
 * @typedef {object} BaseFFEWriterOptions
 * @property {number} [interval] - Flush interval in milliseconds
 * @property {number} [timeout] - Request timeout in milliseconds
 * @property {object} config - Tracer configuration object
 * @property {string} endpoint - API endpoint path
 * @property {URL} [agentUrl] - Initial delivery URL
 * @property {number} [payloadSizeLimit] - Maximum payload size in bytes
 * @property {number} [eventSizeLimit] - Maximum individual event size in bytes
 * @property {object} [headers] - Additional HTTP headers
 * @property {(error: Error, statusCode?: number) => string} [formatError] - Optional delivery error redaction
 */

/**
 * @typedef {object} WriterRoute
 * @property {URL} url - Route base URL
 * @property {string} endpoint - Route endpoint
 * @property {object} headers - Route-specific headers
 * @property {import('node:https').Agent} [agent] - Optional HTTPS proxy agent
 * @property {Function} [onFallback] - Called after direct fallback becomes active
 * @property {Function} [onUnavailable] - Called after the local route becomes unavailable
 */

/**
 * @typedef {object} ActiveWriterRoute
 * @property {URL} url - Route base URL
 * @property {string} endpoint - Route endpoint
 * @property {object} requestOptions - HTTP request options
 * @property {Function} [onFallback] - Called after direct fallback becomes active
 * @property {Function} [onUnavailable] - Called after the local route becomes unavailable
 */

/**
 * Tests whether a local route definitively rejected an event batch.
 *
 * @param {Error | null} error - Request error
 * @param {number | undefined} statusCode - HTTP response status
 */
function isSafeToReplay (error, statusCode) {
  return error?.code === 'EAI_AGAIN' || error?.code === 'ECONNREFUSED' ||
    error?.code === 'ENOENT' || error?.code === 'ENOTFOUND' ||
    statusCode === 404 || statusCode === 405
}

/**
 * Tests whether a local route failed without an authoritative HTTP response.
 *
 * @param {Error | null} error - Request error
 * @param {number | undefined} statusCode - HTTP response status
 */
function isTransportFailure (error, statusCode) {
  // SDK backpressure says nothing about the local receiver's health.
  return error !== null && error !== undefined && statusCode === undefined &&
    error.code !== 'ERR_DD_REQUEST_BUFFER_FULL'
}

/**
 * Tests whether an HTTP response should move only future Agentless batches.
 *
 * @param {number | undefined} statusCode - HTTP response status
 */
function shouldSwitchFutureRoute (statusCode) {
  return statusCode === 403 || statusCode === 429 || statusCode >= 500 && statusCode < 600
}

/**
 * Base writer for Feature Flagging and Experimentation event delivery.
 * @class BaseFFEWriter
 */
class BaseFFEWriter {
  #destroyer
  #formatError
  /**
   * @param {BaseFFEWriterOptions} options - Writer configuration options
   */
  constructor ({
    interval, timeout, config, endpoint, agentUrl, payloadSizeLimit, eventSizeLimit, headers, formatError,
  }) {
    this.#formatError = formatError
    this._interval = interval ?? 1000
    this._timeout = timeout ?? 5000

    this._buffer = []
    this._bufferLimit = 1000
    this._bufferSize = 0

    this._config = config
    this._endpoint = endpoint
    this._baseUrl = agentUrl ?? config.url
    this._payloadSizeLimit = payloadSizeLimit
    this._eventSizeLimit = eventSizeLimit
    this._headers = headers || {}
    this._fallbackRoute = undefined

    this._requestOptions = {
      headers: {
        ...this._headers,
        ...EVP_ORIGIN_HEADERS,
        'Content-Type': 'application/json',
      },
      method: 'POST',
      retry: false,
      timeout: this._timeout,
      url: this._baseUrl,
      path: this._endpoint,
    }

    this._periodic = setInterval(() => {
      this.flush()
    }, this._interval)
    this._periodic.unref?.()

    const destroyer = this.destroy.bind(this)
    globalThis[Symbol.for('dd-trace')].beforeExitHandlers.add(destroyer)

    this.#destroyer = destroyer
    this._droppedEvents = 0
    identityRefreshChannel.subscribe(this.#onIdentityRefresh)
  }

  // Events buffered before a MicroVM snapshot would be sent once per clone.
  #onIdentityRefresh = () => {
    this._buffer = []
    this._bufferSize = 0
  }

  /**
   * Appends an event array to the buffer
   * @param {Array | object} events - Event object(s) to append to buffer
   */
  append (events) {
    const eventArray = Array.isArray(events) ? events : [events]

    for (const event of eventArray) {
      if (this._buffer.length >= this._bufferLimit) {
        log.warn('%s event buffer full (limit is %d), dropping event', this.constructor.name, this._bufferLimit)
        this._droppedEvents++
        continue
      }

      let eventSizeBytes
      try {
        eventSizeBytes = Buffer.byteLength(JSON.stringify(event))
      } catch {
        log.warn('%s could not serialize an event, dropping event', this.constructor.name)
        this._droppedEvents++
        continue
      }

      // Check individual event size limit if configured
      if (this._eventSizeLimit && eventSizeBytes > this._eventSizeLimit) {
        log.warn('%s event size %d bytes exceeds limit %d, dropping event',
          this.constructor.name, eventSizeBytes, this._eventSizeLimit)
        this._droppedEvents++
        continue
      }

      // Check if adding this event would exceed payload size limit if configured
      if (this._payloadSizeLimit && this._bufferSize + eventSizeBytes > this._payloadSizeLimit) {
        log.debug('%s buffer size would exceed %d bytes, flushing first', this.constructor.name, this._payloadSizeLimit)
        this.flush()
      }

      this._bufferSize += eventSizeBytes
      this._buffer.push(event)
    }
  }

  /**
   * Flushes all buffered events to the agent
   */
  flush () {
    if (this._buffer.length === 0) {
      return
    }
    const events = this._buffer
    this._buffer = []
    this._bufferSize = 0

    let payload
    try {
      payload = this._encode(this.makePayload(events))
    } catch {
      log.warn('%s could not encode %d events, dropping batch', this.constructor.name, events.length)
      this._droppedEvents += events.length
      return
    }

    // Keep byte counting behind the debug callback because payloads can be several megabytes.
    // eslint-disable-next-line eslint-rules/eslint-log-printf-style
    log.debug(() => `${this.constructor.name} flushing ${events.length} events (${Buffer.byteLength(payload)} bytes)`)
    this._sendPayload(payload, events.length)
  }

  /**
   * Override in subclass to customize payload structure
   * @param {Array} events - Array of events to be sent
   * @returns {object} Formatted payload
   */
  makePayload (events) {
    // Override in subclass
    return events
  }

  /**
   * Cleans up resources and flushes remaining events
   */
  destroy () {
    if (this.#destroyer) {
      log.debug('%s stopping with %d buffered events; final flush requested without awaiting delivery',
        this.constructor.name, this._buffer.length)
      clearInterval(this._periodic)
      identityRefreshChannel.unsubscribe(this.#onIdentityRefresh)
      this.flush()
      globalThis[Symbol.for('dd-trace')].beforeExitHandlers.delete(this.#destroyer)
      this.#destroyer = undefined

      if (this._droppedEvents > 0) {
        log.warn(
          '%s dropped %d events (buffer capacity, size limits, serialization or delivery failures)',
          this.constructor.name,
          this._droppedEvents
        )
      }
    }
  }

  /**
   * @private
   * @param {Array<object>} payload - Payload to encode
   */
  _encode (payload) {
    return JSON.stringify(payload)
  }

  /**
   * Sends one encoded event batch through a snapshot of the selected routes.
   *
   * @protected
   * @param {string} payload - Encoded event batch
   * @param {number} eventCount - Event count
   * @param {(delivered: boolean) => void} [onComplete] - Final outcome after any safe fallback attempt
   */
  _sendPayload (payload, eventCount, onComplete) {
    const route = this.#createActiveRoute()
    this.#sendRequest(payload, eventCount, route, this._fallbackRoute, onComplete)
  }

  /**
   * Applies the active route and an optional direct fallback route.
   *
   * @param {WriterRoute} route - Active route
   * @param {WriterRoute} [fallbackRoute] - Direct fallback route
   */
  _setRoutes (route, fallbackRoute) {
    this.#activateRoute(this.#createRoute(route))
    this._fallbackRoute = fallbackRoute ? this.#createRoute(fallbackRoute) : undefined
  }

  /**
   * Creates request state for a configured writer route.
   *
   * @param {WriterRoute} route - Configured route
   * @returns {ActiveWriterRoute} Active route state
   */
  #createRoute (route) {
    const requestOptions = {
      headers: {
        ...route.headers,
        ...EVP_ORIGIN_HEADERS,
        'Content-Type': 'application/json',
      },
      method: 'POST',
      retry: false,
      timeout: this._timeout,
      url: route.url,
      path: route.endpoint,
    }
    if (route.agent) requestOptions.agent = route.agent

    return {
      url: route.url,
      endpoint: route.endpoint,
      requestOptions,
      onFallback: route.onFallback,
      onUnavailable: route.onUnavailable,
    }
  }

  /**
   * Captures the current route for one event batch.
   *
   * @returns {ActiveWriterRoute} Active route state
   */
  #createActiveRoute () {
    return {
      url: this._baseUrl,
      endpoint: this._endpoint,
      requestOptions: this._requestOptions,
      onFallback: this._onFallback,
      onUnavailable: this._onUnavailable,
    }
  }

  /**
   * Makes a route active for future event batches.
   *
   * @param {ActiveWriterRoute} route - Route state
   */
  #activateRoute (route) {
    this._baseUrl = route.url
    this._endpoint = route.endpoint
    this._requestOptions = route.requestOptions
    this._onFallback = route.onFallback
    this._onUnavailable = route.onUnavailable
  }

  /**
   * Sends an encoded batch once per route and applies safe local fallback semantics.
   *
   * @param {string} payload - Encoded event batch
   * @param {number} eventCount - Event count
   * @param {ActiveWriterRoute} route - Selected route
   * @param {ActiveWriterRoute} [fallbackRoute] - Direct fallback route
   * @param {(delivered: boolean) => void} [onComplete] - True only for a successful final response
   */
  #sendRequest (payload, eventCount, route, fallbackRoute, onComplete) {
    request(payload, route.requestOptions, (error, response, statusCode) => {
      // A send refused by the MicroVM snapshot freeze says nothing about the route. Switching or
      // disabling it here would be copied into every clone.
      if (isFrozenError(error)) {
        onComplete?.(false)
        return
      }
      const errorMessage = error && (this.#formatError
        ? this.#formatError(error, statusCode)
        : error.message)
      if (fallbackRoute && isSafeToReplay(error, statusCode)) {
        log.debug(
          '%s switching from %s to direct intake after definitive rejection',
          this.constructor.name,
          route.url.origin
        )
        if (this._requestOptions === route.requestOptions) {
          this.#activateRoute(fallbackRoute)
          this._fallbackRoute = undefined
          route.onFallback?.()
        }
        this.#sendRequest(payload, eventCount, fallbackRoute, undefined, onComplete)
        return
      }

      if (fallbackRoute && isTransportFailure(error, statusCode)) {
        log.debug(
          '%s switching future batches from %s to direct intake after an ambiguous failure without replay',
          this.constructor.name,
          route.url.origin
        )
        if (this._requestOptions === route.requestOptions) {
          this.#activateRoute(fallbackRoute)
          this._fallbackRoute = undefined
          route.onFallback?.()
        }
        this.#logDropped(route, eventCount, error, errorMessage, statusCode)
        onComplete?.(false)
        return
      }

      if (fallbackRoute && shouldSwitchFutureRoute(statusCode)) {
        log.debug(
          '%s switching future batches from %s to direct intake after status %d without replay',
          this.constructor.name,
          route.url.origin,
          statusCode
        )
        if (this._requestOptions === route.requestOptions) {
          this.#activateRoute(fallbackRoute)
          this._fallbackRoute = undefined
          route.onFallback?.()
        }
        this.#logDropped(route, eventCount, error, errorMessage, statusCode)
        onComplete?.(false)
        return
      }

      if (
        !fallbackRoute &&
        this._requestOptions === route.requestOptions &&
        route.onUnavailable &&
        (isSafeToReplay(error, statusCode) ||
          isTransportFailure(error, statusCode) ||
          shouldSwitchFutureRoute(statusCode))
      ) {
        route.onUnavailable()
        this.#logDropped(route, eventCount, error, errorMessage, statusCode)
        onComplete?.(false)
        return
      }

      const delivered = !error && statusCode >= 200 && statusCode < 300
      if (delivered) {
        log.debug('%s accepted %d events at %s (%s, status %d); downstream delivery is not observed',
          this.constructor.name, eventCount, route.url.origin,
          // An Agent URL path prefix precedes the EVP path, so the route type cannot be read from its start.
          route.endpoint.includes('/evp_proxy/') ? 'Agent/local EVP handoff' : 'HTTP receiver', statusCode)
      } else {
        this.#logDropped(route, eventCount, error, errorMessage, statusCode)
      }
      onComplete?.(delivered)
    })
  }

  /**
   * Batches are not retried after a failed final attempt, so the failure log states the loss.
   *
   * @param {ActiveWriterRoute} route - Route that failed
   * @param {number} eventCount - Event count in the dropped batch
   * @param {Error | null} error - Request error
   * @param {string | null | undefined} errorMessage - Redacted request error
   * @param {number | undefined} statusCode - HTTP response status
   */
  #logDropped (route, eventCount, error, errorMessage, statusCode) {
    if (error) {
      log.error('%s failed to send %d events to %s (status=%s, cause=%s); events dropped',
        this.constructor.name, eventCount, route.url.origin, statusCode ?? 'none', errorMessage)
    } else {
      log.warn('%s events request to %s returned status %d; %d events were dropped',
        this.constructor.name, route.url.origin, statusCode, eventCount)
    }
  }
}

module.exports = BaseFFEWriter
