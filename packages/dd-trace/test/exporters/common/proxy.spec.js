'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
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
      settings.connectTimeoutMs = connectTimeoutMs
      request?.destroy()
      directAgent.destroy()
      agent.destroy()
      for (const socket of proxySockets) socket.destroy()
      proxy.closeAllConnections()
      await new Promise(resolve => proxy.close(resolve))
    })

    /**
     * @returns {Promise<Error>} The request's error
     */
    function sendRequest () {
      request = httpsRequest({ agent, hostname: 'intake.example', method: 'POST', path: '/path', port: 443 })
      const failed = once(request, 'error').then(([error]) => error)
      request.end()
      return failed
    }

    it('fails a proxy connection that has not been established in time with a retriable ETIMEDOUT', async () => {
      settings.connectTimeoutMs = 50
      proxy.on('connect', (_request, socket) => proxySockets.push(socket))

      const error = await sendRequest()

      assert.strictEqual(error.code, 'ETIMEDOUT')
      assert.strictEqual(error.message, 'Connection timed out after 50ms')
    })

    it('leaves an established proxy connection alone', async () => {
      settings.connectTimeoutMs = 50
      const established = new Promise(resolve => {
        proxy.on('connect', (_request, socket) => {
          proxySockets.push(socket)
          // The tunnel opens, then the target's TLS handshake stalls without a response.
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n', resolve)
        })
      })
      const failed = sendRequest()

      await established
      const outcome = await Promise.race([failed, new Promise(resolve => setTimeout(resolve, 200, 'pending'))])

      assert.strictEqual(outcome, 'pending')
      assert.strictEqual(proxySockets[0].destroyed, false)
    })

    it('does not time out proxy connections when the connect timeout is 0', async () => {
      settings.connectTimeoutMs = 0
      proxy.on('connect', (_request, socket) => proxySockets.push(socket))
      const failed = sendRequest()

      const outcome = await Promise.race([failed, new Promise(resolve => setTimeout(resolve, 200, 'pending'))])

      assert.strictEqual(outcome, 'pending')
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
