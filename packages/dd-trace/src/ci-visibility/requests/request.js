'use strict'

const http = require('http')
const zlib = require('zlib')

const { storage } = require('../../../../datadog-core')
const log = require('../../log')
const { httpAgent, httpsAgent } = require('../../exporters/common/agents')
const { getHttpClient } = require('../../exporters/common/http-clients')
const {
  RATE_LIMIT_MAX_WAIT_MS,
  isRetriableNetworkError,
  singleJitteredDelay,
} = require('../../exporters/common/retry')
const { parseUrl } = require('../../exporters/common/url')
const { applyGlobalAgentHttpProxy, getHttpsProxyAgent } = require('../../exporters/common/proxy')
const { getRateLimitResetDelay } = require('./rate-limit')

const legacyStorage = storage('legacy')

/**
 * Simplified HTTP request for test optimization (library config). Uses common HTTP agents.
 * Retries: 429 (with Retry-After or X-RateLimit-Reset, max 30s wait),
 * >=500 and transient network errors (5–7.5s delay with jitter). Max one retry.
 * Destroys connections on errors to prevent reuse of bad connections. Preserves
 * original status code across retries for telemetry.
 *
 * Retry timers stay ref'd. Test-runner plugins block the suite via
 * `delay: true` channels until this callback fires; an unref'd retry would
 * let the host exit first and the suite would never run.
 *
 * @param {string} data - Request body (e.g. JSON string)
 * @param {object} options - { url, path?, method?, headers?, timeout? } (may be mutated)
 * @param {Function} callback - (err, res, statusCode) => void
 */
function request (data, options, callback) {
  const headers = options.headers ? { ...options.headers } : {}
  headers['Content-Length'] = Buffer.byteLength(data, 'utf8')

  const opts = { ...options, method: options.method || 'POST', headers }

  if (opts.url) {
    const url = parseUrl(opts.url)
    if (url.protocol === 'unix:') {
      opts.socketPath = url.pathname
    } else {
      opts.path ??= url.path
      opts.protocol = url.protocol
      opts.hostname = url.hostname
      opts.port = url.port
    }
  }

  const timeout = opts.timeout || 2000
  const isSecure = opts.protocol === 'https:'
  const client = getHttpClient(opts.protocol)

  if (!opts.socketPath) {
    opts.agent = isSecure ? httpsAgent : httpAgent
  }

  const hasApiKey = headers['dd-api-key'] !== undefined || headers['DD-API-KEY'] !== undefined
  try {
    if (hasApiKey && isSecure) {
      opts.agent = getHttpsProxyAgent(opts, opts.agent, true)
    } else if (!isSecure) {
      applyGlobalAgentHttpProxy(opts)
    }
  } catch (error) {
    callback(error)
    return
  }

  let hasRetried = false
  let firstStatusCode = null
  let settled = false

  const finish = (err, res, statusCode) => {
    if (settled) return
    settled = true
    callback(err, res, statusCode)
  }

  const makeRequest = () => {
    if (settled) return
    legacyStorage.run({ noop: true }, () => {
      let attemptSettled = false

      const req = client.request(opts, (res) => {
        // Capture non-2xx status code as soon as we see it so telemetry preserves it if the retry
        // fails with a network error (no HTTP response) before 'end' fires
        if (res.statusCode >= 400 && firstStatusCode === null) {
          firstStatusCode = res.statusCode
        }

        const chunks = []

        res.setTimeout(timeout, handleTimeout)

        res.on('data', chunk => {
          chunks.push(chunk)
        })

        res.once('aborted', () => {
          const abortError = Object.assign(new Error('Response aborted'), { code: 'ECONNRESET' })
          handleRequestError(abortError)
        })

        res.once('error', handleRequestError)

        res.once('end', () => {
          if (attemptSettled || settled) return
          attemptSettled = true

          const buffer = Buffer.concat(chunks)

          if (res.statusCode >= 200 && res.statusCode <= 299) {
            const isGzip = res.headers['content-encoding'] === 'gzip'
            if (isGzip) {
              zlib.gunzip(buffer, (err, result) => {
                if (err) {
                  log.error('Could not gunzip response: %s', err.message)
                  finish(err, null, res.statusCode)
                } else {
                  finish(null, result.toString(), res.statusCode)
                }
              })
            } else {
              finish(null, buffer.toString(), res.statusCode)
            }
            return
          }

          if (res.statusCode === 429 && !hasRetried) {
            const waitMs = getRateLimitResetDelay(res.headers)

            if (Number.isFinite(waitMs) && waitMs <= RATE_LIMIT_MAX_WAIT_MS) {
              hasRetried = true
              setTimeout(makeRequest, waitMs)
              return
            }

            if (!Number.isFinite(waitMs) || waitMs > RATE_LIMIT_MAX_WAIT_MS) {
              log.debug('Rate limited (429): drop payload (wait %sms > %sms or invalid header)',
                Number.isFinite(waitMs) ? waitMs : 'N/A', RATE_LIMIT_MAX_WAIT_MS)
            }
          } else if (res.statusCode >= 500 && !hasRetried) {
            try {
              if (req.socket) req.socket.destroy()
            } catch {
              // ignore
            }
            hasRetried = true
            setTimeout(makeRequest, singleJitteredDelay())
            return
          }

          const error = buildError(res, buffer, opts)
          // Use original status code if this is a failed retry
          finish(error, null, firstStatusCode === null ? res.statusCode : firstStatusCode)
        })
      })

      function handleRequestError (err) {
        if (attemptSettled || settled) return
        attemptSettled = true

        try {
          if (req?.socket) req.socket.destroy()
        } catch {
          // ignore
        }

        // Retry on retriable network errors
        if (!hasRetried && isRetriableNetworkError(err)) {
          hasRetried = true
          setTimeout(makeRequest, singleJitteredDelay())
          return
        }

        // Pass original status code (if any) for accurate telemetry
        finish(err, null, firstStatusCode)
      }

      function handleTimeout () {
        if (attemptSettled || settled) return
        const timeoutError = Object.assign(new Error(`Request timed out after ${timeout}ms`), {
          code: 'ETIMEDOUT',
        })
        try {
          req?.destroy(timeoutError)
        } catch {
          // ignore
        }
        handleRequestError(timeoutError)
      }

      req.once('error', handleRequestError)
      req.setTimeout(timeout, handleTimeout)

      req.write(data, 'utf8')
      req.end()
    })
  }

  makeRequest()
}

/**
 * @param {object} res - IncomingMessage
 * @param {Buffer} buffer - Response body
 * @param {object} options - Request options
 * @returns {Error}
 */
function buildError (res, buffer, options) {
  let errorMessage = ''
  try {
    const fullUrl = new URL(
      options.path,
      options.url || options.hostname || `http://localhost:${options.port}`
    ).href
    errorMessage = `Error from ${fullUrl}: ${res.statusCode} ${http.STATUS_CODES[res.statusCode]}.`
  } catch {
    // ignore
  }

  const responseData = buffer.toString()
  if (responseData) {
    errorMessage += ` Response from the endpoint: "${responseData}"`
  }

  const error = new log.NoTransmitError(errorMessage)
  error.status = res.statusCode
  return error
}

module.exports = request
