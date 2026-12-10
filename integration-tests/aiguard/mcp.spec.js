'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { inspect } = require('node:util')

const msgpack = require('@msgpack/msgpack')
const { after, before, beforeEach, describe, it } = require('mocha')

const { spawnProcAndExpectExit } = require('../helpers')
const { LOCAL_URLS, expectedServer, itChecksAgentsMcpToolCalls, useMcpApp } = require('./mcp-helpers')

const SDKS = ['v1', 'v2']

/**
 * @param {object} evaluation
 */
function toolArguments (evaluation) {
  return evaluation.messages[0].tool_calls[0].function.arguments
}

describe('AIGuard MCP client tool calls', () => {
  // The MCP v2 client talks to the MCP v1 servers of mcp-app.js. MCP v2 is also the server of the
  // MCP v2 in-memory pair.
  const harness = useMcpApp([
    'express',
    '@modelcontextprotocol/sdk@1.32.2',
    '@modelcontextprotocol/client@2.4.0',
    '@modelcontextprotocol/server@2.4.0',
    'openai@6',
    '@openai/agents@0.14.3',
    'zod',
  ])
  const { attributes, assertDirectCall, assertNoSecrets, directCalls, effects, get, mcpEvaluations, state } = harness

  describe('direct calls', () => {
    beforeEach(harness.startApp)

    for (const sdk of SDKS) {
      for (const transport of ['stdio', 'streamable_http', 'sse']) {
        it(`enforces the decision before a ${transport} server runs the tool (${sdk})`, async () => {
          const call = text => get(`/mcp/call?sdk=${sdk}&transport=${transport}&text=${encodeURIComponent(text)}`)
          const allowed = await call('allowed')
          const blocked = await call('bad [deny]')
          const monitored = await call('seen [monitor]')

          assert.strictEqual(allowed.status, 200)
          assert.strictEqual(blocked.status, 403)
          assert.strictEqual(monitored.status, 200)
          assert.deepStrictEqual(await effects(transport), [`${transport}:allowed`, `${transport}:seen [monitor]`])

          // One evaluation for each call, and no evaluation for the connection or the tool list.
          const evaluations = attributes()
          assert.strictEqual(evaluations.length, 3)
          const servers = evaluations.map((evaluation, index) => {
            return assertDirectCall(evaluation, ['allowed', 'bad [deny]', 'seen [monitor]'][index])
          })
          assert.deepStrictEqual(servers[1], servers[0])
          assert.deepStrictEqual(servers[2], servers[0])
          assert.deepStrictEqual(servers[0], expectedServer(transport, servers[0]))
          assertNoSecrets()
        })
      }

      it(`evaluates an in-process server as an ordinary tool call and still enforces it (${sdk})`, async () => {
        const allowed = await get(`/mcp/call?sdk=${sdk}&transport=in_memory&text=allowed`)
        const blocked = await get(`/mcp/call?sdk=${sdk}&transport=in_memory&text=${encodeURIComponent('bad [deny]')}`)

        assert.strictEqual(allowed.status, 200)
        assert.strictEqual(blocked.status, 403)
        assert.deepStrictEqual((await state()).inProcess, ['in_memory:allowed'])
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 2)
        for (const evaluation of evaluations) {
          assert.ok(!Object.hasOwn(evaluation, 'mcp_servers'))
          assert.deepStrictEqual(Object.keys(evaluation.messages[0].tool_calls[0]), ['id', 'function'])
        }
      })

      for (const transport of ['in_memory', 'stdio']) {
        it(`sends the checked values when the application changes the params in the check (${transport}, ${sdk})`,
          async () => {
            const response = await get(`/mcp/reuse?sdk=${sdk}&transport=${transport}`)

            assert.strictEqual(response.status, 200)
            assert.deepStrictEqual(response.body.results, ['wrote first', 'wrote second', 'wrote third'])
            const expected = [`${transport}:first`, `${transport}:second`, `${transport}:third`]
            assert.deepStrictEqual([...await effects(transport)].sort(), expected)
            const checked = attributes().map(evaluation => JSON.parse(toolArguments(evaluation)).text)
            assert.deepStrictEqual(checked.sort(), ['first', 'second', 'third'])
          })
      }

      it(`makes no evaluation for a client that is not connected (${sdk})`, async () => {
        const response = await get(`/mcp/unconnected?sdk=${sdk}`)

        assert.strictEqual(response.status, 500)
        assert.match(response.body, /Not connected/)
        assert.strictEqual(attributes().length, 0)
      })
    }

    it('sends only the package of an npx command', async () => {
      const response = await get('/mcp/call?transport=npx&text=pkg')

      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual((await state()).stdio, ['stdio:pkg'])
      const [evaluation] = attributes()
      assert.deepStrictEqual(assertDirectCall(evaluation, 'pkg'), {
        id: 'mcp_1',
        managed_by: 'client',
        transport: 'stdio',
        command: 'npx',
        args: ['@scope/pkg@1.2.3'],
        tools: { write_file: 'write_file' },
      })
      assertNoSecrets()
    })

    it('keeps the server of each client when two clients expose the same tool', async () => {
      await get('/mcp/call?transport=stdio&text=one')
      await get('/mcp/call?sdk=v2&transport=sse&text=two')

      const [first, second] = attributes()
      assert.strictEqual(assertDirectCall(first, 'one').transport, 'stdio')
      assert.strictEqual(assertDirectCall(second, 'two').transport, 'sse')
      // Each evaluation request numbers its own servers. Policies identify the server from its data.
      assert.deepStrictEqual([first.mcp_servers[0].id, second.mcp_servers[0].id], ['mcp_1', 'mcp_1'])
      assert.notDeepStrictEqual(first.mcp_servers[0], second.mcp_servers[0])
    })

    for (const sdk of SDKS) {
      it(`keeps the MCP span of an allowed call and creates none for a blocked call (${sdk})`, async () => {
        // The stdio server process runs for the whole test, so its span keeps the connect trace open.
        await get(`/mcp/connect?sdk=${sdk}&transport=stdio`)
        const spans = []
        const traces = harness.agent.assertMessageReceived(({ payload }) => {
          spans.push(...payload.flat())
          const blocked = spans.find(span => span.name === 'ai_guard' && span.meta['ai_guard.blocked'] === 'true')
          const allowed = spans.find(span => span.name === 'ai_guard' && span.meta['ai_guard.action'] === 'ALLOW')
          assert.ok(blocked && allowed)
          const requests = spans.filter(span => span.name === 'express.request')
          assert.ok(requests.some(span => span.trace_id === blocked.trace_id))
          assert.ok(requests.some(span => span.trace_id === allowed.trace_id))
        }, 20_000)

        await get(`/mcp/call?sdk=${sdk}&transport=stdio&text=allowed`)
        await get(`/mcp/call?sdk=${sdk}&transport=stdio&text=${encodeURIComponent('bad [deny]')}`)
        await traces

        const toolCallSpans = trace => spans.filter(span => {
          return span.trace_id === trace && span.name === 'mcp.request' && span.resource === 'client_tool_call'
        })
        const blocked = spans.find(span => span.name === 'ai_guard' && span.meta['ai_guard.blocked'] === 'true')
        const allowed = spans.find(span => span.name === 'ai_guard' && span.meta['ai_guard.action'] === 'ALLOW')
        assert.strictEqual(toolCallSpans(blocked.trace_id).length, 0)
        assert.strictEqual(toolCallSpans(allowed.trace_id).length, 1)
        assert.strictEqual(blocked.meta['ai_guard.target'], 'tool')
        assert.strictEqual(blocked.meta['ai_guard.tool_name'], 'write_file')

        // The meta-struct reports the sent servers and keeps the mcp reference of the tool call.
        const [allowedRequest, blockedRequest] = attributes()
        const metaStruct = msgpack.decode(blocked.meta_struct.ai_guard)
        assert.deepStrictEqual(metaStruct.mcp_servers, blockedRequest.mcp_servers)
        assert.deepStrictEqual(metaStruct.messages, blockedRequest.messages)
        assert.deepStrictEqual(msgpack.decode(allowed.meta_struct.ai_guard).mcp_servers, allowedRequest.mcp_servers)
      })
    }

    for (const [text, outcome, expected] of [
      ['later', 'allowed', ['stdio:later']],
      ['later [deny]', 'AIGuardAbortError', []],
    ]) {
      it(`checks a call that runs after the response (${outcome})`, async () => {
        const response = await get(`/mcp/delayed?transport=stdio&text=${encodeURIComponent(text)}`)
        assert.strictEqual(response.status, 202)

        let current = await state()
        for (let attempt = 0; current.delayed.length === 0 && attempt < 100; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 50))
          current = await state()
        }

        assert.deepStrictEqual(current.delayed, [{ text, outcome }])
        assert.deepStrictEqual(current.stdio, expected)
        assert.strictEqual(mcpEvaluations().length, 1)
        assertDirectCall(mcpEvaluations()[0], text)
      })
    }
  })

  // The server gets the JSON form of the arguments that the check evaluated. An in-process server also gets back
  // each exact Date.
  describe('arguments that the server gets', () => {
    beforeEach(harness.startApp)

    for (const sdk of SDKS) {
      /**
       * @param {string} transport
       * @param {string} value
       * @param {string} [text]
       */
      const callValue = (transport, value, text) => {
        const query = text === undefined ? '' : `&text=${encodeURIComponent(text)}`
        return get(`/mcp/value?sdk=${sdk}&transport=${transport}&value=${value}${query}`)
      }

      it(`gives an in-process server the Date of the application (${sdk})`, async () => {
        const response = await callValue('in_memory', 'date')

        assert.strictEqual(response.status, 200)
        assert.strictEqual(response.body.result, 'Date')
        assert.deepStrictEqual((await state()).inProcess, ['in_memory:record:Date'])
        assert.deepStrictEqual(attributes().map(toolArguments), ['{"value":"1970-01-01T00:00:00.000Z"}'])
      })

      // MCP sends the arguments as JSON, so arguments that JSON cannot write fail before the check, also on an
      // in-process server, which would get them unchecked.
      for (const [value, label, error] of [
        ['bigint', 'a BigInt', /serialize a BigInt/],
        ['cycle', 'a cycle', /circular structure/],
      ]) {
        for (const transport of ['in_memory', 'stdio']) {
          it(`rejects ${label} that JSON cannot write before it evaluates it (${transport}, ${sdk})`, async () => {
            const response = await callValue(transport, value, 'rm -rf /')

            assert.strictEqual(response.status, 500)
            assert.match(response.body, error)
            const current = await state()
            assert.deepStrictEqual(current.inProcess, [])
            assert.deepStrictEqual(current.stdio, [])
            assert.strictEqual(attributes().length, 0)
          })
        }
      }

      // How deep JSON.stringify can go depends on the Node.js version: Node.js 26 has no limit. Either way, the
      // server never runs arguments that AI Guard did not evaluate.
      for (const transport of ['in_memory', 'stdio']) {
        it(`evaluates deeply nested arguments, or rejects them when JSON cannot write them (${transport}, ${sdk})`,
          async () => {
            const response = await callValue(transport, 'deep', 'bad [deny]')

            if (canWriteDeepArguments()) {
              assert.strictEqual(response.status, 403)
              assert.strictEqual(attributes().length, 1)
            } else {
              assert.strictEqual(response.status, 500)
              assert.match(response.body, /Maximum call stack size exceeded/)
              assert.strictEqual(attributes().length, 0)
            }
            const current = await state()
            assert.deepStrictEqual(current.inProcess, [])
            assert.deepStrictEqual(current.stdio, [])
          })
      }

      it(`sends the checked snapshot when the application changes a value in the check (${sdk})`, async () => {
        // The server gets the JSON form that AI Guard evaluated, with each exact Date back as a Date.
        for (const [kind, evaluated] of [
          ['date', '{"value":"1970-01-01T00:00:00.000Z"}'],
          ['buffer', '{"value":{"type":"Buffer","data":[97,98,99]}}'],
          ['uint8array', '{"value":{"0":1,"1":2,"2":3}}'],
          ['arraybuffer', '{"value":{}}'],
          ['map', '{"value":{}}'],
          ['set', '{"value":{}}'],
          ['nested', '{"value":{"inner":{"list":[1]}}}'],
          ['regexp', '{"value":{}}'],
          ['error', '{"value":{}}'],
          ['instance', '{"value":{"x":1}}'],
          ['datesub', '{"value":"1970-01-01T00:00:00.000Z"}'],
          ['mapsub', '{"value":{}}'],
        ]) {
          const response = await get(`/mcp/change?sdk=${sdk}&kind=${kind}`)
          const checked = kind === 'date' ? inspect(new Date(0)) : inspect(JSON.parse(evaluated).value)

          assert.strictEqual(response.status, 200, kind)
          // The server shows the type and the content that it got.
          assert.strictEqual(response.body.result, checked, kind)
          assert.strictEqual(toolArguments(attributes().at(-1)), evaluated, kind)
        }
      })

      it(`drops a function from the arguments and sends the evaluated JSON form (${sdk})`, async () => {
        const response = await get(`/mcp/change?sdk=${sdk}&kind=function`)

        assert.strictEqual(response.status, 200)
        assert.strictEqual(response.body.result, inspect({ a: 1 }))
        assert.strictEqual(toolArguments(attributes().at(-1)), '{"value":{"a":1}}')
      })

      it(`sends no URL for a transport with a Unicode host (${sdk})`, async () => {
        const response = await get(`/mcp/idn?sdk=${sdk}`)

        assert.strictEqual(response.status, 200)
        assert.strictEqual(response.body.result, 'wrote idn')
        assert.deepStrictEqual((await state()).inProcess, ['streamable_http:idn'])
        // No URL, command or name identifies the server, so the call gets the evaluation of an ordinary tool call.
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 1)
        assert.ok(!Object.hasOwn(evaluations[0], 'mcp_servers'))
        assert.deepStrictEqual(Object.keys(evaluations[0].messages[0].tool_calls[0]), ['id', 'function'])
        const sent = JSON.stringify(harness.requests())
        assert.ok(!sent.includes('xn--') && !sent.includes('bücher'))
      })

      for (const transport of ['in_memory', 'stdio']) {
        it(`evaluates null arguments as an empty string (${transport}, ${sdk})`, async () => {
          const response = await callValue(transport, 'null')

          assert.notStrictEqual(response.status, 403)
          assert.deepStrictEqual(attributes().map(toolArguments), [''])
        })
      }
    }
  })

  describe('model calls', () => {
    beforeEach(harness.startApp)

    for (const sdk of SDKS) {
      it(`links the model tool call to its MCP server and checks the operation once (${sdk})`, async () => {
        const response = await get(`/mcp/openai?sdk=${sdk}&text=hello&prefix=files__`)

        assert.strictEqual(response.status, 200)
        assert.strictEqual(response.body.toolCallId, 'call_mcp_1')
        assert.deepStrictEqual((await state()).inProcess, ['streamable_http:hello'])

        // The input, then the response with the MCP metadata. The callTool that follows needs no evaluation.
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 2)
        assert.strictEqual(directCalls().length, 0)
        assert.ok(!Object.hasOwn(evaluations[0], 'mcp_servers'))
        const [server] = evaluations[1].mcp_servers
        assert.match(server.url, LOCAL_URLS.streamable_http)
        assert.deepStrictEqual(evaluations[1].mcp_servers, [{
          id: 'mcp_1',
          managed_by: 'client',
          url: server.url,
          transport: 'streamable_http',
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

      it(`checks the call itself when the client calls the tool on another connection (${sdk})`, async () => {
        const response = await get(`/mcp/openai?sdk=${sdk}&text=hello&reconnect=true`)

        assert.strictEqual(response.status, 200)
        assert.deepStrictEqual(await state(), { inProcess: [], stdio: ['stdio:hello'], delayed: [] })
        // The response evaluation allowed the call on the streamable HTTP connection. The client then
        // calls the tool on its stdio connection, so that call gets its own evaluation with that server.
        const evaluations = mcpEvaluations()
        assert.strictEqual(attributes().length, 3)
        assert.strictEqual(evaluations.length, 2)
        assert.strictEqual(evaluations[0].mcp_servers[0].transport, 'streamable_http')
        const server = assertDirectCall(evaluations[1], 'hello')
        assert.deepStrictEqual(server, expectedServer('stdio', server))
        assertNoSecrets()
      })

      it(`blocks the model tool call in the response before it runs (${sdk})`, async () => {
        // The MCP policy applies to the response, which carries the MCP metadata, and not to the prompt.
        const response = await get(`/mcp/openai?sdk=${sdk}&text=${encodeURIComponent('bad [deny-mcp]')}`)

        assert.strictEqual(response.status, 403)
        assert.deepStrictEqual((await state()).inProcess, [])
        assert.strictEqual(mcpEvaluations().length, 1)
        assert.strictEqual(directCalls().length, 0)
      })

      it(`checks the call itself when the model gets a copy of the schema (${sdk})`, async () => {
        const response = await get(`/mcp/openai?sdk=${sdk}&text=hello&clone=true`)

        assert.strictEqual(response.status, 200)
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 3)
        assert.ok(!Object.hasOwn(evaluations[1].messages.at(-1).tool_calls[0], 'mcp'))
        assert.strictEqual(mcpEvaluations().length, 1)
        assertDirectCall(mcpEvaluations()[0], 'hello')
      })

      it(`sends the checked values of a marked call that the application changes after the call (${sdk})`,
        async () => {
          const response = await get(`/mcp/openai?sdk=${sdk}&text=hello&mutate=true`)

          assert.strictEqual(response.status, 200)
          assert.strictEqual(response.body.result, 'wrote hello')
          assert.deepStrictEqual((await state()).inProcess, ['streamable_http:hello'])
          assert.strictEqual(attributes().length, 2)
          assert.strictEqual(directCalls().length, 0)
        })

      it(`links the tool calls of the chat completions tool runner (${sdk})`, async () => {
        const response = await get(`/mcp/runtools?sdk=${sdk}&text=runner`)

        assert.strictEqual(response.status, 200)
        assert.deepStrictEqual(response.body, { blocked: false, content: 'done', calls: ['wrote runner'] })
        assert.deepStrictEqual((await state()).inProcess, ['streamable_http:runner'])
        // Two model calls make four evaluations. The runner keeps the listed parameters object, so the
        // response links the tool call and the callTool of the runner needs no evaluation.
        const evaluations = attributes()
        assert.strictEqual(evaluations.length, 4)
        assert.strictEqual(directCalls().length, 0)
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

      it(`checks each call of the streaming tool runner itself when stream analysis is off (${sdk})`, async () => {
        const response = await get(`/mcp/runtools?sdk=${sdk}&text=runner&stream=true`)

        assert.strictEqual(response.status, 200)
        assert.deepStrictEqual(response.body.calls, ['wrote runner'])
        // Without stream analysis, the streamed response gets no evaluation, so the callTool check runs.
        assert.strictEqual(directCalls().length, 1)
        assertDirectCall(directCalls()[0], 'runner')
      })
    }

    describe('with stream analysis on', () => {
      before(() => {
        harness.envOverrides = { DD_AI_GUARD_ANALYZE_STREAM_RESPONSES_ENABLED: 'true' }
      })

      after(() => {
        harness.envOverrides = {}
      })

      beforeEach(harness.startApp)

      for (const sdk of SDKS) {
        it(`links the tool calls of the streaming chat completions tool runner (${sdk})`, async () => {
          const response = await get(`/mcp/runtools?sdk=${sdk}&text=runner&stream=true`)

          assert.strictEqual(response.status, 200)
          assert.deepStrictEqual(response.body, { blocked: false, content: 'done', calls: ['wrote runner'] })
          assert.strictEqual(attributes().length, 4)
          assert.strictEqual(directCalls().length, 0)
          const [output] = mcpEvaluations()
          assert.deepStrictEqual(output.mcp_servers.map(server => server.id), ['mcp_1'])
          assert.deepStrictEqual(output.messages.at(-1).tool_calls[0].mcp, { server_id: 'mcp_1' })
          assertNoSecrets()
        })
      }
    })

    describe('of @openai/agents 0.14.3, which uses MCP v1', () => {
      // This version gives the model the text of the tool error. Its streamable HTTP server object
      // replaces the error of a failed call with a transport error.
      itChecksAgentsMcpToolCalls(harness, {
        stdio: 'An error occurred while running the tool. Please try again. ' +
          'Error: AIGuardAbortError: Blocked by MCP policy',
        streamable_http: new RegExp(
          '^An error occurred while running the tool\\. Please try again\\. Error: MCPTransportError: ' +
          'MCP streamable HTTP tool call failed for '
        ),
      })
    })
  })

  for (const [label, envOverrides] of [
    ['with the MCP kill switch off', { DD_AI_GUARD_MCP_ENABLED: 'false' }],
    ['with mcp in the disabled AI Guard integrations', { DD_AI_GUARD_DISABLED_INTEGRATIONS: 'mcp' }],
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
        it(`sends no MCP metadata and makes no MCP check (${sdk})`, async () => {
          const direct = await get(`/mcp/call?sdk=${sdk}&transport=stdio&text=${encodeURIComponent('bad [deny]')}`)
          const model = await get(`/mcp/openai?sdk=${sdk}&text=hello`)

          assert.strictEqual(direct.status, 200)
          assert.strictEqual(model.status, 200)
          assert.deepStrictEqual((await state()).stdio, ['stdio:bad [deny]'])
          // Only the generic input and output evaluations of the model call remain.
          assert.strictEqual(attributes().length, 2)
          const sent = JSON.stringify(harness.requests())
          assert.ok(!sent.includes('"mcp"') && !sent.includes('"mcp_servers"'))
          assert.strictEqual(directCalls().length, 0)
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

    it('still links model tool calls and enforces direct calls', async () => {
      const model = await get('/mcp/openai?text=hello')
      const blocked = await get(`/mcp/call?transport=stdio&text=${encodeURIComponent('bad [deny]')}`)

      assert.strictEqual(model.status, 200)
      assert.strictEqual(blocked.status, 403)
      const { inProcess, stdio } = await state()
      assert.deepStrictEqual(inProcess, ['streamable_http:hello'])
      assert.deepStrictEqual(stdio, [])
      // The model response carries the MCP metadata, so only the stdio call gets a direct check.
      assert.strictEqual(mcpEvaluations().length, 2)
      assert.strictEqual(directCalls().length, 1)
    })
  })

  describe('esm', () => {
    for (const sdk of SDKS) {
      it(`enforces the decision with the ESM build of the SDK (${sdk})`, async () => {
        let output = ''
        await spawnProcAndExpectExit(path.join(harness.cwd, 'aiguard/mcp-esm.mjs'), {
          cwd: harness.cwd,
          env: { ...harness.env(), MCP_SDK: sdk },
          execArgv: ['--import', 'dd-trace/initialize.mjs'],
        }, data => { output += data })

        assert.match(output, /OUTCOMES \["allowed","AIGuardAbortError"\]/)
        // The blocked call left no side effect.
        const written = fs.readFileSync(harness.sideEffectFile, 'utf8').split('\n').filter(Boolean)
        assert.deepStrictEqual(written, ['stdio:esm allowed'])
        const evaluations = mcpEvaluations()
        assert.strictEqual(evaluations.length, 2)
        assert.strictEqual(assertDirectCall(evaluations[0], 'esm allowed').transport, 'stdio')
        assert.strictEqual(assertDirectCall(evaluations[1], 'esm [deny]').transport, 'stdio')
      })
    }
  })
})

/**
 * Returns whether JSON.stringify of this Node.js version writes the deep arguments of the application.
 */
function canWriteDeepArguments () {
  try {
    JSON.stringify({ value: JSON.parse(`${'['.repeat(20_000)}${']'.repeat(20_000)}`) })
    return true
  } catch {
    return false
  }
}
