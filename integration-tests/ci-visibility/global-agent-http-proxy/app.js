'use strict'

const assert = require('node:assert/strict')

// The exporter wrapper sends test events; the API transport sends settings and other Test Optimization API requests.
const request = process.env.TEST_TRANSPORT === 'api'
  ? require('dd-trace/packages/dd-trace/src/ci-visibility/requests/request')
  : require('dd-trace/packages/dd-trace/src/ci-visibility/exporters/request')

// Test code commonly sets up global-agent after Test Optimization starts, for example from a setup file. Only
// bootstrap() sets globalThis.GLOBAL_AGENT; createGlobalProxyAgent() returns its proxy controller instead.
const globalAgent = require('global-agent')
if (process.env.TEST_GLOBAL_AGENT_SETUP === 'factory') {
  globalAgent.createGlobalProxyAgent()
} else {
  globalAgent.bootstrap()
}

let completed = false
process.once('exit', () => {
  assert.strictEqual(completed, true, 'The exporter request did not complete')
})

const agentMode = process.env.TEST_AGENT_MODE === 'true'
const expectDirect = process.env.TEST_EXPECT_DIRECT === 'true'
const agentPath = process.env.TEST_TRANSPORT === 'api'
  ? '/evp_proxy/v4/api/v2/libraries/tests/services/setting'
  : '/evp_proxy/v4/api/v2/citestcycle'

request(Buffer.from(''), {
  // Agentless requests go to the HTTPS intake with an API key; Agent mode requests go to the Agent over HTTP.
  url: new URL(agentMode ? 'http://datadog-agent.example:8126' : 'https://intake.example'),
  path: agentMode ? agentPath : '/path',
  method: 'POST',
  headers: agentMode ? {} : { 'DD-API-KEY': 'test-api-key' },
  retry: false,
}, (error, result, statusCode) => {
  completed = true
  // The test proxy answers forwarded requests and refuses tunnels; the spec checks what reached it. The Agent host
  // only resolves through the proxy, so a direct connection fails.
  if (expectDirect) {
    assert.strictEqual(error?.code, 'ENOTFOUND')
  } else if (agentMode) {
    assert.ifError(error)
    assert.strictEqual(statusCode, 200)
  } else {
    assert.ok(error)
  }
})
