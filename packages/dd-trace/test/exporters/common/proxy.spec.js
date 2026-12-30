'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const { once } = require('node:events')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

require('../../setup/core')

const { getHttpsProxyAgent } = require('../../../src/exporters/common/proxy')
const { settings } = require('../../../src/exporters/common/settings')

const httpsRequest = https.request
const proxyEnvironmentNames = [
  'ALL_PROXY',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'all_proxy',
  'https_proxy',
  'http_proxy',
  'no_proxy',
]

describe('HTTPS proxy agent selection', () => {
  let originalEnvironment

  beforeEach(() => {
    originalEnvironment = new Map()
    for (const name of proxyEnvironmentNames) {
      originalEnvironment.set(name, process.env[name])
      delete process.env[name]
    }
  })

  afterEach(() => {
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  it('routes an HTTPS request through the standard proxy', async () => {
    const proxy = http.createServer()
    let resolveTarget
    let proxySocket
    const target = new Promise(resolve => {
      resolveTarget = resolve
    })
    proxy.once('connect', (request, socket) => {
      proxySocket = socket
      resolveTarget(request.url)
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')

    const directAgent = new https.Agent({ keepAlive: true, maxSockets: 4 })
    const { port } = proxy.address()
    process.env.https_proxy = `http://127.0.0.1:${port}`
    const agent = getHttpsProxyAgent('https://intake.example/path', directAgent)
    const request = httpsRequest({
      agent,
      hostname: 'intake.example',
      method: 'POST',
      path: '/path',
      port: 443,
    })
    request.on('error', () => {})
    request.end()

    try {
      assert.strictEqual(await target, 'intake.example:443')
    } finally {
      request.destroy()
      directAgent.destroy()
      agent.destroy()
      proxySocket?.destroy()
      proxy.closeAllConnections()
      await new Promise(resolve => proxy.close(resolve))
    }
  })

  it('honors NO_PROXY', () => {
    process.env.HTTPS_PROXY = 'http://proxy.example:8202'
    process.env.NO_PROXY = 'intake.example'
    const directAgent = new https.Agent()

    try {
      assert.strictEqual(
        getHttpsProxyAgent({
          protocol: 'https:',
          hostname: 'intake.example',
          port: 443,
        }, directAgent),
        directAgent
      )
    } finally {
      directAgent.destroy()
    }
  })

  it('supports wrappers that instantiate http.ClientRequest for HTTPS targets', () => {
    process.env.HTTPS_PROXY = 'http://proxy.example:8202'
    const directAgent = new https.Agent()
    const agent = getHttpsProxyAgent('https://intake.example/path', directAgent)
    sinon.stub(agent, 'addRequest')
    let request

    try {
      request = new http.ClientRequest({
        agent,
        hostname: 'intake.example',
        path: '/',
        protocol: 'https:',
        _defaultAgent: https.globalAgent,
      })
      request.on('error', () => {})
    } finally {
      request?.destroy()
      directAgent.destroy()
      agent.destroy()
    }
  })

  it('honors NO_PROXY for IPv6 targets', () => {
    process.env.HTTPS_PROXY = 'http://proxy.example:8202'
    process.env.NO_PROXY = '[::1]'
    const directAgent = new https.Agent()
    const targets = [
      'https://[::1]:443/path',
      new URL('https://[::1]:443/path'),
      { protocol: 'https:', hostname: '::1', port: 443 },
    ]

    try {
      for (const target of targets) {
        assert.strictEqual(getHttpsProxyAgent(target, directAgent), directAgent)
      }
    } finally {
      directAgent.destroy()
    }
  })

  it('reuses proxy agents without merging direct agent pools', () => {
    process.env.HTTPS_PROXY = 'http://proxy.example:8202'
    const payloadAgent = new https.Agent({ keepAlive: true, maxSockets: 16 })
    const mediaAgent = new https.Agent({ keepAlive: true, maxSockets: 16 })

    const firstPayloadProxy = getHttpsProxyAgent('https://intake.example/path', payloadAgent)
    const secondPayloadProxy = getHttpsProxyAgent('https://other.example/path', payloadAgent)
    const mediaProxy = getHttpsProxyAgent('https://intake.example/path', mediaAgent)

    try {
      assert.strictEqual(secondPayloadProxy, firstPayloadProxy)
      assert.notStrictEqual(mediaProxy, firstPayloadProxy)
      assert.strictEqual(firstPayloadProxy.keepAlive, true)
      assert.strictEqual(firstPayloadProxy.maxSockets, 16)
      assert.strictEqual(mediaProxy.keepAlive, true)
      assert.strictEqual(mediaProxy.maxSockets, 16)
    } finally {
      payloadAgent.destroy()
      mediaAgent.destroy()
      firstPayloadProxy.destroy()
      mediaProxy.destroy()
    }
  })

  it('preserves the global HTTPS agent pool settings by default', () => {
    process.env.HTTPS_PROXY = 'http://proxy.example:8202'
    const originalGlobalAgent = https.globalAgent
    const globalAgent = new https.Agent({ keepAlive: true, maxSockets: 4 })
    let agent

    try {
      https.globalAgent = globalAgent
      agent = getHttpsProxyAgent('https://intake.example/path')

      assert.strictEqual(agent.keepAlive, true)
      assert.strictEqual(agent.maxSockets, 4)
    } finally {
      https.globalAgent = originalGlobalAgent
      globalAgent.destroy()
      agent?.destroy()
    }
  })

  describe('connect timeout', () => {
    const { connectTimeoutMs } = settings
    let clock
    let proxy
    let proxySockets
    let directAgent
    let agent
    let request

    beforeEach(async () => {
      proxySockets = []
      proxy = http.createServer()
      proxy.listen(0, '127.0.0.1')
      await once(proxy, 'listening')
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`
      directAgent = new https.Agent({ keepAlive: true, maxSockets: 1 })
      agent = getHttpsProxyAgent('https://intake.example/path', directAgent)
    })

    afterEach(async () => {
      clock?.restore()
      clock = undefined
      settings.connectTimeoutMs = connectTimeoutMs
      request?.destroy()
      directAgent.destroy()
      agent.destroy()
      for (const socket of proxySockets) socket.destroy()
      proxy.closeAllConnections()
      await new Promise(resolve => proxy.close(resolve))
    })

    /**
     * Sends a request through the proxy and resolves once the proxy receives its CONNECT, which is after the
     * connect timer, if any, has started.
     *
     * @returns {Promise<{ failed: Promise<Error>, proxySocket: import('node:net').Socket }>}
     */
    async function connectThroughProxy () {
      const connected = once(proxy, 'connect')
      request = httpsRequest({ agent, hostname: 'intake.example', method: 'POST', path: '/path', port: 443 })
      const failed = once(request, 'error').then(([error]) => error)
      request.end()
      const [, proxySocket] = await connected
      proxySockets.push(proxySocket)
      return { failed, proxySocket }
    }

    /**
     * @param {Promise<Error>} failed
     * @returns {Promise<Error | 'pending'>} The request's error, or 'pending' if it has not failed yet
     */
    async function outcome (failed) {
      // Lets socket I/O and promise callbacks scheduled by the clock run; setImmediate is not faked.
      await new Promise(resolve => setImmediate(resolve))
      return Promise.race([failed, 'pending'])
    }

    it('fails a proxy connection that has not been established in time with a retriable ETIMEDOUT', async () => {
      settings.connectTimeoutMs = 50
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { failed } = await connectThroughProxy()

      clock.tick(49)
      assert.strictEqual(await outcome(failed), 'pending')

      clock.tick(1)
      const error = await failed
      assert.strictEqual(error.code, 'ETIMEDOUT')
      assert.strictEqual(error.message, 'Connection timed out after 50ms')
    })

    it('gives the proxy connection at least half the timeout after the event loop was blocked', async () => {
      settings.connectTimeoutMs = 50
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { failed } = await connectThroughProxy()

      clock.jump(1000)
      assert.strictEqual(await outcome(failed), 'pending')
      clock.tick(24)
      assert.strictEqual(await outcome(failed), 'pending')

      clock.tick(1)
      assert.strictEqual((await failed).code, 'ETIMEDOUT')
    })

    it('times out a stalled TLS connection to an https:// proxy', async () => {
      agent.destroy()
      process.env.HTTPS_PROXY = process.env.HTTPS_PROXY.replace('http:', 'https:')
      agent = getHttpsProxyAgent('https://intake.example/path', directAgent)
      settings.connectTimeoutMs = 50
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      // Accepts the TCP connection but never answers the TLS handshake.
      const tlsProxy = net.createServer(socket => proxySockets.push(socket))
      tlsProxy.listen(0, '127.0.0.1')
      await once(tlsProxy, 'listening')
      agent.connectOpts.port = tlsProxy.address().port

      try {
        const connected = once(tlsProxy, 'connection')
        request = httpsRequest({ agent, hostname: 'intake.example', path: '/path', port: 443 })
        const failed = once(request, 'error')
        request.end()
        await connected
        clock.tick(50)

        const [error] = await failed
        assert.strictEqual(error.code, 'ETIMEDOUT')
      } finally {
        // Closing waits for the accepted connection, which afterEach would only destroy later.
        for (const socket of proxySockets) socket.destroy()
        await new Promise(resolve => tlsProxy.close(resolve))
      }
    })

    it('keeps the error of a proxy connection that fails before the timeout', async () => {
      settings.connectTimeoutMs = 60_000
      await new Promise(resolve => proxy.close(resolve))

      request = httpsRequest({ agent, hostname: 'intake.example', path: '/path', port: 443 })
      const failed = once(request, 'error')
      request.end()

      const [error] = await failed
      assert.strictEqual(error.code, 'ECONNREFUSED')
    })

    it('leaves an established proxy connection alone', async () => {
      settings.connectTimeoutMs = 50
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { failed, proxySocket } = await connectThroughProxy()
      const tunnelled = once(request, 'proxyConnect')

      // The tunnel opens, then the target's TLS handshake stalls without a response.
      proxySocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      await tunnelled
      assert.strictEqual(clock.countTimers(), 0)

      clock.tick(10_000)
      assert.strictEqual(await outcome(failed), 'pending')
      assert.strictEqual(proxySocket.destroyed, false)
    })

    it('times out the requests queued behind a proxy connection that is not established', async () => {
      settings.connectTimeoutMs = 50
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { failed } = await connectThroughProxy()
      const queued = httpsRequest({ agent, hostname: 'intake.example', method: 'POST', path: '/path', port: 443 })
      const queuedFailed = once(queued, 'error').then(([error]) => error)
      queued.end()

      const reconnected = once(proxy, 'connect')
      clock.tick(50)
      assert.strictEqual((await failed).code, 'ETIMEDOUT')
      const [, proxySocket] = await reconnected
      proxySockets.push(proxySocket)
      assert.strictEqual(await outcome(queuedFailed), 'pending')

      clock.tick(50)
      assert.strictEqual((await queuedFailed).code, 'ETIMEDOUT')
      assert.deepStrictEqual(Object.keys(agent.requests), [])
    })

    it('removes a queued request whose reconnect fails after a tunnel closes', async () => {
      settings.connectTimeoutMs = 50
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { failed, proxySocket } = await connectThroughProxy()
      const tunnelled = once(request, 'proxyConnect')
      proxySocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      await tunnelled

      const queued = httpsRequest({ agent, hostname: 'intake.example', method: 'POST', path: '/path', port: 443 })
      const queuedFailed = once(queued, 'error')
      queued.end()
      const reconnected = once(proxy, 'connect')
      proxySocket.destroy()
      await failed
      proxySockets.push((await reconnected)[1])
      clock.tick(50)

      const [error] = await queuedFailed
      assert.strictEqual(error.code, 'ETIMEDOUT')
      // Node.js would otherwise hand the failed request a later socket, raising a second, unhandled error.
      assert.deepStrictEqual(Object.keys(agent.requests), [])
    })

    // The same queue is stranded by any proxy connection that fails, not only by a timeout.
    it('fails the requests queued behind a refused proxy connection', async () => {
      settings.connectTimeoutMs = 0
      await new Promise(resolve => proxy.close(resolve))

      request = httpsRequest({ agent, hostname: 'intake.example', method: 'POST', path: '/path', port: 443 })
      const queued = httpsRequest({ agent, hostname: 'intake.example', method: 'POST', path: '/path', port: 443 })
      const errors = Promise.all([once(request, 'error'), once(queued, 'error')])
      request.end()
      queued.end()

      const [[error], [queuedError]] = await errors
      assert.strictEqual(error.code, 'ECONNREFUSED')
      assert.strictEqual(queuedError.code, 'ECONNREFUSED')
      assert.deepStrictEqual(Object.keys(agent.requests), [])
    })

    it('does not time out proxy connections when the connect timeout is 0', async () => {
      settings.connectTimeoutMs = 0
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { failed } = await connectThroughProxy()

      assert.strictEqual(clock.countTimers(), 0)
      clock.tick(10_000)
      assert.strictEqual(await outcome(failed), 'pending')
    })
  })

  it('rejects an invalid proxy URL', () => {
    process.env.HTTPS_PROXY = '://invalid'

    assert.throws(
      () => getHttpsProxyAgent('https://intake.example/path'),
      { code: 'ERR_INVALID_URL' }
    )
  })
})
