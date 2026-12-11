'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const https = require('node:https')
const { once } = require('node:events')

const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')

require('../../setup/core')

const { applyGlobalAgentHttpProxy, getHttpsProxyAgent } = require('../../../src/exporters/common/proxy')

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

  it('rejects an invalid proxy URL', () => {
    process.env.HTTPS_PROXY = '://invalid'

    assert.throws(
      () => getHttpsProxyAgent('https://intake.example/path'),
      { code: 'ERR_INVALID_URL' }
    )
  })

  describe('with global-agent running', () => {
    const target = { protocol: 'https:', hostname: 'intake.example', port: '' }
    let directAgent

    beforeEach(() => {
      directAgent = new https.Agent()
      globalThis.GLOBAL_AGENT = { HTTP_PROXY: null, HTTPS_PROXY: null, NO_PROXY: null }
    })

    afterEach(() => {
      directAgent.destroy()
      delete globalThis.GLOBAL_AGENT
    })

    /**
     * @param {import('node:http').Agent|false|undefined} agent
     * @returns {string|undefined}
     */
    function getProxyHref (agent) {
      return agent === directAgent ? undefined : agent.proxy.href
    }

    it('routes requests that bypass interceptors through its HTTPS proxy', () => {
      globalThis.GLOBAL_AGENT.HTTP_PROXY = 'http://http-proxy.example:8201'
      globalThis.GLOBAL_AGENT.HTTPS_PROXY = 'http://https-proxy.example:8202'

      assert.strictEqual(getProxyHref(getHttpsProxyAgent(target, directAgent, true)), 'http://https-proxy.example:8202/')
    })

    it('falls back to its HTTP proxy for HTTPS targets', () => {
      globalThis.GLOBAL_AGENT.HTTP_PROXY = 'http://http-proxy.example:8201'

      assert.strictEqual(getProxyHref(getHttpsProxyAgent(target, directAgent, true)), 'http://http-proxy.example:8201/')
    })

    it('takes precedence over HTTPS_PROXY, as its patched functions do', () => {
      process.env.HTTPS_PROXY = 'http://env-proxy.example:8203'
      globalThis.GLOBAL_AGENT.HTTP_PROXY = 'http://http-proxy.example:8201'

      assert.strictEqual(getProxyHref(getHttpsProxyAgent(target, directAgent, true)), 'http://http-proxy.example:8201/')
    })

    it('leaves requests that go through its patched functions to global-agent', () => {
      globalThis.GLOBAL_AGENT.HTTP_PROXY = 'http://http-proxy.example:8201'

      assert.strictEqual(getHttpsProxyAgent(target, directAgent), directAgent)
    })

    it('uses the standard proxy when it has no proxy configured', () => {
      process.env.HTTPS_PROXY = 'http://env-proxy.example:8203'

      assert.strictEqual(getProxyHref(getHttpsProxyAgent(target, directAgent, true)), 'http://env-proxy.example:8203/')
    })

    for (const [noProxy, url, proxied] of [
      ['intake.example', 'https://intake.example/path', false],
      ['INTAKE.example', 'https://intake.example/path', false],
      ['other.example, intake.example', 'https://intake.example/path', false],
      ['*.example', 'https://intake.example/path', false],
      ['.example', 'https://intake.example/path', false],
      ['.example', 'https://example/path', false],
      ['.example', 'https://example.org/path', true],
      ['intake.example:8443', 'https://intake.example:8443/path', false],
      ['intake.example:8443', 'https://intake.example:8444/path', true],
      ['intake.example:8443', 'https://intake.example/path', true],
      ['intake.example.org', 'https://intake.example/path', true],
    ]) {
      it(`${proxied ? 'proxies' : 'connects directly to'} ${url} with NO_PROXY ${noProxy}`, () => {
        globalThis.GLOBAL_AGENT.HTTP_PROXY = 'http://http-proxy.example:8201'
        globalThis.GLOBAL_AGENT.NO_PROXY = noProxy

        const { hostname, port } = new URL(url)
        const agent = getHttpsProxyAgent({ protocol: 'https:', hostname, port }, directAgent, true)
        assert.strictEqual(getProxyHref(agent), proxied ? 'http://http-proxy.example:8201/' : undefined)
      })
    }
  })
})

describe('global-agent HTTP proxy routing', () => {
  /**
   * @param {object} [overrides]
   * @returns {{ protocol?: string, hostname?: string, port?: string|number, path?: string, socketPath?: string,
   *   headers: Record<string, unknown> }}
   */
  function getAgentOptions (overrides) {
    return {
      protocol: 'http:',
      hostname: 'datadog-agent',
      port: 8126,
      path: '/evp_proxy/v4/api',
      headers: {},
      ...overrides,
    }
  }

  beforeEach(() => {
    globalThis.GLOBAL_AGENT = { HTTP_PROXY: 'http://proxy.example:8201', HTTPS_PROXY: null, NO_PROXY: null }
  })

  afterEach(() => {
    delete globalThis.GLOBAL_AGENT
  })

  it('asks the HTTP proxy for the absolute URL of the target', () => {
    const options = getAgentOptions()

    applyGlobalAgentHttpProxy(options)

    assert.deepStrictEqual(options, {
      protocol: 'http:',
      hostname: 'proxy.example',
      port: '8201',
      path: 'http://datadog-agent:8126/evp_proxy/v4/api',
      headers: { Host: 'datadog-agent:8126' },
    })
  })

  it('authenticates with the proxy credentials', () => {
    globalThis.GLOBAL_AGENT.HTTP_PROXY = 'http://user:p%40ss@proxy.example'
    const options = getAgentOptions()

    applyGlobalAgentHttpProxy(options)

    assert.strictEqual(options.port, '80')
    assert.strictEqual(options.headers['Proxy-Authorization'], `Basic ${Buffer.from('user:p@ss').toString('base64')}`)
  })

  it('ignores the HTTPS proxy for HTTP targets, as global-agent does', () => {
    globalThis.GLOBAL_AGENT = { HTTP_PROXY: null, HTTPS_PROXY: 'http://proxy.example:8202', NO_PROXY: null }
    const options = getAgentOptions()

    applyGlobalAgentHttpProxy(options)

    assert.deepStrictEqual(options, getAgentOptions())
  })

  for (const [name, overrides, controller] of [
    ['global-agent is not running', {}, null],
    ['NO_PROXY excludes the target', {}, { HTTP_PROXY: 'http://proxy.example:8201', NO_PROXY: 'datadog-agent:8126' }],
    ['the target is HTTPS', { protocol: 'https:' }, undefined],
    ['the target is a Unix socket', { socketPath: '/var/run/datadog/apm.socket' }, undefined],
  ]) {
    it(`connects directly when ${name}`, () => {
      if (controller === null) delete globalThis.GLOBAL_AGENT
      else if (controller) globalThis.GLOBAL_AGENT = controller
      const options = getAgentOptions(overrides)

      applyGlobalAgentHttpProxy(options)

      assert.deepStrictEqual(options, getAgentOptions(overrides))
    })
  }

  it('proxies a target on a port that NO_PROXY does not exclude', () => {
    globalThis.GLOBAL_AGENT.NO_PROXY = 'datadog-agent:8125'
    const options = getAgentOptions()

    applyGlobalAgentHttpProxy(options)

    assert.strictEqual(options.hostname, 'proxy.example')
  })
})
