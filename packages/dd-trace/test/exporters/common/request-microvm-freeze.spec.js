'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const net = require('node:net')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')

describe('request while the MicroVM is frozen', () => {
  const retryDelay = 20
  let clock
  let lifecycle
  let onRetryScheduled
  let request
  let server
  let received
  let port

  /**
   * @param {boolean} microVm
   */
  function load (microVm = true) {
    const load = proxyquire.noPreserveCache()
    lifecycle = load('../../../src/microvm-lifecycle', {
      './serverless': { IS_AWS_LAMBDA_MICROVM: microVm },
    })
    request = load('../../../src/exporters/common/request', {
      '../../microvm-lifecycle': lifecycle,
      '../../serverless': { IS_AWS_LAMBDA_MICROVM: microVm },
      './retry': {
        ...require('../../../src/exporters/common/retry'),
        getRetryDelay: () => {
          onRetryScheduled?.()
          return retryDelay
        },
      },
    })
  }

  /**
   * @param {object} [options]
   * @returns {Promise<{ error: Error | null, result: string | null | undefined }>}
   */
  function send (options) {
    return new Promise(resolve => {
      request('payload', { url: `http://127.0.0.1:${port}`, path: '/', method: 'POST', ...options }, (error, result) => {
        resolve({ error, result })
      })
    })
  }

  /**
   * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler
   */
  async function listen (handler) {
    received = []
    server = http.createServer((req, res) => {
      received.push(req.url)
      handler(req, res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    port = server.address().port
  }

  beforeEach(() => load())

  afterEach(() => {
    clock?.restore()
    clock = undefined
    onRetryScheduled = undefined
    server?.closeAllConnections()
    server?.close()
    server = undefined
  })

  it('refuses to send while frozen and sends again after the thaw', async () => {
    await listen((req, res) => res.end('OK'))
    lifecycle.freeze()

    const frozen = await send()

    assert.strictEqual(frozen.error.code, 'ERR_DD_MICROVM_FROZEN')
    assert.deepStrictEqual(received, [])

    lifecycle.thaw()
    const thawed = await send()

    assert.strictEqual(thawed.error, null)
    assert.strictEqual(thawed.result, 'OK')
    assert.deepStrictEqual(received, ['/'])
  })

  it('aborts a request in flight at the freeze without retrying it', async () => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await listen(() => {})
    const response = send()
    const [serverRequest] = await once(server, 'request')

    lifecycle.freeze()
    const [{ error }] = await Promise.all([response, once(serverRequest.socket, 'close')])
    lifecycle.thaw()
    await clock.tickAsync(retryDelay)

    assert.strictEqual(error.code, 'ERR_DD_MICROVM_FROZEN')
    assert.deepStrictEqual(received, ['/'])
  })

  it('cancels a pending retry at the freeze so it never sends after the thaw', async () => {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // A port with no listener makes the first attempt fail with a retriable ECONNREFUSED.
    const probe = net.createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    port = probe.address().port
    await new Promise(resolve => probe.close(resolve))

    const retryScheduled = new Promise(resolve => { onRetryScheduled = resolve })
    let outcome
    send().then(result => { outcome = result })
    await retryScheduled

    lifecycle.freeze()
    await Promise.resolve()

    assert.strictEqual(outcome?.error.code, 'ERR_DD_MICROVM_FROZEN', 'the pending retry reports frozen at the freeze')

    await listen((req, res) => res.end('OK'))
    lifecycle.thaw()
    await clock.tickAsync(retryDelay)
    const followUp = await send()

    assert.strictEqual(followUp.result, 'OK')
    assert.deepStrictEqual(received, ['/'], 'only the follow-up request reaches the server')
  })

  it('keeps in-flight requests outside a MicroVM', async () => {
    load(false)
    await listen((req, res) => setTimeout(() => res.end('OK'), 50))
    const response = send()
    await once(server, 'request')

    // Unreachable through the proxy outside a MicroVM; proves no request is tracked for cancellation.
    lifecycle.freeze()
    lifecycle.thaw()
    const { error, result } = await response

    assert.strictEqual(error, null)
    assert.strictEqual(result, 'OK')
  })
})
