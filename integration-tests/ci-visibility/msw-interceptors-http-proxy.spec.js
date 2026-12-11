'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const path = require('node:path')

const { sandboxCwd, spawnProcAndExpectExit, useSandbox } = require('../helpers')

describe('@mswjs/interceptors HTTP proxy compatibility', () => {
  let cwd
  let proxy
  let tunnels

  useSandbox(
    ['@mswjs/interceptors@0.16.6', 'headers-polyfill@3.0.10'],
    false,
    ['./integration-tests/ci-visibility/msw-interceptors-http-proxy']
  )

  before(async () => {
    cwd = sandboxCwd()
    proxy = http.createServer((req, res) => res.writeHead(405).end())
    proxy.on('connect', (req, socket) => {
      tunnels.push(req.url)
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
  })

  beforeEach(() => {
    tunnels = []
  })

  after(() => {
    proxy.close()
  })

  it('sends an authenticated HTTPS exporter request through the HTTP proxy instead of the interceptor', async () => {
    const app = path.join(cwd, 'msw-interceptors-http-proxy', 'app.js')

    await spawnProcAndExpectExit(app, {
      cwd,
      env: {
        ...process.env,
        // Start Test Optimization before the fixture installs the interceptor, as a test framework run does.
        NODE_OPTIONS: '-r dd-trace/ci/init',
        DD_INSTRUMENTATION_TELEMETRY_ENABLED: 'false',
        ALL_PROXY: '',
        HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
        NO_PROXY: '',
        all_proxy: '',
        https_proxy: '',
        no_proxy: '',
        npm_config_https_proxy: '',
        npm_config_proxy: '',
      },
    })

    assert.deepStrictEqual(tunnels, ['intake.example:443'])
  })
})
