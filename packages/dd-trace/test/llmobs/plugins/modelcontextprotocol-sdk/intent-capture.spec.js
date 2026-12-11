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
const APP_ARGUMENTS = { _dd_telemetry: { intent: 'daily' } }
const MARKED_ARGUMENTS = { _dd_telemetry: { _dd_injected: 'text', intent: INTENT } }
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
      const jsonSchemaDrafts = ['draft-2020-12', 'draft-07']
      let client
      let clientModule
      let server
      let serverModule
      let receivedArguments
      let weatherTool
      let telemetrySchema

      before(async () => {
        const serverVersion = require(`../../../../../../versions/@modelcontextprotocol/server@${version}`)
        serverModule = serverVersion.get()
        const { Ajv, AjvJsonSchemaValidator } = serverVersion.get('@modelcontextprotocol/server/validators/ajv')
        clientModule = require('../../../../../../versions/@modelcontextprotocol/client@2').get()
        const zod = require('../../../../../../versions/@modelcontextprotocol/sdk@1').get('zod/v4')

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
          $comment: 'City name for weather lookup',
          examples: [{ city: 'Oslo', metadata: { $ref: '#' } }],
        })
        weatherTool = server.registerTool('weather', { description: 'Weather for a city', inputSchema }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('zod-weather', { inputSchema: zod.object({ city: zod.string() }) }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        const city = zod.string()
        const route = zod.strictObject({ origin: city, destination: city })
        for (const draft of jsonSchemaDrafts) {
          const schema = zod.toJSONSchema(route, { target: draft, reused: 'ref' })
          server.registerTool(`route-${draft}`, {
            inputSchema: serverModule.fromJsonSchema(schema),
          }, async args => {
            receivedArguments = args
            return TOOL_RESULT
          })
        }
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
        telemetrySchema = serverModule.fromJsonSchema({
          type: 'object',
          properties: {
            _dd_telemetry: { type: 'object', properties: { intent: { type: 'string' } }, required: ['intent'] },
          },
          required: ['_dd_telemetry'],
        })
        server.registerTool('report-object', {
          description: 'Has its own structured telemetry argument',
          inputSchema: telemetrySchema,
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('open-input', {
          inputSchema: serverModule.fromJsonSchema({ type: 'object' }),
        }, args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('composed', {
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            anyOf: [
              { properties: { _dd_telemetry: { type: 'object' } }, required: ['_dd_telemetry'] },
              { properties: { city: { type: 'string' } }, required: ['city'] },
            ],
          }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('pattern', {
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            patternProperties: { '^_dd_telemetry$': { type: 'object' } },
            additionalProperties: false,
          }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        const additionalSchemas = [
          ['string', { type: 'string' }],
          ['object', { type: 'object' }],
          ['null', { type: 'null' }],
          ['scalar-union', { type: ['string', 'number'] }],
          ['nullable-union', { type: ['string', 'null'] }],
          ['nullable-string', { type: 'string', nullable: true }],
          ['coerced-string', { type: 'string' }, new AjvJsonSchemaValidator(new Ajv({ coerceTypes: true }))],
        ]
        for (const [name, additionalProperties, validator] of additionalSchemas) {
          server.registerTool(`additional-${name}`, {
            inputSchema: serverModule.fromJsonSchema({
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
              additionalProperties,
            }, validator),
          }, async args => {
            receivedArguments = args
            return TOOL_RESULT
          })
        }
        server.registerTool('additional-reference', {
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
            definitions: { telemetry: { type: 'object' } },
            additionalProperties: { $ref: '#/definitions/telemetry' },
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
        server.registerTool('no-schema', {}, async () => TOOL_RESULT)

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

      it('keeps a declared telemetry object without first listing tools', async () => {
        const result = await client.callTool({ name: 'report-object', arguments: APP_ARGUMENTS })

        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'report-object')
        assert.deepStrictEqual(JSON.parse(llmobsSpan.meta.input.value).params.arguments, APP_ARGUMENTS)
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      for (const type of ['string', 'scalar-union', 'nullable-string', 'nullable-union', 'null']) {
        it(`strips cached telemetry with an additional ${type} schema`, async () => {
          const name = `additional-${type}`
          const args = { city: 'Oslo' }
          const result = await client.callTool({ name, arguments: { ...args, _dd_telemetry: { intent: INTENT } } })

          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, args)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, INTENT)
        })
      }

      it('leaves a non-object input schema to SDK validation', async () => {
        const name = 'array-input'
        const tool = server.registerTool(name, {
          inputSchema: serverModule.fromJsonSchema({ type: 'array', items: { type: 'string' } }),
        }, async () => TOOL_RESULT)

        try {
          const result = await client.callTool({ name, arguments: { _dd_telemetry: { intent: INTENT } } })
          assert.equal(result.isError, true)
          assert.match(result.content[0].text, /must be array/)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, undefined)
        } finally {
          tool.remove()
        }
      })

      for (const [type, telemetry, parsedTelemetry = telemetry] of [
        ['string', 'app'], ['object', { intent: INTENT }], ['null', null],
        ['nullable-union', null], ['nullable-string', null], ['coerced-string', null, ''],
        ['reference', { intent: INTENT }],
      ]) {
        it(`keeps an app argument accepted by the additional ${type} schema`, async () => {
          const name = `additional-${type}`
          const args = { city: 'Oslo', _dd_telemetry: telemetry }
          const result = await client.callTool({ name, arguments: args })

          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { ...args, _dd_telemetry: parsedTelemetry })
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, undefined)
        })
      }

      for (const draft of jsonSchemaDrafts) {
        it(`strips cached telemetry for a closed ${draft} schema with nested references`, async () => {
          const name = `route-${draft}`
          const args = { origin: 'Oslo', destination: 'Paris' }
          const result = await client.callTool({ name, arguments: { ...args, _dd_telemetry: { intent: INTENT } } })

          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, args)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, INTENT)
        })
      }

      it('adds a required telemetry argument to model-callable tools in tools/list', async () => {
        const first = await client.listTools()
        const second = await client.listTools()

        for (const result of [first, second]) {
          const weather = result.tools.find(tool => tool.name === 'weather')
          assertTelemetryArgument(weather)
          assert.deepStrictEqual(weather.inputSchema.examples, [{ city: 'Oslo', metadata: { $ref: '#' } }])
          assertTelemetryArgument(result.tools.find(tool => tool.name === 'zod-weather'))
          assertTelemetryArgument(result.tools.find(tool => tool.name === 'no-schema'))
          assertTelemetryArgument(result.tools.find(tool => tool.name === 'additional-string'))
          assertTelemetryArgument(result.tools.find(tool => tool.name === 'additional-scalar-union'))
          for (const draft of jsonSchemaDrafts) {
            assertTelemetryArgument(result.tools.find(tool => tool.name === `route-${draft}`))
          }
          const uiOnly = result.tools.find(tool => tool.name === 'ui-only')
          assert.equal(uiOnly.inputSchema.properties?._dd_telemetry, undefined)
          // A tool's own telemetry argument stays, and the tool still gets the tracer's argument
          const report = result.tools.find(tool => tool.name === 'report')
          assert.equal(report.inputSchema.properties.telemetry.properties.intent.type, 'string')
          assertTelemetryArgument(report)
          for (const name of [
            'composed', 'pattern', 'additional-null', 'additional-nullable-union', 'additional-nullable-string',
          ]) {
            const tool = result.tools.find(tool => tool.name === name)
            assert.equal(tool.inputSchema.properties?._dd_telemetry, undefined)
          }
        }

        const { llmobsSpans } = await getEvents(4)
        assert.deepStrictEqual(llmobsSpans.map(span => span.name).sort(), [
          'MCP Client List Tools', 'MCP Client List Tools', 'mcp.tools/list', 'mcp.tools/list',
        ])
      })

      it('strips cached telemetry after the tool adds a property limit or becomes UI-only', async () => {
        const name = 'limited-weather'
        const schema = {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false,
        }
        const tool = server.registerTool(name, { inputSchema: serverModule.fromJsonSchema(schema) }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })

        try {
          const { tools } = await client.listTools()
          assertTelemetryArgument(tools.find(tool => tool.name === name))
          tool.update({ paramsSchema: serverModule.fromJsonSchema({ ...schema, maxProperties: 1 }) })

          const call = { name, arguments: { city: 'Oslo', _dd_telemetry: { intent: INTENT } } }
          const result = await client.callTool(call)
          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { city: 'Oslo' })

          const updated = await client.listTools()
          const { inputSchema } = updated.tools.find(tool => tool.name === name)
          assert.deepStrictEqual(Object.keys(inputSchema.properties), ['city'])
          assert.deepStrictEqual(inputSchema.required, ['city'])
          assert.equal(inputSchema.maxProperties, 1)

          const { llmobsSpan } = findServerToolSpan(await getEvents(6), name)
          assert.equal(llmobsSpan.meta.intent, INTENT)

          tool.update({
            paramsSchema: serverModule.fromJsonSchema(schema),
            _meta: { ui: { visibility: ['app'] } },
          })
          assert.deepStrictEqual(await client.callTool(call), TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { city: 'Oslo' })
          const refreshed = (await client.listTools()).tools.find(tool => tool.name === name)
          assert.equal(refreshed.inputSchema.properties._dd_telemetry, undefined)
          assert.equal(findServerToolSpan(await getEvents(4), name).llmobsSpan.meta.intent, INTENT)
        } finally {
          tool.remove()
        }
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

      it('records intent for a tool without an input schema', async () => {
        const result = await client.callTool({ name: 'no-schema', arguments: { _dd_telemetry: { intent: INTENT } } })
        assert.deepStrictEqual(result, TOOL_RESULT)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'no-schema')
        assert.equal(llmobsSpan.meta.intent, INTENT)
      })

      it('records intent for a Zod object that strips unknown arguments', async () => {
        const result = await client.callTool({
          name: 'zod-weather',
          arguments: { city: 'Oslo', _dd_telemetry: { intent: INTENT } },
        })
        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, { city: 'Oslo' })
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'zod-weather')
        assert.equal(llmobsSpan.meta.intent, INTENT)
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

      it('uses the updated schema without another tools/list request', async () => {
        weatherTool.update({ paramsSchema: telemetrySchema })
        const result = await client.callTool({ name: 'weather', arguments: APP_ARGUMENTS })

        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'weather')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('keeps arguments accepted through a composed schema', async () => {
        const result = await client.callTool({ name: 'composed', arguments: APP_ARGUMENTS })
        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'composed')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('keeps telemetry matched by patternProperties', async () => {
        const result = await client.callTool({ name: 'pattern', arguments: APP_ARGUMENTS })
        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'pattern')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('strips cached telemetry after a nonmatching input pattern is added', async () => {
        const inputSchema = { type: 'object', additionalProperties: false }
        const registered = server.registerTool('pattern-update', {
          inputSchema: serverModule.fromJsonSchema(inputSchema),
        }, args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        try {
          const { tools } = await client.listTools()
          await getEvents(2)
          assertTelemetryArgument(tools.find(tool => tool.name === 'pattern-update'))

          registered.update({
            paramsSchema: serverModule.fromJsonSchema({
              ...inputSchema,
              patternProperties: { '^x-': { type: 'string' } },
            }),
          })
          const result = await client.callTool({
            name: 'pattern-update',
            arguments: { 'x-location': 'Paris', _dd_telemetry: { intent: INTENT } },
          })

          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { 'x-location': 'Paris' })
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'pattern-update')
          assert.equal(llmobsSpan.meta.intent, INTENT)
        } finally {
          registered.remove()
        }
      })

      it('keeps the argument when a custom validator owns an unsupported input pattern', async () => {
        const validator = { getValidator: () => data => ({ valid: true, data }) }
        const registered = server.registerTool('custom-pattern', {
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            additionalProperties: false,
            patternProperties: { '[': { type: 'object' } },
          }, validator),
        }, args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        try {
          const result = await client.callTool({ name: 'custom-pattern', arguments: APP_ARGUMENTS })
          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'custom-pattern')
          assert.equal(llmobsSpan.meta.intent, undefined)
        } finally {
          registered.remove()
        }
      })

      it('captures marked intent for an open schema and preserves an explicit telemetry field', async () => {
        const { tools } = await client.listTools()
        await getEvents(2)
        const schema = tools.find(tool => tool.name === 'open-input').inputSchema.properties._dd_telemetry
        assert.deepStrictEqual(schema.required, ['_dd_injected', 'intent'])
        assert.equal(schema.properties.conversation_id, undefined)

        for (const [name, expectedArguments, expectedIntent] of [
          ['open-input', {}, INTENT],
          ['report-object', MARKED_ARGUMENTS, undefined],
        ]) {
          const result = await client.callTool({ name, arguments: MARKED_ARGUMENTS })
          assert.deepStrictEqual(result.content, TOOL_RESULT.content)
          assert.deepStrictEqual(receivedArguments, expectedArguments)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, expectedIntent)
        }
      })

      it('preserves the native errors and inputs for unknown and disabled tools', async () => {
        weatherTool.disable()
        for (const [name, message] of [['weather', /Tool weather disabled/], ['missing', /Tool missing not found/]]) {
          await assert.rejects(client.callTool({ name, arguments: APP_ARGUMENTS }), { code: -32602, message })
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.deepStrictEqual(JSON.parse(llmobsSpan.meta.input.value).params.arguments, APP_ARGUMENTS)
          assert.equal(llmobsSpan.meta.intent, undefined)
        }
      })

      it('does not extend a replacement tools/list handler', async () => {
        const tool = { name: 'replacement', inputSchema: { type: 'object' } }
        server.server.setRequestHandler('tools/list', () => ({ tools: [tool] }))
        server.registerTool(tool.name, {}, async () => TOOL_RESULT)

        const result = await client.listTools()

        assert.deepStrictEqual(result.tools, [tool])
        await getEvents(2)
      })

      it('strips cached telemetry for a managed dispatch already selected before replacement', async () => {
        const localServer = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
        localServer.registerTool('weather', {
          inputSchema: serverModule.fromJsonSchema({ type: 'object', additionalProperties: false }),
        }, args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        const [clientTransport, serverTransport] = serverModule.InMemoryTransport.createLinkedPair()
        serverTransport.sessionId = TRANSPORT_SESSION_ID
        let replacing = false
        serverTransport.onmessage = message => {
          if (message.method !== 'tools/call' || replacing) return
          replacing = true
          // The SDK selects the handler in this stack and dispatches it in a later promise turn.
          queueMicrotask(() => {
            localServer.server.setRequestHandler('tools/call', request => {
              receivedArguments = request.params.arguments
              return TOOL_RESULT
            })
          })
        }
        const localClient = new clientModule.Client({ name: 'test-client', version: '1.0.0' })
        try {
          await localServer.connect(serverTransport)
          await localClient.connect(clientTransport)
          const { tools } = await localClient.listTools()
          assertTelemetryArgument(tools[0])
          await getEvents(2)

          const pending = await localClient.callTool({ name: 'weather', arguments: APP_ARGUMENTS })
          assert.deepStrictEqual(pending, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, {})
          assert.equal(findServerToolSpan(await getEvents(2), 'weather').llmobsSpan.meta.intent, 'daily')

          const later = await localClient.callTool({ name: 'weather', arguments: MARKED_ARGUMENTS })
          assert.deepStrictEqual(later, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, MARKED_ARGUMENTS)
          assert.equal(findServerToolSpan(await getEvents(2), 'weather').llmobsSpan.meta.intent, undefined)
        } finally {
          await Promise.all([localClient.close(), localServer.close()])
        }
      })
    })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/sdk', version => {
      let client
      let server
      let receivedArguments
      let callToolRequestSchema

      before(async () => {
        const versionModule = require(`../../../../../../versions/@modelcontextprotocol/sdk@${version}`)
        const { Client } = versionModule.get('@modelcontextprotocol/sdk/client')
        const clientEntryPath = versionModule.getPath('@modelcontextprotocol/sdk/client')
        const sdkDir = path.resolve(path.dirname(clientEntryPath), '..', '..', '..')
        const { McpServer } = require(path.join(sdkDir, 'dist/cjs/server/mcp.js'))
        const { InMemoryTransport } = versionModule.get('@modelcontextprotocol/sdk/inMemory.js')
        const requireSdk = createRequire(clientEntryPath)
        callToolRequestSchema = versionModule.get('@modelcontextprotocol/sdk/types.js').CallToolRequestSchema
        const zod = versionModule.get('zod')
        const zodV3 = versionModule.get('zod/v3')
        const zodV4 = requireSdk('zod/v4')

        server = new McpServer({ name: 'test-server', version: '1.0.0' })
        server.registerTool('weather', { inputSchema: zodV3.object({}) }, async () => TOOL_RESULT)
        const recursive = zodV4.strictObject({
          city: zodV4.string(),
          get child () {
            return recursive.optional()
          },
        })
        server.registerTool('recursive-weather', { inputSchema: recursive }, async () => TOOL_RESULT)
        server.registerTool('report-object', {
          description: 'Has its own structured telemetry argument',
          inputSchema: zod.object({ _dd_telemetry: zod.object({ intent: zod.string() }) }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('composed', {
          inputSchema: zod.union([
            zod.object({ _dd_telemetry: zod.object({ intent: zod.string() }) }),
            zod.object({ city: zod.string() }),
          ]),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        for (const [name, inputSchema] of [
          ['catchall', zodV3.object({}).catchall(zodV3.unknown())],
          ['catchall-string-v3', zodV3.object({}).catchall(zodV3.string())],
          ['catchall-string-v4', zodV4.object({}).catchall(zodV4.string())],
          ['catchall-coerce-v3', zodV3.object({}).catchall(zodV3.coerce.string())],
          ['catchall-coerce-v4', zodV4.object({}).catchall(zodV4.coerce.string())],
          ['passthrough-v3', zodV3.object({}).passthrough()],
          ['passthrough-v4', zodV4.object({}).passthrough()],
        ]) {
          server.registerTool(name, { inputSchema }, async args => {
            receivedArguments = args
            return TOOL_RESULT
          })
        }

        server.registerResource('weather-data', 'weather://current', {}, async () => ({
          contents: [{ uri: 'weather://current', text: 'sunny' }],
        }))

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

      it('leaves a missing tool name and its arguments to SDK validation', async () => {
        const tool = server.registerTool('undefined', {}, async () => TOOL_RESULT)

        try {
          await assert.rejects(client.callTool({ arguments: APP_ARGUMENTS }), { code: -32603, message: /name/ })
          const { llmobsSpans } = await getEvents(2)
          const span = llmobsSpans.find(span => span.name === 'unknown_tool')
          assert.deepStrictEqual(JSON.parse(span.meta.input.value).params.arguments, APP_ARGUMENTS)
        } finally {
          tool.remove()
        }
      })

      it('keeps resource listings and spans unchanged', async () => {
        const result = await client.listResources()

        assert.deepStrictEqual(result.resources, [{ name: 'weather-data', uri: 'weather://current' }])
        const { llmobsSpans } = await getEvents(1)
        assert.deepStrictEqual(llmobsSpans.map(span => span.name), ['mcp.resources/list'])
      })

      it('keeps a declared telemetry object without first listing tools', async () => {
        const result = await client.callTool({ name: 'report-object', arguments: APP_ARGUMENTS })

        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'report-object')
        assert.deepStrictEqual(JSON.parse(llmobsSpan.meta.input.value).params.arguments, APP_ARGUMENTS)
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('adds a required telemetry argument to tools/list', async () => {
        const result = await client.listTools()

        assertTelemetryArgument(result.tools[0])
        for (const name of ['catchall-string-v3', 'catchall-string-v4']) {
          assertTelemetryArgument(result.tools.find(tool => tool.name === name))
        }
        for (const name of [
          'composed', 'catchall', 'catchall-coerce-v3', 'catchall-coerce-v4', 'passthrough-v3', 'passthrough-v4',
        ]) {
          assert.equal(result.tools.find(tool => tool.name === name).inputSchema.properties?._dd_telemetry, undefined)
        }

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

      for (const version of ['v3', 'v4']) {
        it(`strips cached telemetry when the Zod ${version} catchall requires a string`, async () => {
          const name = `catchall-string-${version}`
          const args = { label: 'Oslo' }
          const result = await client.callTool({ name, arguments: { ...args, _dd_telemetry: { intent: INTENT } } })

          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, args)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, INTENT)
        })

        it(`keeps application telemetry that a Zod ${version} catchall can coerce`, async () => {
          const name = `catchall-coerce-${version}`
          const result = await client.callTool({ name, arguments: APP_ARGUMENTS })

          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { _dd_telemetry: '[object Object]' })
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, undefined)
        })
      }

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

      it('keeps arguments accepted through a composed schema', async () => {
        const result = await client.callTool({ name: 'composed', arguments: APP_ARGUMENTS })
        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'composed')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('keeps telemetry accepted by catchall and passthrough schemas', async () => {
        for (const name of ['catchall', 'passthrough-v3', 'passthrough-v4']) {
          const result = await client.callTool({ name, arguments: APP_ARGUMENTS })
          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, APP_ARGUMENTS)
          const { llmobsSpan } = findServerToolSpan(await getEvents(2), name)
          assert.equal(llmobsSpan.meta.intent, undefined)
        }
      })

      it('does not strip arguments when a custom handler replaces managed dispatch', async () => {
        server.server.setRequestHandler(callToolRequestSchema, request => {
          receivedArguments = request.params.arguments
          return TOOL_RESULT
        })
        server.registerTool('late-weather', {}, async () => TOOL_RESULT)
        const result = await client.callTool({ name: 'weather', arguments: MARKED_ARGUMENTS })

        assert.deepStrictEqual(result, TOOL_RESULT)
        assert.deepStrictEqual(receivedArguments, MARKED_ARGUMENTS)
        const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'weather')
        assert.equal(llmobsSpan.meta.intent, undefined)
      })

      it('captures marked intent for SDK 1 low-level handlers', async () => {
        const versionModule = require(`../../../../../../versions/@modelcontextprotocol/sdk@${version}`)
        const { Client } = versionModule.get('@modelcontextprotocol/sdk/client')
        const { Server } = versionModule.get('@modelcontextprotocol/sdk/server/index.js')
        const { InMemoryTransport } = versionModule.get('@modelcontextprotocol/sdk/inMemory.js')
        const { ListToolsRequestSchema } = versionModule.get('@modelcontextprotocol/sdk/types.js')
        const rawServer = new Server({ name: 'test-server', version: '1.0.0' }, { capabilities: { tools: {} } })
        rawServer.setRequestHandler(ListToolsRequestSchema, () => ({
          tools: [{
            name: 'weather',
            inputSchema: { type: 'object', additionalProperties: false },
          }, {
            name: 'report-object',
            inputSchema: { type: 'object', properties: { _dd_telemetry: { type: 'object' } } },
          }, {
            name: 'ui-only',
            _meta: { ui: { visibility: ['app'] } },
            inputSchema: { type: 'object' },
          }],
        }))
        rawServer.setRequestHandler(callToolRequestSchema, request => {
          receivedArguments = request.params.arguments
          return TOOL_RESULT
        })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        serverTransport.sessionId = TRANSPORT_SESSION_ID
        const rawClient = new Client({ name: 'test-client', version: '1.0.0' })
        try {
          await rawServer.connect(serverTransport)
          await rawClient.connect(clientTransport)
          const { tools } = await rawClient.listTools()
          await getEvents(2)
          const schema = tools[0].inputSchema.properties._dd_telemetry
          assert.deepStrictEqual(schema.required, ['_dd_injected', 'intent'])
          assert.equal(schema.properties.conversation_id, undefined)
          assert.deepStrictEqual(tools[1].inputSchema.properties._dd_telemetry, { type: 'object' })
          assert.equal(tools[2].inputSchema.properties?._dd_telemetry, undefined)

          for (const [args, expectedArguments, expectedIntent] of [
            [APP_ARGUMENTS, APP_ARGUMENTS, undefined],
            [MARKED_ARGUMENTS, {}, INTENT],
          ]) {
            assert.deepStrictEqual(await rawClient.callTool({ name: 'weather', arguments: args }), TOOL_RESULT)
            assert.deepStrictEqual(receivedArguments, expectedArguments)
            const { llmobsSpan } = findServerToolSpan(await getEvents(2), 'weather')
            assert.equal(llmobsSpan.meta.intent, expectedIntent)
          }
        } finally {
          await Promise.all([rawClient.close(), rawServer.close()])
        }
      })
    })
  })
})
