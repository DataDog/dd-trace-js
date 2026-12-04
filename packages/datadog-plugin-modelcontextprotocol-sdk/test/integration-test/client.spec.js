'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { describe, it, beforeEach, afterEach } = require('mocha')
const {
  FakeAgent,
  sandboxCwd,
  useSandbox,
  checkSpansForServiceName,
  spawnPluginIntegrationTestProcAndExpectExit,
  stopProc,
} = require('../../../../integration-tests/helpers')
const { withVersions } = require('../../../dd-trace/test/setup/mocha')

describe('esm', () => {
  const nodeOptions = [
    process.env.NODE_OPTIONS,
    '--import dd-trace/initialize.mjs',
  ].filter(Boolean).join(' ')

  let agent
  let proc

  withVersions('modelcontextprotocol-sdk', ['@modelcontextprotocol/sdk'], version => {
    useSandbox([
      `@modelcontextprotocol/sdk@${version}`,
      'zod',
    ], false, [
      './packages/datadog-plugin-modelcontextprotocol-sdk/test/integration-test/*',
    ])

    beforeEach(async () => {
      agent = await new FakeAgent().start()
    })

    afterEach(async () => {
      await stopProc(proc)
      await agent.stop()
    })

    it('is instrumented', async () => {
      const traces = []
      const res = agent.assertMessageReceived(({ headers, payload }) => {
        assert.strictEqual(headers.host, `127.0.0.1:${agent.port}`)
        assert.ok(Array.isArray(payload), `Expected array, got ${inspect(payload)}`)
        traces.push(...payload)
        assert.strictEqual(checkSpansForServiceName(traces, 'mcp.request'), true)
        assert.strictEqual(checkSpansForServiceName(traces, 'mcp.resources.list'), true)
        assert.strictEqual(checkSpansForServiceName(traces, 'mcp.resource.read'), true)
        assert.strictEqual(checkSpansForServiceName(traces, 'mcp.prompts.list'), true)
        assert.strictEqual(checkSpansForServiceName(traces, 'mcp.prompt.get'), true)
        assert.strictEqual(checkSpansForServiceName(traces, 'mcp.server.tool.call'), true)
      })

      proc = await spawnPluginIntegrationTestProcAndExpectExit(sandboxCwd(), 'server.mjs', agent.port, {
        NODE_OPTIONS: nodeOptions,
      })

      await res
    }).timeout(20000)

    it('publishes the callTool intercept of the ESM build', async () => {
      let stdout = ''

      proc = await spawnPluginIntegrationTestProcAndExpectExit(sandboxCwd(), 'client-intercept.mjs', agent.port, {
        NODE_OPTIONS: nodeOptions,
      }, undefined, data => {
        stdout += data.toString()
      })

      const marker = stdout.match(/MCP_INTERCEPT_RESULT:(.+)/)
      assert.ok(marker, `Expected the MCP_INTERCEPT_RESULT output marker, got: ${stdout}`)
      assert.deepStrictEqual(JSON.parse(marker[1]), {
        intercepted: [
          { text: 'allowed', transport: 'in_process' },
          { text: 'blocked', transport: 'in_process' },
          { text: 'closed', transport: 'in_process' },
        ],
        calls: ['allowed'],
        outcomes: {
          allowed: 'allowed',
          blocked: 'blocked by the subscriber',
          closed: { name: 'McpError', code: -32_000, message: 'MCP error -32000: Connection closed' },
        },
      })
    }).timeout(20000)
  })
})
