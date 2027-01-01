'use strict'

/* eslint-disable n/no-unsupported-features/node-builtins */
// Only loaded on runtimes whose servers take Fetch API handlers.

// The HTTP plugin consumes this small ServerResponse contract, not a Node socket.
class ResponseAdapter {
  headers = new Headers()
  headersChanged = false
  statusCode = 200

  /**
   * @param {number} statusCode
   * @param {Record<string, string>} [headers]
   */
  writeHead (statusCode, headers) {
    this.statusCode = statusCode
    if (headers) this.headers = new Headers(headers)
  }

  /** @param {string} [body] */
  end (body) {
    const { headers, statusCode } = this
    if (statusCode === 204 || statusCode === 205 || statusCode === 304) {
      body = undefined
      headers.delete('content-length')
    }
    this.blockingResponse = new Response(body, { headers, status: statusCode })
    this.headersSent = true
  }

  getHeaderNames () {
    return [...this.headers.keys()]
  }

  getHeaders () {
    return Object.fromEntries(this.headers)
  }

  /** @param {string} name */
  removeHeader (name) {
    this.headers.delete(name)
  }

  /** @param {string} name */
  getHeader (name) {
    return this.headers.get(name) ?? undefined
  }

  /**
   * @param {string} name
   * @param {string} value
   */
  setHeader (name, value) {
    if (this.getHeader(name) === value) return
    if (!this.headersChanged) {
      this.headers = new Headers(this.headers)
      this.headersChanged = true
    }
    this.headers.set(name, value)
  }
}

module.exports = ResponseAdapter
