'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const path = require('node:path')

const { sandboxCwd, spawnProcAndExpectExit, useSandbox } = require('../helpers')

describe('global-agent HTTP proxy compatibility', () => {
  let cwd
  let proxy
  let tunnels
  let forwarded

  useSandbox(
    ['global-agent@4.1.8'],
    false,
    ['./integration-tests/ci-visibility/global-agent-http-proxy']
  )

  before(async () => {
    cwd = sandboxCwd()
    proxy = http.createServer((req, res) => {
      forwarded.push(`${req.method} ${req.url} host=${req.headers.host}`)
      req.resume()
      req.once('end', () => res.end('ok'))
    })
    proxy.on('connect', (req, socket) => {
      tunnels.push(req.url)
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
  })

  beforeEach(() => {
    tunnels = []
    forwarded = []
  })

  after(() => {
    proxy.close()
  })

  /**
   * @param {Record<string, string>} env
   */
  function runApp (env) {
    return spawnProcAndExpectExit(path.join(cwd, 'global-agent-http-proxy', 'app.js'), {
      cwd,
      env: {
        ...process.env,
        // Start Test Optimization before the fixture bootstraps global-agent, as a test framework run does.
        NODE_OPTIONS: '-r dd-trace/ci/init',
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        ALL_PROXY: '',
        HTTPS_PROXY: '',
        HTTP_PROXY: '',
        NO_PROXY: '',
        all_proxy: '',
        http_proxy: '',
        https_proxy: '',
        no_proxy: '',
        npm_config_https_proxy: '',
        npm_config_proxy: '',
        // Keep the tracer's own requests to the local Agent direct, so only the fixture's request reaches the proxy.
        GLOBAL_AGENT_NO_PROXY: '127.0.0.1',
        ...env,
      },
    })
  }

  it('sends authenticated HTTPS exporter requests through the global-agent proxy', async () => {
    await runApp({ GLOBAL_AGENT_HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}` })

    assert.deepStrictEqual(tunnels, ['intake.example:443'])
  })

  it('sends authenticated HTTPS exporter requests through a namespaced global-agent proxy', async () => {
    await runApp({
      GLOBAL_AGENT_ENVIRONMENT_VARIABLE_NAMESPACE: 'CORP_',
      CORP_HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
    })

    assert.deepStrictEqual(tunnels, ['intake.example:443'])
  })

  it('sends Agent mode exporter requests through the global-agent HTTP proxy', async () => {
    await runApp({ GLOBAL_AGENT_HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, TEST_AGENT_MODE: 'true' })

    assert.deepStrictEqual(forwarded, [
      'POST http://datadog-agent.example:8126/evp_proxy/v4/api/v2/citestcycle host=datadog-agent.example:8126',
    ])
  })

  it('sends Agent mode settings requests through the global-agent HTTP proxy', async () => {
    await runApp({
      GLOBAL_AGENT_HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      TEST_AGENT_MODE: 'true',
      TEST_TRANSPORT: 'api',
    })

    assert.deepStrictEqual(forwarded, [
      'POST http://datadog-agent.example:8126/evp_proxy/v4/api/v2/libraries/tests/services/setting ' +
        'host=datadog-agent.example:8126',
    ])
  })

  it('sends Agent mode requests through a proxy agent that createGlobalProxyAgent() installs', async () => {
    await runApp({
      GLOBAL_AGENT_HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      TEST_AGENT_MODE: 'true',
      TEST_GLOBAL_AGENT_SETUP: 'factory',
    })

    assert.deepStrictEqual(forwarded, [
      'POST http://datadog-agent.example:8126/evp_proxy/v4/api/v2/citestcycle host=datadog-agent.example:8126',
    ])
  })

  it('sends authenticated HTTPS requests through a proxy agent that createGlobalProxyAgent() installs', async () => {
    await runApp({
      GLOBAL_AGENT_HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      TEST_GLOBAL_AGENT_SETUP: 'factory',
    })

    assert.deepStrictEqual(tunnels, ['intake.example:443'])
  })

  for (const transport of ['exporter', 'api']) {
    it(`connects ${transport} requests directly to an Agent that global-agent's NO_PROXY excludes`, async () => {
      await runApp({
        GLOBAL_AGENT_HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`,
        GLOBAL_AGENT_NO_PROXY: '127.0.0.1,datadog-agent.example',
        TEST_AGENT_MODE: 'true',
        TEST_EXPECT_DIRECT: 'true',
        TEST_TRANSPORT: transport,
      })

      assert.deepStrictEqual(forwarded, [])
    })
  }
})
