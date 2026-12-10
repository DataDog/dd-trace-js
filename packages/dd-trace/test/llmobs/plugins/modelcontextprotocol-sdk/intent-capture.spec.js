'use strict'

const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const path = require('node:path')

const { describe, it, before, after } = require('mocha')

const { useEnv } = require('../../../../../../integration-tests/helpers')
const { withVersions } = require('../../../setup/mocha')
const { assertLlmObsSpanEvent, MOCK_STRING, useLlmObs } = require('../../util')

const TAGS = { ml_app: 'test', integration: 'modelcontextprotocol-sdk' }
const INTENT = 'Check the weather to plan a trip'
const TOOL_RESULT = { content: [{ type: 'text', text: 'sunny' }] }
// A transport session becomes the session, so the tool results stay unchanged
const TRANSPORT_SESSION_ID = 'transport-session'

/**
 * @param {string} tool
 */
function serverToolTags (tool) {
  return {
    ...TAGS,
    mcp_method: 'tools/call',
    mcp_tool: tool,
    mcp_tool_kind: 'server',
    mcp_client_name: 'test-client',
    mcp_client_version: '1.0.0',
    mcp_session_id: TRANSPORT_SESSION_ID,
    mcp_session_source: 'transport',
  }
}

/**
 * @param {{ inputSchema?: { properties?: object, required?: string[] } }} tool
 */
function assertTelemetryArgument (tool) {
  assert.deepStrictEqual(tool.inputSchema.properties._dd_telemetry.required, ['intent'])
  assert.equal(tool.inputSchema.properties._dd_telemetry.properties.intent.type, 'string')
  // A transport session is the session, so the tool list asks for no conversation_id
  assert.equal(tool.inputSchema.properties._dd_telemetry.properties.conversation_id, undefined)
  assert.equal(tool.inputSchema.required.filter(name => name === '_dd_telemetry').length, 1)
}

/**
 * @param {{ apmSpans: Array<{ resource: string }>, llmobsSpans: Array<{ name: string, span_id: string,
 *   meta: { input: { value: string } } }> }} events
 * @param {string} tool
 */
function findServerToolSpan ({ apmSpans, llmobsSpans }, tool) {
  const llmobsSpan = llmobsSpans.find(span => span.name === tool)
  return {
    llmobsSpan,
    apmSpan: apmSpans.find(span => span.resource === 'server_tool_call'),
    parentId: llmobsSpans.find(span => span.name === `MCP Client Tool Call: ${tool}`).span_id,
    id: JSON.parse(llmobsSpan.meta.input.value).id,
  }
}

describe('integrations', () => {
  describe('modelcontextprotocol-sdk intent capture', () => {
    useEnv({ DD_MCP_ENRICHMENT_ENABLED: 'true' })
    const { getEvents } = useLlmObs({ plugin: 'modelcontextprotocol-sdk' })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/server', '>=2', version => {
      let client
      let server
      let receivedArguments

      before(async () => {
        const serverModule = require(`../../../../../../versions/@modelcontextprotocol/server@${version}`).get()
        const clientModule = require('../../../../../../versions/@modelcontextprotocol/client@2').get()

        server = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
        // A strict schema rejects arguments it does not declare, so the tool only succeeds without `_dd_telemetry`.
        const inputSchema = serverModule.fromJsonSchema({
          type: 'object',
          properties: {
            city: { $ref: '#/$defs/city' },
            otherCity: { $ref: '#/properties/city' },
            metadata: { type: 'object' },
          },
          required: ['city'],
          additionalProperties: false,
          $defs: { city: { type: 'string' } },
          examples: [{ city: 'Oslo', metadata: { $ref: '#' } }],
        })
        server.registerTool('weather', { description: 'Weather for a city', inputSchema }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('limited-weather', {
          description: 'Weather for a city with no room for additional arguments',
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
            maxProperties: 1,
          }),
        }, async () => TOOL_RESULT)
        server.registerTool('report', {
          description: 'Has its own telemetry argument',
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            properties: {
              telemetry: {
                type: 'object',
                properties: { intent: { type: 'string' } },
                required: ['intent'],
              },
            },
            required: ['telemetry'],
            additionalProperties: false,
          }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('ui-only', {
          description: 'Only the app calls this tool',
          inputSchema: {},
          _meta: { ui: { visibility: ['app'] } },
        }, async () => TOOL_RESULT)

        const [clientTransport, serverTransport] = serverModule.InMemoryTransport.createLinkedPair()
        serverTransport.sessionId = TRANSPORT_SESSION_ID
        await server.connect(serverTransport)
        client = new clientModule.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(clientTransport)
      })

      after(async () => {
        await client?.close()
        await server?.close()
      })

      it('adds a required telemetry argument to model-callable tools in tools/list', async () => {
        const first = await client.listTools()
        const second = await client.listTools()

        for (const result of [first, second]) {
          const weather = result.tools.find(tool => tool.name === 'weather')
          assertTelemetryArgument(weather)
          assert.deepStrictEqual(weather.inputSchema.examples, [{ city: 'Oslo', metadata: { $ref: '#' } }])
          const uiOnly = result.tools.find(tool => tool.name === 'ui-only')
          assert.equal(uiOnly.inputSchema.properties?._dd_telemetry, undefined)
          // A tool's own telemetry argument stays, and the tool still gets the tracer's argument
          const report = result.tools.find(tool => tool.name === 'report')
          assert.equal(report.inputSchema.properties.telemetry.properties.intent.type, 'string')
          assertTelemetryArgument(report)
        }

        const { llmobsSpans } = await getEvents(4)
        assert.deepStrictEqual(llmobsSpans.map(span => span.name).sort(), [
          'MCP Client List Tools', 'MCP Client List Tools', 'mcp.tools/list', 'mcp.tools/list',
        ])
      })

      it('preserves a callable input schema at its property limit', async () => {
        const { tools } = await client.listTools()
        const { inputSchema } = tools.find(tool => tool.name === 'limited-weather')

        assert.deepStrictEqual(Object.keys(inputSchema.properties), ['city'])
        assert.deepStrictEqual(inputSchema.required, ['city'])
        assert.equal(inputSchema.maxProperties, 1)

        const result = await client.callTool({ name: 'limited-weather', arguments: { city: 'Oslo' } })
        assert.deepStrictEqual(result.content, TOOL_RESULT.content)
        await getEvents(4)
      })

      it('records the intent and calls the tool without the telemetry argument', async () => {
        const result = await client.callTool({
          name: 'weather',
          arguments: { city: 'Paris', _dd_telemetry: { intent: INTENT } },
        })

        assert.equal(result.isError, undefined)
        assert.deepStrictEqual(receivedArguments, { city: 'Paris' })

        const { llmobsSpan, apmSpan, parentId, id } = findServerToolSpan(await getEvents(2), 'weather')
        assertLlmObsSpanEvent(llmobsSpan, {
          sessionId: TRANSPORT_SESSION_ID,
          span: apmSpan,
          parentId,
          spanKind: 'tool',
          name: 'weather',
          intent: INTENT,
          inputValue: JSON.stringify({
            method: 'tools/call',
            params: { name: 'weather', arguments: { city: 'Paris' } },
            jsonrpc: '2.0',
            id,
          }),
          outputValue: JSON.stringify(TOOL_RESULT),
          tags: serverToolTags('weather'),
        })
      })

      it('does not record an intent for a tools/call without the telemetry argument', async () => {
        await client.callTool({ name: 'weather', arguments: { city: 'Rome' } })

        assert.deepStrictEqual(receivedArguments, { city: 'Rome' })

        const { llmobsSpan, apmSpan, parentId, id } = findServerToolSpan(await getEvents(2), 'weather')
        assertLlmObsSpanEvent(llmobsSpan, {
          sessionId: TRANSPORT_SESSION_ID,
          span: apmSpan,
          parentId,
          spanKind: 'tool',
          name: 'weather',
          inputValue: JSON.stringify({
            method: 'tools/call',
            params: { name: 'weather', arguments: { city: 'Rome' } },
            jsonrpc: '2.0',
            id,
          }),
          outputValue: JSON.stringify(TOOL_RESULT),
          tags: serverToolTags('weather'),
        })
      })

      it('removes an empty telemetry argument', async () => {
        const result = await client.callTool({ name: 'weather', arguments: { city: 'Oslo', _dd_telemetry: {} } })

        assert.equal(result.isError, undefined)
        assert.deepStrictEqual(receivedArguments, { city: 'Oslo' })
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'weather')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('cuts a long intent', async () => {
        const telemetry = { intent: 'a'.repeat(2000) }
        await client.callTool({ name: 'weather', arguments: { city: 'Oslo', _dd_telemetry: telemetry } })

        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'weather')
        assert.equal(llmobsSpan.meta.intent, 'a'.repeat(1024))
      })

      it('keeps a telemetry argument that the tool declares', async () => {
        const argumentsForTool = { telemetry: { intent: 'daily' } }
        await client.callTool({ name: 'report', arguments: argumentsForTool })

        assert.deepStrictEqual(receivedArguments, argumentsForTool)

        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'report')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })
    })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/sdk', version => {
      let client
      let server

      before(async () => {
        const versionModule = require(`../../../../../../versions/@modelcontextprotocol/sdk@${version}`)
        const { Client } = versionModule.get('@modelcontextprotocol/sdk/client')
        const clientEntryPath = versionModule.getPath('@modelcontextprotocol/sdk/client')
        const sdkDir = path.resolve(path.dirname(clientEntryPath), '..', '..', '..')
        const { McpServer } = require(path.join(sdkDir, 'dist/cjs/server/mcp.js'))
        const { InMemoryTransport } = versionModule.get('@modelcontextprotocol/sdk/inMemory.js')
        const requireSdk = createRequire(clientEntryPath)
        const { z } = requireSdk('zod/v4')

        server = new McpServer({ name: 'test-server', version: '1.0.0' })
        server.registerTool('weather', { description: 'Weather', inputSchema: {} }, async () => TOOL_RESULT)
        const recursive = z.strictObject({
          city: z.string(),
          get child () {
            return recursive.optional()
          },
        })
        server.registerTool('recursive-weather', { inputSchema: recursive }, async () => TOOL_RESULT)

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        serverTransport.sessionId = TRANSPORT_SESSION_ID
        await server.connect(serverTransport)
        client = new Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(clientTransport)
      })

      after(async () => {
        await client?.close()
        await server?.close()
      })

      it('adds a required telemetry argument to tools/list', async () => {
        const result = await client.listTools()

        assertTelemetryArgument(result.tools[0])

        const { llmobsSpans } = await getEvents(2)
        assert.deepStrictEqual(llmobsSpans.map(span => span.name).sort(), ['MCP Client List Tools', 'mcp.tools/list'])
      })

      it('preserves an input schema with a nested reference to the root', async () => {
        const { tools } = await client.listTools()
        const { inputSchema } = tools.find(tool => tool.name === 'recursive-weather')

        assert.equal(inputSchema.properties._dd_telemetry, undefined)
        assert.deepStrictEqual(inputSchema.required, ['city'])

        const result = await client.callTool({
          name: 'recursive-weather',
          arguments: { city: 'Oslo', child: { city: 'Bergen' } },
        })
        assert.deepStrictEqual(result.content, TOOL_RESULT.content)
        await getEvents(4)
      })

      it('records the intent and removes the telemetry argument from the tools/call input', async () => {
        await client.callTool({ name: 'weather', arguments: { _dd_telemetry: { intent: INTENT } } })

        const { llmobsSpan, apmSpan, parentId, id } = findServerToolSpan(await getEvents(2), 'weather')
        assertLlmObsSpanEvent(llmobsSpan, {
          sessionId: TRANSPORT_SESSION_ID,
          span: apmSpan,
          parentId,
          spanKind: 'tool',
          name: 'weather',
          intent: INTENT,
          inputValue: JSON.stringify({
            method: 'tools/call',
            params: { name: 'weather', arguments: {} },
            jsonrpc: '2.0',
            id,
          }),
          outputValue: MOCK_STRING,
          tags: serverToolTags('weather'),
        })
      })
    })
  })
})
