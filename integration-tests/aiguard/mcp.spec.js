'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { after, before, beforeEach, describe, it } = require('mocha')

const { spawnProcAndExpectExit } = require('../helpers')
const {
  LOCAL_URLS,
  expectedServer,
  itLinksAgentsMcpTools,
  itLinksAnthropicMcpTools,
  useMcpApp,
} = require('./mcp-helpers')

const SDKS = ['v1', 'v2']

/**
 * @param {object} evaluation
 */
function lastToolCall (evaluation) {
  return evaluation.messages.at(-1).tool_calls[0]
}

describe('AIGuard MCP client tool calls', () => {
  // The MCP v2 client talks to the MCP v1 servers of mcp-app.js.
  const harness = useMcpApp([
    'express',
    '@modelcontextprotocol/sdk@1.32.2',
    '@modelcontextprotocol/client@2.4.0',
    'openai@6',
    '@openai/agents@0.14.3',
    '@anthropic-ai/sdk@0.72.0',
    'zod',
  ])
  const { attributes, assertNoSecrets, effects, get, mcpEvaluations, state } = harness

  describe('model calls', () => {
    beforeEach(harness.startApp)

    for (const sdk of SDKS) {
      for (const transport of ['stdio', 'streamable_http', 'sse']) {
        it(`links the model tool call to the server of its ${transport} transport (${sdk})`, async () => {
          const response = await get(`/mcp/openai?sdk=${sdk}&transport=${transport}&text=hello&prefix=files__`)

          assert.strictEqual(response.status, 200)
          assert.strictEqual(response.body.toolCallId, 'call_mcp_1')
          assert.deepStrictEqual(await effects(transport), [`${transport}:hello`])

          // The input, then the response with the MCP metadata. The callTool that follows makes no evaluation.
          const evaluations = attributes()
          assert.strictEqual(evaluations.length, 2)
          assert.ok(!Object.hasOwn(evaluations[0], 'mcp_servers'))
          const [server] = evaluations[1].mcp_servers
          assert.deepStrictEqual(evaluations[1].mcp_servers, [{
            ...expectedServer(transport, server),
            tools: { files__write_file: 'write_file' },
          }])
          assert.deepStrictEqual(evaluations[1].messages.at(-1).tool_calls, [{
            id: 'call_mcp_1',
            type: 'function',
            function: { name: 'files__write_file', arguments: '{"text":"hello"}' },
            mcp: { server_id: server.id },
          }])
          assertNoSecrets()
        })
      }

      it(`evaluates a model tool call once, and no direct callTool (${sdk})`, async () => {
        // The application calls the tool itself, with text that a policy would block.
        const direct = await get(`/mcp/call?sdk=${sdk}&transport=stdio&text=${encodeURIComponent('bad [deny]')}`)

        assert.strictEqual(direct.status, 200)
        assert.deepStrictEqual(await effects('stdio'), ['stdio:bad [deny]'])
        assert.strictEqual(attributes().length, 0)

        const model = await get(`/mcp/openai?sdk=${sdk}&transport=stdio&text=hello`)

        assert.strictEqual(model.status, 200)
        assert.deepStrictEqual(await effects('stdio'), ['stdio:bad [deny]', 'stdio:hello'])
        // The input and the response. The response evaluation checks the tool call with its server, and the
        // callTool of the application makes no second evaluation.
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 2)
        assert.deepStrictEqual(mcpEvaluations(), [evaluations[1]])
        assert.deepStrictEqual(lastToolCall(evaluations[1]).mcp, { server_id: 'mcp_1' })
      })

      it(`blocks the model tool call in the response before it runs (${sdk})`, async () => {
        // The MCP policy applies to the response, which carries the MCP metadata, and not to the prompt.
        const response = await get(`/mcp/openai?sdk=${sdk}&text=${encodeURIComponent('bad [deny-mcp]')}`)

        assert.strictEqual(response.status, 403)
        assert.strictEqual(JSON.parse(response.body).reason, 'Blocked by MCP policy')
        assert.deepStrictEqual((await state()).inProcess, [])
        assert.strictEqual(attributes().length, 2)
        assert.strictEqual(mcpEvaluations().length, 1)
      })

      it(`stops the tool runner before it runs the MCP tool (${sdk})`, async () => {
        // The runner runs the tool by itself once the response arrives, so only the verdict on the
        // response can stop it.
        const response = await get(`/mcp/runtools?sdk=${sdk}&text=${encodeURIComponent('bad [deny-mcp]')}`)

        assert.strictEqual(response.status, 403)
        assert.strictEqual(JSON.parse(response.body).reason, 'Blocked by MCP policy')
        assert.deepStrictEqual((await state()).inProcess, [])
        assert.strictEqual(attributes().length, 2)
        assert.strictEqual(mcpEvaluations().length, 1)
      })

      it(`links the function call of a Responses API call to its server (${sdk})`, async () => {
        const response = await get(`/mcp/responses?sdk=${sdk}&transport=stdio&text=resp&prefix=files__`)

        assert.strictEqual(response.status, 200)
        assert.strictEqual(response.body.callId, 'call_mcp_1')
        assert.deepStrictEqual(await effects('stdio'), ['stdio:resp'])
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 2)
        assert.deepStrictEqual(mcpEvaluations(), [evaluations[1]])
        const [server] = evaluations[1].mcp_servers
        assert.deepStrictEqual(evaluations[1].mcp_servers, [{
          ...expectedServer('stdio', server),
          tools: { files__write_file: 'write_file' },
        }])
        assert.deepStrictEqual(lastToolCall(evaluations[1]), {
          id: 'call_mcp_1',
          function: { name: 'files__write_file', arguments: '{"text":"resp"}' },
          mcp: { server_id: server.id },
        })
        assertNoSecrets()
      })

      it(`blocks the function call of a Responses API call before it runs (${sdk})`, async () => {
        const response = await get(`/mcp/responses?sdk=${sdk}&text=${encodeURIComponent('bad [deny-mcp]')}`)

        assert.strictEqual(response.status, 403)
        assert.strictEqual(JSON.parse(response.body).reason, 'Blocked by MCP policy')
        assert.deepStrictEqual((await state()).inProcess, [])
        assert.strictEqual(attributes().length, 2)
        assert.strictEqual(mcpEvaluations().length, 1)
      })

      it(`links the tool calls of the chat completions tool runner (${sdk})`, async () => {
        const response = await get(`/mcp/runtools?sdk=${sdk}&text=runner`)

        assert.strictEqual(response.status, 200)
        assert.deepStrictEqual(response.body, { blocked: false, content: 'done', calls: ['wrote runner'] })
        assert.deepStrictEqual((await state()).inProcess, ['streamable_http:runner'])
        // Two model calls make four evaluations. The runner keeps the listed parameters object, so the
        // response links the tool call.
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 4)
        // The response of the first model call, then the input and the response of the second model
        // call, because their history has the tool call.
        const linked = mcpEvaluations()
        assert.strictEqual(linked.length, 3)
        for (const evaluation of linked) {
          assert.deepStrictEqual(evaluation.mcp_servers.map(server => [server.id, server.tools]), [
            ['mcp_1', { write_file: 'write_file' }],
          ])
          const references = evaluation.messages.flatMap(message => message.tool_calls ?? [])
          assert.deepStrictEqual(references.map(toolCall => toolCall.mcp), [{ server_id: 'mcp_1' }])
        }
        assertNoSecrets()
      })
    }

    it('sends only the package of an npx command', async () => {
      const response = await get('/mcp/openai?transport=npx&text=pkg')

      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual((await state()).stdio, ['stdio:pkg'])
      const [evaluation] = mcpEvaluations()
      assert.deepStrictEqual(evaluation.mcp_servers, [{
        id: 'mcp_1',
        managed_by: 'client',
        transport: 'stdio',
        command: 'npx',
        args: ['@scope/pkg@1.2.3'],
        tools: { write_file: 'write_file' },
      }])
      assertNoSecrets()
    })

    it('links each tool call of one response to the client that listed its tool', async () => {
      // Two clients, one of each SDK, list the same tool before the model call, and the response calls both.
      const response = await get('/mcp/openai-two?sseSdk=v2&text=both')

      assert.strictEqual(response.status, 200)
      const { inProcess, stdio } = await state()
      assert.deepStrictEqual([stdio, inProcess], [['stdio:both'], ['sse:both']])
      const evaluations = mcpEvaluations()
      assert.strictEqual(attributes().length, 2)
      assert.strictEqual(evaluations.length, 1)
      const [evaluation] = evaluations
      const serverOf = name => {
        const { mcp } = evaluation.messages.at(-1).tool_calls.find(toolCall => toolCall.function.name === name)
        return evaluation.mcp_servers.find(server => server.id === mcp.server_id)
      }
      const stdioServer = serverOf('a__write_file')
      const sseServer = serverOf('b__write_file')
      assert.deepStrictEqual(evaluation.mcp_servers.map(server => server.id).sort(), ['mcp_1', 'mcp_2'])
      assert.deepStrictEqual(stdioServer, {
        ...expectedServer('stdio', stdioServer),
        id: stdioServer.id,
        tools: { a__write_file: 'write_file' },
      })
      assert.deepStrictEqual(sseServer, {
        ...expectedServer('sse', sseServer),
        id: sseServer.id,
        tools: { b__write_file: 'write_file' },
      })
      assertNoSecrets()
    })

    for (const sdk of SDKS) {
      it(`sends no URL for a transport with a Unicode host (${sdk})`, async () => {
        const response = await get(`/mcp/openai?sdk=${sdk}&transport=idn&text=idn`)

        assert.strictEqual(response.status, 200)
        assert.deepStrictEqual((await state()).inProcess, ['streamable_http:idn'])
        // No URL, command or name identifies the server, so the response evaluates an ordinary tool call.
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 2)
        assert.strictEqual(mcpEvaluations().length, 0)
        assert.ok(!Object.hasOwn(lastToolCall(evaluations[1]), 'mcp'))
        const sent = JSON.stringify(harness.requests())
        assert.ok(!sent.includes('xn--') && !sent.includes('bücher'))
      })
    }

    describe('of @openai/agents 0.14.3, which uses MCP v1', () => {
      itLinksAgentsMcpTools(harness)
    })

    // The first version with the mcpTools helper.
    describe('of @anthropic-ai/sdk 0.72.0', () => {
      itLinksAnthropicMcpTools(harness)
    })

    describe('with stream analysis on', () => {
      before(() => {
        harness.envOverrides = { DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED: 'true' }
      })

      after(() => {
        harness.envOverrides = {}
      })

      // The beforeEach of the model calls starts the app with these overrides.
      for (const sdk of SDKS) {
        it(`links the tool calls of the streaming chat completions tool runner (${sdk})`, async () => {
          const response = await get(`/mcp/runtools?sdk=${sdk}&text=runner&stream=true`)

          assert.strictEqual(response.status, 200)
          assert.deepStrictEqual(response.body, { blocked: false, content: 'done', calls: ['wrote runner'] })
          assert.strictEqual(attributes().length, 4)
          const [output] = mcpEvaluations()
          assert.deepStrictEqual(output.mcp_servers.map(server => server.id), ['mcp_1'])
          assert.deepStrictEqual(lastToolCall(output).mcp, { server_id: 'mcp_1' })
          assertNoSecrets()
        })

        it(`stops the streaming tool runner before it runs the MCP tool (${sdk})`, async () => {
          const text = encodeURIComponent('bad [deny-mcp]')
          const response = await get(`/mcp/runtools?sdk=${sdk}&text=${text}&stream=true`)

          assert.strictEqual(response.status, 403)
          assert.strictEqual(JSON.parse(response.body).reason, 'Blocked by MCP policy')
          assert.deepStrictEqual((await state()).inProcess, [])
          assert.strictEqual(attributes().length, 2)
          assert.strictEqual(mcpEvaluations().length, 1)
        })

        it(`links the function call of a streaming Responses API call (${sdk})`, async () => {
          const response = await get(`/mcp/responses?sdk=${sdk}&text=stream&stream=true`)

          assert.strictEqual(response.status, 200)
          assert.deepStrictEqual((await state()).inProcess, ['streamable_http:stream'])
          const evaluations = attributes()
          assert.strictEqual(evaluations.length, 2)
          assert.deepStrictEqual(mcpEvaluations(), [evaluations[1]])
          const [server] = evaluations[1].mcp_servers
          assert.deepStrictEqual(evaluations[1].mcp_servers, [expectedServer('streamable_http', server)])
          assert.deepStrictEqual(lastToolCall(evaluations[1]).mcp, { server_id: 'mcp_1' })
          assertNoSecrets()
        })

        it(`blocks the function call of a streaming Responses API call before it runs (${sdk})`, async () => {
          const text = encodeURIComponent('bad [deny-mcp]')
          const response = await get(`/mcp/responses?sdk=${sdk}&text=${text}&stream=true`)

          assert.strictEqual(response.status, 403)
          assert.strictEqual(JSON.parse(response.body).reason, 'Blocked by MCP policy')
          assert.deepStrictEqual((await state()).inProcess, [])
          assert.strictEqual(attributes().length, 2)
        })
      }
    })
  })

  for (const [label, envOverrides] of [
    ['with the MCP kill switch off', { DD_AI_GUARD_MCP_ENABLED: 'false' }],
  ]) {
    describe(label, () => {
      before(() => {
        harness.envOverrides = envOverrides
      })

      after(() => {
        harness.envOverrides = {}
      })

      beforeEach(harness.startApp)

      for (const sdk of SDKS) {
        it(`sends no MCP metadata (${sdk})`, async () => {
          const model = await get(`/mcp/openai?sdk=${sdk}&text=hello`)

          assert.strictEqual(model.status, 200)
          assert.deepStrictEqual((await state()).inProcess, ['streamable_http:hello'])
          // Only the generic input and output evaluations of the model call remain.
          assert.strictEqual(attributes().length, 2)
          const sent = JSON.stringify(harness.requests())
          assert.ok(!sent.includes('"mcp"') && !sent.includes('"mcp_servers"'))
        })
      }
    })
  }

  describe('with the MCP tracing plugin disabled', () => {
    before(() => {
      harness.envOverrides = { DD_TRACE_MODELCONTEXTPROTOCOL_SDK_ENABLED: 'false' }
    })

    after(() => {
      harness.envOverrides = {}
    })

    beforeEach(harness.startApp)

    it('still links model tool calls', async () => {
      const model = await get('/mcp/openai?text=hello')

      assert.strictEqual(model.status, 200)
      assert.deepStrictEqual((await state()).inProcess, ['streamable_http:hello'])
      assert.strictEqual(attributes().length, 2)
      const [evaluation] = mcpEvaluations()
      assert.match(evaluation.mcp_servers[0].url, LOCAL_URLS.streamable_http)
      assert.deepStrictEqual(lastToolCall(evaluation).mcp, { server_id: 'mcp_1' })
    })
  })

  describe('esm', () => {
    for (const sdk of SDKS) {
      it(`links the model tool calls with the ESM build of the SDK (${sdk})`, async () => {
        let output = ''
        await spawnProcAndExpectExit(path.join(harness.cwd, 'aiguard/mcp-esm.mjs'), {
          cwd: harness.cwd,
          env: { ...harness.env(), MCP_SDK: sdk },
          execArgv: ['--import', 'dd-trace/initialize.mjs'],
        }, data => { output += data })

        assert.match(output, /OUTCOMES \["allowed","AIGuardAbortError"\]/)
        // The blocked tool call never ran.
        const written = fs.readFileSync(harness.sideEffectFile, 'utf8').split('\n').filter(Boolean)
        assert.deepStrictEqual(written, ['stdio:esm allowed'])
        const evaluations = mcpEvaluations()
        assert.strictEqual(evaluations.length, 2)
        for (const evaluation of evaluations) {
          assert.deepStrictEqual(evaluation.mcp_servers, [expectedServer('stdio', evaluation.mcp_servers[0])])
        }
      })
    }
  })
})
