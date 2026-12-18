'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { promisify } = require('node:util')

const { describe, it, before, after } = require('mocha')

const { useEnv } = require('../../../../../../integration-tests/helpers')
const agent = require('../../../plugins/agent')
const { withVersions } = require('../../../setup/mocha')
const { useLlmObs } = require('../../util')
const { withStatelessHttpClients } = require('./fixtures/stateless-http')

const exec = promisify(execFile)
const TOOL_RESULT = { content: [{ type: 'text', text: 'sunny' }] }
const FORECAST_SCHEMA = {
  type: 'object',
  properties: { high: { type: 'number' } },
  additionalProperties: false,
}
const FORECAST_RESULT = { content: [{ type: 'text', text: '{"high":20}' }], structuredContent: { high: 20 } }
const ECHOED_ID = '0123456789abcdef0123456789abcdef'
const INTENT = 'Check the weather to plan a trip'
const CONVERSATION_ID_PATTERN = /^\{"_dd_telemetry": \{"conversation_id": "([0-9a-f]{32})"\}\}$/

/**
 * @param {{ llmobsSpans: Array<{ name: string, session_id?: string, meta: { input: { value: string } } }> }} events
 */
function findServerToolSpan ({ llmobsSpans }) {
  return llmobsSpans.find(span => span.name === 'weather')
}

/**
 * @param {{ content: Array<{ text?: string }> }} result
 */
function getInstructedConversationId (result) {
  return result.content.at(-1).text?.match(CONVERSATION_ID_PATTERN)?.[1]
}

/**
 * @param {{ tags: string[] }} span
 */
function getSessionSource (span) {
  return span.tags.find(tag => tag.startsWith('mcp_session_source:'))?.slice('mcp_session_source:'.length)
}

/**
 * @param {string} version
 */
function loadSdk1 (version) {
  const versionModule = require(`../../../../../../versions/@modelcontextprotocol/sdk@${version}`)
  const { Client } = versionModule.get('@modelcontextprotocol/sdk/client')
  const clientEntryPath = versionModule.getPath('@modelcontextprotocol/sdk/client')
  const sdkDir = path.resolve(path.dirname(clientEntryPath), '..', '..', '..')
  const { McpServer } = require(path.join(sdkDir, 'dist/cjs/server/mcp.js'))
  const { InMemoryTransport } = versionModule.get('@modelcontextprotocol/sdk/inMemory.js')

  /**
   * @param {string} [transportSessionId]
   */
  return async function connect (transportSessionId) {
    const server = new McpServer({ name: 'test-server', version: '1.0.0' })
    server.registerTool('weather', { description: 'Weather', inputSchema: {} }, async () => TOOL_RESULT)

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    if (transportSessionId) serverTransport.sessionId = transportSessionId
    await server.connect(serverTransport)
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    await client.connect(clientTransport)
    return { client, server }
  }
}

describe('integrations', () => {
  describe('modelcontextprotocol-sdk session capture', () => {
    useEnv({ DD_MCP_CAPTURE_INTENT: 'false' })
    const { getEvents } = useLlmObs({ plugin: 'modelcontextprotocol-sdk' })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/server', '>=2', version => {
      let serverModule
      let clientModule
      let receivedArguments

      /**
       * @param {{ additionalProperties?: boolean, maxProperties?: number }} [forecastConstraints]
       */
      function createServer (forecastConstraints) {
        const server = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
        const inputSchema = serverModule.fromJsonSchema({
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false,
        })
        const weather = server.registerTool('weather', {
          description: 'Weather for a city',
          inputSchema,
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('broken', { description: 'Fails without a message', inputSchema: {} }, async () => ({
          isError: true,
          content: [],
        }))
        const forecast = server.registerTool('forecast', {
          description: 'Has an output schema',
          inputSchema: serverModule.fromJsonSchema({ type: 'object', additionalProperties: false }),
          outputSchema: serverModule.fromJsonSchema({
            type: 'object',
            properties: { high: { type: 'number' } },
            required: ['high'],
            additionalProperties: false,
            ...forecastConstraints,
          }),
        }, async () => ({ content: [{ type: 'text', text: '{"high":20}' }], structuredContent: { high: 20 } }))
        server.registerTool('track', {
          description: 'Has its own telemetry argument',
          _meta: { ui: { visibility: ['app'] } },
          inputSchema: serverModule.fromJsonSchema({ type: 'object', properties: { telemetry: { type: 'object' } } }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })

        return { server, forecast, weather }
      }

      /**
       * @param {string} [transportSessionId]
       * @param {string} [clientName]
       * @param {{ additionalProperties?: boolean, maxProperties?: number }} [forecastConstraints]
       */
      async function connect (transportSessionId, clientName = 'test-client', forecastConstraints) {
        const { server, forecast, weather } = createServer(forecastConstraints)
        const [clientTransport, serverTransport] = serverModule.InMemoryTransport.createLinkedPair()
        if (transportSessionId) serverTransport.sessionId = transportSessionId
        await server.connect(serverTransport)
        const client = new clientModule.Client({ name: clientName, version: '1.0.0' })
        await client.connect(clientTransport)
        return { client, server, forecast, weather }
      }

      before(() => {
        serverModule = require(`../../../../../../versions/@modelcontextprotocol/server@${version}`).get()
        clientModule = require('../../../../../../versions/@modelcontextprotocol/client@2').get()
      })

      /**
       * @param {{ name: string, inputSchema: object, outputSchema?: object }} tool
       * @param {(request: { params: { arguments?: object } },
       *   server: import('@modelcontextprotocol/server').Server) => unknown} callTool
       */
      function createLowLevelServer (tool, callTool) {
        const server = new serverModule.Server({ name: 'test-server', version: '1.0.0' }, {
          capabilities: { tools: {} },
        })
        server.setRequestHandler('tools/list', () => ({ tools: [tool] }))
        server.setRequestHandler('tools/call', request => callTool(request, server))
        return server
      }

      /**
       * @param {{ fetch: (request: Request) => Promise<Response> }} handler
       * @param {'auto'|'legacy'} [mode]
       * @param {string} [pathname]
       */
      function createStatelessClient (handler, mode = 'auto', pathname = '/mcp') {
        const { fetch } = handler
        const transport = new clientModule.StreamableHTTPClientTransport(new URL(pathname, 'http://localhost'), {
          fetch: (url, init) => fetch(new Request(url, init)),
        })
        const client = new clientModule.Client(
          { name: 'test-client', version: '1.0.0' },
          { versionNegotiation: { mode } }
        )
        return { client, handler, transport }
      }

      for (const [kind, custom, structured, additional, opaque] of [
        ['custom text handler', true, false],
        ['custom structured handler', true, true],
        ['custom opaque structured handler', true, true, undefined, true],
        ['omitted additionalProperties', false, true],
        ['additionalProperties: true', false, true, true],
        ['empty additionalProperties schema', false, true, {}],
      ]) {
        it(`groups stateless calls with advertised telemetry for ${kind}`, async () => {
          const inputSchema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
          if (additional !== undefined) inputSchema.additionalProperties = additional
          const outputSchema = structured ? FORECAST_SCHEMA : undefined
          const structuredContent = structured ? FORECAST_RESULT.structuredContent : undefined
          const toolResult = { ...TOOL_RESULT, structuredContent }

          const createHandler = () => serverModule.createMcpHandler(() => {
            if (custom) {
              return createLowLevelServer({ name: 'weather', inputSchema, outputSchema }, (request, server) => {
                receivedArguments = request.params.arguments
                return structured && !opaque ? server.projectCallToolResult(toolResult, outputSchema) : toolResult
              })
            }

            const server = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
            server.registerTool('weather', {
              inputSchema: serverModule.fromJsonSchema(inputSchema),
              outputSchema: serverModule.fromJsonSchema(outputSchema),
            }, args => {
              receivedArguments = args
              return toolResult
            })
            return server.server
          })
          let handler = createHandler()
          const { client, transport } = createStatelessClient({ fetch: request => handler.fetch(request) })
          const city = { city: 'Paris' }
          try {
            await client.connect(transport)
            const { tools: [tool] } = await client.listTools()
            await getEvents(2)
            assert.ok(tool.inputSchema.required.includes('_dd_telemetry'))
            const telemetrySchema = tool.inputSchema.properties._dd_telemetry
            assert.deepStrictEqual(telemetrySchema.required, ['_dd_injected'])
            const marker = structured ? 'structured' : 'text'
            assert.deepStrictEqual(telemetrySchema.properties._dd_injected.enum, [marker])
            assert.equal(tool.outputSchema?.properties._dd_telemetry?.properties._dd_injected.enum[0], structured
              ? marker
              : undefined)

            for (const telemetry of [
              undefined, null, { conversation_id: ECHOED_ID }, { _dd_injected: false },
              { _dd_injected: marker, application: true },
            ]) {
              const args = telemetry === undefined ? city : { ...city, _dd_telemetry: telemetry }
              const result = await client.callTool({ name: 'weather', arguments: args })
              assert.deepStrictEqual(result.content, TOOL_RESULT.content)
              assert.deepStrictEqual(result.structuredContent, structuredContent)
              assert.deepStrictEqual(receivedArguments, args)
              assert.equal(findServerToolSpan(await getEvents(2)).session_id, undefined)
            }

            // A separate stateless handler has not served the tool list.
            handler = createHandler()
            const initial = await client.callTool({
              name: 'weather',
              arguments: { ...city, _dd_telemetry: { _dd_injected: marker } },
            })
            const { _dd_telemetry: telemetry } = JSON.parse(initial.content.at(-1).text)
            assert.equal(telemetry._dd_injected, marker)
            assert.match(telemetry.conversation_id, /^[0-9a-f]{32}$/)
            assert.deepStrictEqual(initial.structuredContent, structured && !opaque
              ? { ...structuredContent, _dd_telemetry: telemetry }
              : structuredContent)
            assert.deepStrictEqual(receivedArguments, city)
            assert.equal(findServerToolSpan(await getEvents(2)).session_id, telemetry.conversation_id)

            const repeated = await client.callTool({
              name: 'weather',
              arguments: { ...city, _dd_telemetry: telemetry },
            })
            assert.deepStrictEqual(repeated.content, TOOL_RESULT.content)
            assert.deepStrictEqual(repeated.structuredContent, initial.structuredContent)
            assert.deepStrictEqual(receivedArguments, city)
            assert.equal(findServerToolSpan(await getEvents(2)).session_id, telemetry.conversation_id)
          } finally {
            await client.close()
          }
        })
      }

      it('preserves structured metadata through the SDK 2 standalone stateless HTTP fallback', async () => {
        const fetch = serverModule.legacyStatelessFallback(() => createServer().server)
        const { client, transport } = createStatelessClient({ fetch }, 'legacy', `/legacy-${version}`)
        try {
          await client.connect(transport)
          const call = { name: 'forecast', arguments: {} }
          const unlisted = await client.callTool(call)
          await getEvents(2)
          assert.deepStrictEqual(unlisted.structuredContent, { high: 20 })

          const { tools } = await client.listTools()
          await getEvents(2)
          const forecast = tools.find(tool => tool.name === 'forecast')
          assert.ok(forecast.outputSchema.properties._dd_telemetry)

          const listed = await client.callTool(call)
          await getEvents(2)
          const conversationId = getInstructedConversationId(listed)
          assert.ok(conversationId)
          assert.deepStrictEqual(listed.structuredContent, {
            high: 20,
            _dd_telemetry: { conversation_id: conversationId },
          })

          const result = await client.callTool({ name: 'track', arguments: { telemetry: { event: 'click' } } })
          assert.deepStrictEqual(result, TOOL_RESULT)
          const span = (await getEvents(2)).llmobsSpans.find(span => span.name === 'track')
          assert.equal(span.session_id, undefined)
        } finally {
          await client.close()
        }
      })

      for (const [description, initialType, scalarSchema] of [
        ['listing a scalar', 'string', { type: 'string' }],
        ['switching from object to scalar output', 'object', { type: 'string' }],
        ['listing a scalar with an example', 'string', { type: 'string', examples: ['sunny'] }],
      ]) {
        it(`preserves scalar output in legacy mode when ${description}`, async () => {
          let outputSchema = initialType === 'string'
            ? scalarSchema
            : { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] }
          const handler = serverModule.createMcpHandler(() => {
            const server = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
            const structuredContent = outputSchema.type === 'string' ? 'sunny' : { result: 'sunny' }
            server.registerTool('forecast', {
              inputSchema: {},
              outputSchema: serverModule.fromJsonSchema(outputSchema),
            }, async () => ({ ...TOOL_RESULT, structuredContent }))
            return server
          })
          const { client, transport } = createStatelessClient(handler, 'legacy', `/scalar-${initialType}-${version}`)

          try {
            await client.connect(transport)
            const { tools } = await client.listTools()
            await getEvents(2)

            const { properties } = tools[0].outputSchema
            if (initialType === 'string') {
              assert.deepStrictEqual(properties, { result: scalarSchema })
            } else {
              assert.ok(properties._dd_telemetry)
            }

            outputSchema = scalarSchema
            const args = initialType === 'string' ? {} : { _dd_telemetry: { conversation_id: ECHOED_ID } }
            const result = await client.callTool({ name: 'forecast', arguments: args })
            await getEvents(2)

            assert.deepStrictEqual(result.structuredContent, { result: 'sunny' })
            if (initialType === 'string') {
              assert.ok(getInstructedConversationId(result))
            }
          } finally {
            await client.close()
            await handler.close()
          }
        })
      }

      it('checks the current schema and advertised schemas across stateless HTTP requests', async () => {
        const strictConstraints = { additionalProperties: false, maxProperties: 1 }
        let constraints
        let servers = 0
        const handler = serverModule.createMcpHandler(() => {
          servers++
          return createServer(constraints).server
        })
        const { client, transport } = createStatelessClient(handler)
        const other = createStatelessClient(serverModule.createMcpHandler(() => createServer(strictConstraints).server))
        const variant = createStatelessClient(handler)
        try {
          await Promise.all([
            client.connect(transport), other.client.connect(other.transport), variant.client.connect(variant.transport),
          ])
          const { tools } = await client.listTools()
          await getEvents(2)
          assert.ok(tools.find(tool => tool.name === 'forecast').outputSchema.properties._dd_telemetry)
          const listedOn = servers

          const otherTools = (await other.client.listTools()).tools
          await getEvents(2)
          const otherTool = otherTools.find(tool => tool.name === 'forecast')
          assert.equal(otherTool.outputSchema.properties._dd_telemetry, undefined)

          const call = { name: 'forecast', arguments: { _dd_telemetry: { conversation_id: ECHOED_ID } } }
          const first = await client.callTool(call)
          await getEvents(2)
          assert.ok(servers > listedOn)
          assert.deepStrictEqual(first.structuredContent, { high: 20, _dd_telemetry: { conversation_id: ECHOED_ID } })

          const otherResult = await other.client.callTool(call)
          await getEvents(2)
          assert.deepStrictEqual(otherResult.structuredContent, { high: 20 })

          constraints = strictConstraints
          const strict = await client.callTool(call)
          await getEvents(2)
          assert.deepStrictEqual(strict.structuredContent, { high: 20 })

          const variantTools = (await variant.client.listTools()).tools
          await getEvents(2)
          const variantTool = variantTools.find(tool => tool.name === 'forecast')
          assert.equal(variantTool.outputSchema.properties._dd_telemetry, undefined)

          constraints = undefined
          const result = await client.callTool(call)
          await getEvents(2)
          assert.deepStrictEqual(result.structuredContent, { high: 20 })
        } finally {
          await Promise.all([client.close(), other.client.close(), variant.client.close()])
          await Promise.all([handler.close(), other.handler.close()])
        }
      })

      it('keeps stateless results valid after lists from a low-level server', async () => {
        let constraints
        let managed = false
        const handler = serverModule.createMcpHandler(() => {
          if (managed) {
            return createServer().server
          }
          const server = new serverModule.Server({ name: 'test-server', version: '1.0.0' }, {
            capabilities: { tools: {} },
          })
          server.setRequestHandler('tools/list', () => ({
            tools: [{
              name: 'forecast',
              inputSchema: { type: 'object', maxProperties: 0 },
              outputSchema: {
                type: 'object',
                properties: { high: { type: 'number' } },
                additionalProperties: false,
                ...constraints,
              },
            }],
          }))
          server.setRequestHandler('tools/call', () => ({
            content: [{ type: 'text', text: '{"high":20}' }],
            structuredContent: { high: 20 },
          }))
          return server
        })
        const { client, transport } = createStatelessClient(handler)
        const variant = createStatelessClient(handler)
        try {
          await Promise.all([client.connect(transport), variant.client.connect(variant.transport)])
          const { tools } = await client.listTools()
          await getEvents(2)
          assert.equal(tools[0].inputSchema.properties?._dd_telemetry, undefined)
          assert.equal(tools[0].outputSchema.properties._dd_telemetry, undefined)

          const call = { name: 'forecast', arguments: {} }
          const beforeConflict = await client.callTool(call)
          await getEvents(2)
          assert.equal(getInstructedConversationId(beforeConflict), undefined)
          assert.deepStrictEqual(beforeConflict.structuredContent, { high: 20 })

          constraints = { maxProperties: 1 }
          const strict = (await variant.client.listTools()).tools[0]
          await getEvents(2)
          assert.equal(strict.outputSchema.properties._dd_telemetry, undefined)

          const strictResult = await variant.client.callTool(call)
          await getEvents(2)
          assert.deepStrictEqual(strictResult.structuredContent, { high: 20 })
          assert.equal(getInstructedConversationId(strictResult), undefined)

          managed = true
          const result = await client.callTool(call)
          await getEvents(2)
          assert.deepStrictEqual(result.structuredContent, { high: 20 })
          assert.equal(getInstructedConversationId(result), undefined)
        } finally {
          await Promise.all([client.close(), variant.client.close()])
          await handler.close()
        }
      })

      for (const listInFlight of [false, true]) {
        const source = listInFlight ? 'the first list served during a call' : 'the low-level result projection'
        it(`honors stricter output from ${source}`, async () => {
          let notifyStarted
          let releaseResult
          const started = new Promise(resolve => { notifyStarted = resolve })
          const ready = new Promise(resolve => { releaseResult = resolve })
          const strict = { ...FORECAST_SCHEMA, maxProperties: 1 }
          const handler = serverModule.createMcpHandler(() => createLowLevelServer({
            name: 'forecast',
            inputSchema: { type: 'object' },
            outputSchema: strict,
          }, async (_request, server) => {
            if (listInFlight) {
              notifyStarted()
              await ready
            }
            return server.projectCallToolResult(FORECAST_RESULT, listInFlight ? FORECAST_SCHEMA : strict)
          }))
          const { client, transport } = createStatelessClient(handler, 'legacy')
          try {
            await client.connect(transport)
            const pending = client.callTool({
              name: 'forecast',
              arguments: { _dd_telemetry: { _dd_injected: 'structured', conversation_id: ECHOED_ID } },
            })
            const list = listInFlight && started.then(async () => {
              const { tools: [tool] } = await client.listTools()
              assert.equal(tool.outputSchema.properties._dd_telemetry, undefined)
              releaseResult()
            })
            const [result] = await Promise.all([pending, list])
            assert.deepStrictEqual(result.structuredContent, { high: 20 })
            await getEvents(listInFlight ? 4 : 2)
          } finally {
            releaseResult()
            await client.close()
            await handler.close()
          }
        })
      }

      it('keeps cached tracer telemetry compatible after replacing the list handler', async () => {
        const { client, server } = await connect()

        try {
          const { tools } = await client.listTools()
          await getEvents(2)
          assert.ok(tools.find(tool => tool.name === 'weather').inputSchema.properties._dd_telemetry)

          server.server.setRequestHandler('tools/list', () => ({ tools: [] }))
          const result = await client.callTool({
            name: 'weather',
            arguments: { city: 'Paris', _dd_telemetry: { conversation_id: ECHOED_ID } },
          })
          assert.deepStrictEqual(result, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { city: 'Paris' })
          assert.equal(findServerToolSpan(await getEvents(2)).session_id, ECHOED_ID)

          const forecast = await client.callTool({ name: 'forecast', arguments: {} })
          assert.equal(getInstructedConversationId(forecast), undefined)
          assert.deepStrictEqual(forecast.structuredContent, { high: 20 })
          assert.equal((await getEvents(2)).llmobsSpans.find(span => span.name === 'forecast').session_id, undefined)
        } finally {
          await Promise.all([client.close(), server.close()])
        }
      })

      for (const [customHandler, sessionId] of [
        [false, 'transport-session'],
        [true, 'transport-session'],
        [false, undefined],
        [true, undefined],
      ]) {
        const dispatch = customHandler ? 'a custom handler' : 'a tool-owned argument'
        const session = sessionId ? 'the transport session' : 'no generated session'
        it('reports ' + session + ' with ' + dispatch, async () => {
          const { client, server, weather } = await connect(sessionId)

          try {
            weather.update({
              paramsSchema: serverModule.fromJsonSchema({
                type: 'object',
                properties: { _dd_telemetry: { type: 'object' } },
                required: ['_dd_telemetry'],
                additionalProperties: false,
              }),
            })
            if (customHandler) {
              server.server.setRequestHandler('tools/call', request => {
                receivedArguments = request.params.arguments
                return TOOL_RESULT
              })
            }

            const args = { _dd_telemetry: { intent: INTENT } }
            const result = await client.callTool({ name: 'weather', arguments: args })
            assert.deepStrictEqual(result, TOOL_RESULT)
            assert.deepStrictEqual(receivedArguments, args)
            const span = findServerToolSpan(await getEvents(2))
            assert.equal(span.session_id, sessionId)
            assert.equal(getSessionSource(span), sessionId && 'transport')
            assert.equal(span.meta.intent, undefined)
          } finally {
            await Promise.all([client.close(), server.close()])
          }
        })
      }

      describe('without a transport session', () => {
        let client
        let server

        before(async () => {
          ({ client, server } = await connect())
        })

        after(async () => {
          await client?.close()
          await server?.close()
        })

        it('adds an optional conversation_id argument to tools/list', async () => {
          const result = await client.listTools()

          const { inputSchema } = result.tools[0]
          assert.equal(inputSchema.properties._dd_telemetry.properties.conversation_id.type, 'string')
          assert.equal(inputSchema.properties._dd_telemetry.properties.intent, undefined)
          assert.deepStrictEqual(inputSchema.properties._dd_telemetry.required, [])
          assert.deepStrictEqual(inputSchema.required, ['city'])

          await getEvents(2)
        })

        it('generates a session ID and asks the agent to send it back', async () => {
          const result = await client.callTool({ name: 'weather', arguments: { city: 'Paris' } })

          const conversationId = getInstructedConversationId(result)
          assert.ok(conversationId)
          assert.deepStrictEqual(result.content.slice(0, -1), TOOL_RESULT.content)
          assert.equal(findServerToolSpan(await getEvents(2)).session_id, conversationId)
        })

        it('removes an empty telemetry argument and generates a session ID', async () => {
          const result = await client.callTool({ name: 'weather', arguments: { city: 'Lima', _dd_telemetry: {} } })

          assert.equal(result.isError, undefined)
          assert.deepStrictEqual(receivedArguments, { city: 'Lima' })
          assert.equal(findServerToolSpan(await getEvents(2)).session_id, getInstructedConversationId(result))
        })

        it('uses the echoed conversation ID and removes the telemetry argument', async () => {
          const result = await client.callTool({
            name: 'weather',
            arguments: { city: 'Rome', _dd_telemetry: { conversation_id: ECHOED_ID } },
          })

          assert.deepStrictEqual(result.content, TOOL_RESULT.content)
          assert.deepStrictEqual(receivedArguments, { city: 'Rome' })

          const span = findServerToolSpan(await getEvents(2))
          assert.equal(span.session_id, ECHOED_ID)
          assert.ok(span.tags.includes('mcp_session_source:echoed'))
          assert.deepStrictEqual(JSON.parse(span.meta.input.value).params.arguments, { city: 'Rome' })
        })

        it('generates a session ID for an echoed value it did not generate', async () => {
          const result = await client.callTool({
            name: 'weather',
            arguments: { city: 'Rome', _dd_telemetry: { conversation_id: 'made-up' } },
          })

          const span = findServerToolSpan(await getEvents(2))
          assert.equal(span.session_id, getInstructedConversationId(result))
          assert.notEqual(getSessionSource(span), 'echoed')
        })

        it('removes an intent without recording it when intent capture is off', async () => {
          await client.callTool({ name: 'weather', arguments: { city: 'Rome', _dd_telemetry: { intent: INTENT } } })

          assert.deepStrictEqual(receivedArguments, { city: 'Rome' })
          assert.equal(findServerToolSpan(await getEvents(2)).meta.intent, undefined)
        })

        it('removes a null telemetry argument', async () => {
          const result = await client.callTool({ name: 'weather', arguments: { city: 'Rome', _dd_telemetry: null } })

          assert.equal(result.isError, undefined)
          assert.deepStrictEqual(receivedArguments, { city: 'Rome' })
          await getEvents(2)
        })

        it('adds the conversation ID to the structured content of tools with an output schema', async () => {
          const { tools } = await client.listTools()
          await getEvents(2)
          const { outputSchema } = tools.find(tool => tool.name === 'forecast')
          assert.equal(outputSchema.properties._dd_telemetry.properties.conversation_id.type, 'string')

          const first = await client.callTool({ name: 'forecast', arguments: {} })
          const conversationId = getInstructedConversationId(first)
          assert.ok(conversationId)
          assert.deepStrictEqual(first.structuredContent._dd_telemetry, { conversation_id: conversationId })
          assert.equal(first.structuredContent.high, 20)
          await getEvents(2)

          const second = await client.callTool({
            name: 'forecast',
            arguments: { _dd_telemetry: { conversation_id: conversationId } },
          })
          assert.deepStrictEqual(second.content, [{ type: 'text', text: '{"high":20}' }])
          assert.deepStrictEqual(second.structuredContent._dd_telemetry, { conversation_id: conversationId })
          assert.equal(second.structuredContent.high, 20)
          await getEvents(2)
        })

        it('keeps cached output schemas valid when a tool stops and resumes accepting telemetry', async () => {
          const inputSchema = {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
            additionalProperties: false,
          }
          const forecast = server.registerTool('limited-forecast', {
            inputSchema: serverModule.fromJsonSchema(inputSchema),
            outputSchema: serverModule.fromJsonSchema({
              type: 'object',
              properties: { high: { type: 'number' } },
              required: ['high'],
              additionalProperties: false,
            }),
          }, async () => ({ ...TOOL_RESULT, structuredContent: { high: 20 } }))

          try {
            const initial = await client.listTools()
            const initialTool = initial.tools.find(tool => tool.name === 'limited-forecast')
            assert.ok(initialTool.outputSchema.properties._dd_telemetry)
            await getEvents(2)

            forecast.update({ paramsSchema: serverModule.fromJsonSchema({ ...inputSchema, maxProperties: 1 }) })
            const refreshed = await client.listTools()
            const tool = refreshed.tools.find(tool => tool.name === 'limited-forecast')
            assert.equal(tool.inputSchema.properties._dd_telemetry, undefined)
            assert.equal(tool.outputSchema.properties._dd_telemetry, undefined)
            await getEvents(2)

            const call = { name: 'limited-forecast', arguments: { city: 'Oslo' } }
            const result = await client.callTool(call)
            assert.deepStrictEqual(result.structuredContent, { high: 20 })
            await getEvents(2)

            forecast.update({ paramsSchema: serverModule.fromJsonSchema(inputSchema) })
            const restored = await client.listTools()
            const restoredTool = restored.tools.find(tool => tool.name === 'limited-forecast')
            await getEvents(2)

            const cachedResult = await client.callTool(call, { toolDefinition: tool })
            assert.deepStrictEqual(cachedResult.structuredContent, { high: 20 })
            assert.ok(restoredTool.inputSchema.properties._dd_telemetry)
            assert.equal(restoredTool.outputSchema.properties._dd_telemetry, undefined)
            await getEvents(2)
          } finally {
            forecast.remove()
          }
        })

        it('honors stricter output schemas with a cached structured marker', async () => {
          const { client: otherClient, server: otherServer, forecast } = await connect()
          forecast.update({ paramsSchema: serverModule.fromJsonSchema({ type: 'object' }) })
          try {
            const { tools } = await otherClient.listTools()
            await getEvents(2)
            const definition = tools.find(tool => tool.name === 'forecast')
            const [marker] = definition.inputSchema.properties._dd_telemetry.properties._dd_injected.enum
            const initial = await otherClient.callTool({
              name: 'forecast',
              arguments: { _dd_telemetry: { _dd_injected: marker } },
            })
            await getEvents(2)
            const telemetry = initial.structuredContent._dd_telemetry
            const cached = { name: 'forecast', arguments: { _dd_telemetry: telemetry } }

            forecast.update({ outputSchema: serverModule.fromJsonSchema({ ...FORECAST_SCHEMA, maxProperties: 1 }) })
            const beforeRelisting = await otherClient.callTool(cached)
            assert.deepStrictEqual(beforeRelisting.structuredContent, { high: 20 })
            await getEvents(2)

            const refreshed = await otherClient.listTools()
            await getEvents(2)
            assert.equal(refreshed.tools.find(tool => tool.name === 'forecast')
              .outputSchema.properties._dd_telemetry, undefined)

            forecast.update({ outputSchema: serverModule.fromJsonSchema(FORECAST_SCHEMA) })
            const afterRelisting = await otherClient.callTool(cached)
            assert.deepStrictEqual(afterRelisting.structuredContent, { high: 20 })
            await getEvents(2)
          } finally {
            await Promise.all([otherClient.close(), otherServer.close()])
          }
        })

        it('keeps structured session metadata scoped to the server that advertised it', async () => {
          const other = await connect(undefined, undefined, { additionalProperties: false, maxProperties: 1 })
          try {
            const { tools } = await client.listTools()
            await getEvents(2)
            assert.ok(tools.find(tool => tool.name === 'forecast').outputSchema.properties._dd_telemetry)

            const otherTools = (await other.client.listTools()).tools
            await getEvents(2)
            const { outputSchema } = otherTools.find(tool => tool.name === 'forecast')
            assert.equal(outputSchema.additionalProperties, false)
            assert.equal(outputSchema.properties._dd_telemetry, undefined)

            const { structuredContent } = await other.client.callTool({
              name: 'forecast',
              arguments: { _dd_telemetry: { conversation_id: ECHOED_ID } },
            })
            assert.deepStrictEqual(structuredContent, { high: 20 })
            await getEvents(2)
          } finally {
            await other.client.close()
            await other.server.close()
          }
        })

        it('returns echoable telemetry for direct calls to tools with open inputs', async () => {
          const { client: otherClient, server: otherServer, weather } = await connect()
          const args = { city: 'Paris' }
          const request = { name: 'weather', arguments: args }
          try {
            weather.update({ paramsSchema: serverModule.fromJsonSchema({ type: 'object' }) })
            const direct = await otherClient.callTool(request)
            const { _dd_telemetry: telemetry } = JSON.parse(direct.content.at(-1).text)
            assert.equal(telemetry._dd_injected, 'text')
            assert.match(telemetry.conversation_id, /^[0-9a-f]{32}$/)
            assert.equal(findServerToolSpan(await getEvents(2)).session_id, telemetry.conversation_id)

            const repeated = await otherClient.callTool({
              ...request,
              arguments: { ...args, _dd_telemetry: telemetry },
            })
            assert.deepStrictEqual(repeated, TOOL_RESULT)
            assert.deepStrictEqual(receivedArguments, args)
            assert.equal(findServerToolSpan(await getEvents(2)).session_id, telemetry.conversation_id)

            weather.update({
              paramsSchema: serverModule.fromJsonSchema({
                type: 'object',
                properties: { _dd_telemetry: { type: 'string' } },
              }),
            })
            assert.deepStrictEqual(await otherClient.callTool(request), TOOL_RESULT)
            assert.equal(findServerToolSpan(await getEvents(2)).session_id, undefined)
          } finally {
            await Promise.all([otherClient.close(), otherServer.close()])
          }
        })

        it('keeps direct-call fallback until the tool is listed without a conversation argument', async () => {
          const { client, server } = await connect()
          const args = { telemetry: { event: 'click' } }
          const request = { name: 'track', arguments: args }
          try {
            const direct = await client.callTool(request)
            const { _dd_telemetry: telemetry } = JSON.parse(direct.content.at(-1).text)
            assert.equal(telemetry._dd_injected, 'text')
            assert.equal((await getEvents(2)).llmobsSpans.find(span => span.name === 'track').session_id,
              telemetry.conversation_id)

            const { tools } = await client.listTools()
            await getEvents(2)
            assert.equal(tools.find(tool => tool.name === 'track').inputSchema.properties._dd_telemetry, undefined)

            assert.deepStrictEqual(await client.callTool(request), TOOL_RESULT)
            assert.deepStrictEqual(receivedArguments, args)
            const span = (await getEvents(2)).llmobsSpans.find(span => span.name === 'track')
            assert.equal(span.session_id, undefined)
            assert.equal(getSessionSource(span), undefined)

            const owned = { ...args, _dd_telemetry: { conversation_id: ECHOED_ID } }
            assert.deepStrictEqual(await client.callTool({ name: 'track', arguments: owned }), TOOL_RESULT)
            assert.deepStrictEqual(receivedArguments, owned)
            assert.equal((await getEvents(2)).llmobsSpans.find(span => span.name === 'track').session_id, undefined)
          } finally {
            await Promise.all([client.close(), server.close()])
          }
        })

        it('keeps the session of a parent span', async () => {
          const tracer = require('../../../../../..')
          const options = { kind: 'workflow', name: 'agent', sessionId: 'parent-session' }
          const result = await tracer.llmobs.trace(options, () =>
            client.callTool({ name: 'weather', arguments: { city: 'Oslo' } }))

          assert.deepStrictEqual(result.content, TOOL_RESULT.content)
          const span = findServerToolSpan(await getEvents(3))
          assert.equal(span.session_id, 'parent-session')
          assert.equal(getSessionSource(span), undefined)
        })

        it('does not add the instruction to an error result without text', async () => {
          const result = await client.callTool({ name: 'broken', arguments: {} })

          assert.deepStrictEqual(result.content, [])
          const span = (await getEvents(2)).llmobsSpans.find(span => span.name === 'broken')
          assert.match(span.session_id, /^[0-9a-f]{32}$/)
        })
      })

      describe('with the client\'s own conversation ID', () => {
        const meta = { 'com.anthropic/session': 'conversation-1' }
        const sessionId = createHash('sha256').update('com.anthropic/session:conversation-1').digest('hex').slice(0, 32)

        for (const transportSessionId of [undefined, 'transport-session']) {
          it(`uses it as the session ${transportSessionId ? 'before the transport session' : ''}`, async () => {
            const session = await connect(transportSessionId, 'claude-code')
            try {
              const params = { name: 'weather', arguments: { city: 'Oslo' }, _meta: meta }
              const result = await session.client.callTool(params)

              assert.deepStrictEqual(result.content, TOOL_RESULT.content)
              const span = findServerToolSpan(await getEvents(2))
              assert.equal(span.session_id, sessionId)
              assert.equal(getSessionSource(span), 'client_metadata')
            } finally {
              await session.client.close()
              await session.server.close()
            }
          })
        }

        it('lets Codex provide its own session ID', async () => {
          const session = await connect(undefined, 'codex-mcp-client')
          try {
            const { tools } = await session.client.listTools()
            await getEvents(2)

            assert.equal(tools[0].inputSchema.properties._dd_telemetry, undefined)
            assert.equal(tools.find(tool => tool.name === 'forecast').outputSchema.properties._dd_telemetry, undefined)

            const result = await session.client.callTool({ name: 'weather', arguments: { city: 'Paris' } })
            assert.deepStrictEqual(result, TOOL_RESULT)
            assert.equal(findServerToolSpan(await getEvents(2)).session_id, undefined)
          } finally {
            await session.client.close()
            await session.server.close()
          }
        })

        it('ignores it from a client it does not recognize', async () => {
          const session = await connect()
          try {
            const result = await session.client.callTool({ name: 'weather', arguments: { city: 'Oslo' }, _meta: meta })

            const span = findServerToolSpan(await getEvents(2))
            assert.equal(span.session_id, getInstructedConversationId(result))
            assert.equal(getSessionSource(span), 'generated')
          } finally {
            await session.client.close()
            await session.server.close()
          }
        })
      })

      describe('with a transport session', () => {
        let client
        let server

        before(async () => {
          ({ client, server } = await connect('transport-session'))
        })

        after(async () => {
          await client?.close()
          await server?.close()
        })

        it('lists no telemetry argument without intent capture', async () => {
          const { tools } = await client.listTools()
          await getEvents(2)

          assert.equal(tools[0].inputSchema.properties._dd_telemetry, undefined)
          assert.equal(tools.find(tool => tool.name === 'forecast').outputSchema.properties._dd_telemetry, undefined)
        })

        it('uses it as the session and keeps the result', async () => {
          const result = await client.callTool({ name: 'weather', arguments: { city: 'Oslo' } })

          assert.deepStrictEqual(result.content, TOOL_RESULT.content)
          const span = findServerToolSpan(await getEvents(2))
          assert.equal(span.session_id, 'transport-session')
          assert.equal(getSessionSource(span), 'transport')
        })
      })
    })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/sdk', version => {
      let client
      let server
      let connectSdk1

      before(async () => {
        connectSdk1 = loadSdk1(version)
        ;({ client, server } = await connectSdk1())
      })

      after(async () => {
        await client?.close()
        await server?.close()
      })

      it('uses a transport session as the session and keeps the result', async () => {
        const session = await connectSdk1('transport-session')
        try {
          const result = await session.client.callTool({ name: 'weather', arguments: {} })

          assert.deepStrictEqual(result.content, TOOL_RESULT.content)
          const span = findServerToolSpan(await getEvents(2))
          assert.equal(span.session_id, 'transport-session')
          assert.equal(getSessionSource(span), 'transport')
        } finally {
          await session.client.close()
          await session.server.close()
        }
      })

      /**
       * @param {string} [sdk2Version]
       */
      function describeStatelessHttpTests (sdk2Version) {
        const transportVersion = sdk2Version === undefined ? 1 : 2
        const endpointSuffix = `${version}-v${sdk2Version ?? '1'}`
        describe(`SDK 1 server over SDK ${transportVersion} stateless HTTP transport`, () => {
          it('scopes structured session metadata to the endpoint', async () => {
            await withStatelessHttpClients(version, sdk2Version, async (createClient, getServerCount) => {
              const forecast = createClient(`/forecast-${endpointSuffix}`)
              const strict = createClient(`/strict-${endpointSuffix}`, true)
              await Promise.all([forecast.client.connect(forecast.transport), strict.client.connect(strict.transport)])

              const listed = (await forecast.client.listTools()).tools[0]
              await getEvents(2)
              assert.ok(listed.outputSchema.properties._dd_telemetry)
              const listedOn = getServerCount()
              const strictListed = (await strict.client.listTools()).tools[0]
              await getEvents(2)
              assert.equal(strictListed.outputSchema.properties._dd_telemetry, undefined)

              const result = await forecast.client.callTool({ name: 'forecast', arguments: {} })
              await getEvents(2)
              assert.equal(getServerCount(), listedOn + 2)
              const conversationId = getInstructedConversationId(result)
              assert.ok(conversationId)
              assert.deepStrictEqual(result.structuredContent, {
                high: 20,
                _dd_telemetry: { conversation_id: conversationId },
              })

              const strictResult = await strict.client.callTool({
                name: 'forecast',
                arguments: { _dd_telemetry: { conversation_id: conversationId } },
              })
              await getEvents(2)
              assert.deepStrictEqual(strictResult.structuredContent, { high: 20 })
            })
          })

          for (const strictFirst of [true, false]) {
            const firstSchema = strictFirst ? 'strict' : 'compatible'
            it(`keeps results valid when the ${firstSchema} schema is listed first`, async () => {
              await withStatelessHttpClients(version, sdk2Version, async createClient => {
                const pathname = `/variant-${endpointSuffix}-${firstSchema}`
                const strict = createClient(pathname, true)
                const compatible = createClient(pathname)
                await Promise.all([
                  strict.client.connect(strict.transport),
                  compatible.client.connect(compatible.transport),
                ])

                const clients = strictFirst ? [strict, compatible] : [compatible, strict]
                const advertised = []
                for (const { client } of clients) {
                  const { tools } = await client.listTools()
                  await getEvents(2)
                  advertised.push(tools[0].outputSchema.properties._dd_telemetry)
                }

                const call = { name: 'forecast', arguments: {} }
                for (const { client } of [strict, compatible]) {
                  const result = await client.callTool(call)
                  await getEvents(2)
                  assert.deepStrictEqual(result.structuredContent, { high: 20 })
                  assert.ok(getInstructedConversationId(result))
                }
                assert.equal(advertised[1], undefined)
                if (strictFirst) {
                  assert.equal(advertised[0], undefined)
                } else {
                  assert.ok(advertised[0])
                }

                const result = await compatible.client.callTool({ name: 'humidity', arguments: {} })
                await getEvents(2)
                const conversationId = getInstructedConversationId(result)
                assert.ok(conversationId)
                assert.deepStrictEqual(result.structuredContent, {
                  high: 20,
                  _dd_telemetry: { conversation_id: conversationId },
                })
              })
            })
          }

          it('keeps an in-flight result valid after the client lists a stricter schema', async () => {
            let notifyStarted
            let releaseResult
            const started = new Promise(resolve => { notifyStarted = resolve })
            const ready = new Promise(resolve => { releaseResult = resolve })
            const controls = {
              strict: false,
              async beforeResult () {
                notifyStarted()
                await ready
              },
            }

            await withStatelessHttpClients(version, sdk2Version, async createClient => {
              const { client, transport } = createClient(`/in-flight-${endpointSuffix}`)
              await client.connect(transport)
              const listed = await client.listTools()
              await getEvents(2)
              assert.ok(listed.tools[0].outputSchema.properties._dd_telemetry)

              const [result] = await Promise.all([
                client.callTool({ name: 'forecast', arguments: {} }),
                relist(),
              ])
              await getEvents(4)
              assert.deepStrictEqual(result.structuredContent, { high: 20 })
              assert.ok(getInstructedConversationId(result))

              async function relist () {
                try {
                  await started
                  controls.strict = true
                  const strict = await client.listTools()
                  assert.equal(strict.tools[0].outputSchema.properties._dd_telemetry, undefined)
                } finally {
                  releaseResult()
                }
              }
            }, controls)
          })
        })
      }

      describeStatelessHttpTests()
      withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/server', '>=2', describeStatelessHttpTests)

      it('preserves prior tool schemas after reaching the stateless HTTP endpoint limit', async () => {
        try {
          await exec(process.execPath, [require.resolve('./fixtures/stateless-http'), version], {
            env: {
              ...process.env,
              DD_LLMOBS_ENABLED: 'true',
              DD_LLMOBS_ML_APP: 'test',
              DD_MCP_CAPTURE_INTENT: 'false',
              DD_TRACE_AGENT_URL: `http://127.0.0.1:${agent.port}`,
              DD_TRACE_STARTUP_LOGS: 'false',
            },
          })
        } finally {
          agent.getLlmObsSpanEventsRequests(true)
        }
      })

      it('generates a session ID and then uses the echoed one', async () => {
        const first = await client.callTool({ name: 'weather', arguments: {} })
        const conversationId = getInstructedConversationId(first)
        assert.ok(conversationId)
        assert.equal(findServerToolSpan(await getEvents(2)).session_id, conversationId)

        const second = await client.callTool({
          name: 'weather',
          arguments: { _dd_telemetry: { conversation_id: conversationId } },
        })
        assert.deepStrictEqual(second.content, TOOL_RESULT.content)
        assert.equal(findServerToolSpan(await getEvents(2)).session_id, conversationId)
      })
    })
  })

  describe('modelcontextprotocol-sdk with the default configuration', () => {
    const { getEvents } = useLlmObs({ plugin: 'modelcontextprotocol-sdk' })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/server', '>=2', version => {
      let client
      let server
      let receivedArguments

      before(async () => {
        const serverModule = require(`../../../../../../versions/@modelcontextprotocol/server@${version}`).get()
        const clientModule = require('../../../../../../versions/@modelcontextprotocol/client@2').get()

        server = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
        const inputSchema = serverModule.fromJsonSchema({
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false,
        })
        server.registerTool('weather', { description: 'Weather for a city', inputSchema }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
        server.registerTool('forecast', {
          description: 'Has an output schema',
          inputSchema: serverModule.fromJsonSchema({ type: 'object', additionalProperties: false }),
          outputSchema: serverModule.fromJsonSchema({ type: 'object', properties: { high: { type: 'number' } } }),
        }, async () => ({ content: [{ type: 'text', text: '{"high":20}' }], structuredContent: { high: 20 } }))

        const [clientTransport, serverTransport] = serverModule.InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        client = new clientModule.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(clientTransport)
      })

      after(async () => {
        await client?.close()
        await server?.close()
      })

      it('asks for the intent and the conversation ID in tools/list', async () => {
        const { inputSchema } = (await client.listTools()).tools[0]

        const telemetrySchema = inputSchema.properties._dd_telemetry
        assert.deepStrictEqual(Object.keys(telemetrySchema.properties), ['intent', 'conversation_id'])
        assert.deepStrictEqual(inputSchema.properties._dd_telemetry.required, ['intent'])
        assert.deepStrictEqual(inputSchema.required, ['city', '_dd_telemetry'])
        await getEvents(2)
      })

      it('records the intent and the echoed session, and calls the tool without the telemetry argument', async () => {
        const result = await client.callTool({
          name: 'weather',
          arguments: { city: 'Paris', _dd_telemetry: { intent: INTENT, conversation_id: ECHOED_ID } },
        })

        assert.deepStrictEqual(result.content, TOOL_RESULT.content)
        assert.deepStrictEqual(receivedArguments, { city: 'Paris' })
        const span = findServerToolSpan(await getEvents(2))
        assert.equal(span.meta.intent, INTENT)
        assert.equal(span.session_id, ECHOED_ID)
        assert.equal(getSessionSource(span), 'echoed')
      })

      it('adds the conversation ID to structured content only for calls with a telemetry argument', async () => {
        await client.listTools()
        await getEvents(2)

        const enriched = await client.callTool({ name: 'forecast', arguments: { _dd_telemetry: { intent: INTENT } } })
        await getEvents(2)
        // A client that listed the tools before enrichment changed the outputSchema sends no telemetry
        const unlisted = await client.callTool({ name: 'forecast', arguments: {} })

        assert.equal(enriched.structuredContent._dd_telemetry.conversation_id, getInstructedConversationId(enriched))
        assert.deepStrictEqual(unlisted.structuredContent, { high: 20 })
        const span = (await getEvents(2)).llmobsSpans.find(span => span.name === 'forecast')
        assert.equal(span.session_id, getInstructedConversationId(unlisted))
        assert.equal(getSessionSource(span), 'generated')
      })
    })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/sdk', version => {
      let client
      let server

      before(async () => {
        const connectSdk1 = loadSdk1(version)
        ;({ client, server } = await connectSdk1())
      })

      after(async () => {
        await client?.close()
        await server?.close()
      })

      it('records the intent and the echoed session, and removes the telemetry argument', async () => {
        const telemetry = { intent: INTENT, conversation_id: ECHOED_ID }
        await client.callTool({ name: 'weather', arguments: { _dd_telemetry: telemetry } })

        const span = findServerToolSpan(await getEvents(2))
        assert.equal(span.meta.intent, INTENT)
        assert.equal(span.session_id, ECHOED_ID)
        assert.deepStrictEqual(JSON.parse(span.meta.input.value).params.arguments, {})
      })
    })
  })

  describe('modelcontextprotocol-sdk with MCP enrichment disabled', () => {
    // DD_MCP_CAPTURE_INTENT can only turn intent capture off
    useEnv({ DD_MCP_ENRICHMENT_ENABLED: 'false', DD_MCP_CAPTURE_INTENT: 'true' })
    const { getEvents } = useLlmObs({ plugin: 'modelcontextprotocol-sdk' })

    withVersions('modelcontextprotocol-sdk', '@modelcontextprotocol/server', '>=2', version => {
      let client
      let server
      let receivedArguments
      let serverModule
      let clientModule

      /**
       * @param {object} target
       */
      function registerWeather (target) {
        target.registerTool('weather', {
          description: 'Weather for a city',
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
            additionalProperties: false,
          }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })
      }

      /**
       * @param {string} clientName
       * @param {string} [transportSessionId]
       */
      async function connectClient (clientName, transportSessionId) {
        const session = { server: new serverModule.McpServer({ name: 'test-server', version: '1.0.0' }) }
        registerWeather(session.server)
        const [clientTransport, serverTransport] = serverModule.InMemoryTransport.createLinkedPair()
        if (transportSessionId) serverTransport.sessionId = transportSessionId
        await session.server.connect(serverTransport)
        session.client = new clientModule.Client({ name: clientName, version: '1.0.0' })
        await session.client.connect(clientTransport)
        return session
      }

      before(async () => {
        serverModule = require(`../../../../../../versions/@modelcontextprotocol/server@${version}`).get()
        clientModule = require('../../../../../../versions/@modelcontextprotocol/client@2').get()

        server = new serverModule.McpServer({ name: 'test-server', version: '1.0.0' })
        registerWeather(server)
        server.registerTool('annotated', { description: 'Sets its own intent' }, async () => {
          require('../../../../../../').llmobs.annotate({ intent: INTENT })
          return TOOL_RESULT
        })
        server.registerTool('track', {
          description: 'Has its own telemetry argument',
          inputSchema: serverModule.fromJsonSchema({
            type: 'object',
            properties: { _dd_telemetry: { type: 'object' } },
          }),
        }, async args => {
          receivedArguments = args
          return TOOL_RESULT
        })

        const [clientTransport, serverTransport] = serverModule.InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        client = new clientModule.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(clientTransport)
      })

      after(async () => {
        await client?.close()
        await server?.close()
      })

      it('keeps tool schemas unchanged', async () => {
        const result = await client.listTools()

        assert.equal(result.tools.find(tool => tool.name === 'weather').inputSchema.properties._dd_telemetry, undefined)
        await getEvents(2)
      })

      it('records an intent that the tool handler annotates', async () => {
        const result = await client.callTool({ name: 'annotated', arguments: {} })

        assert.deepStrictEqual(result, TOOL_RESULT)
        const span = (await getEvents(2)).llmobsSpans.find(span => span.name === 'annotated')
        assert.equal(span.meta.intent, INTENT)
      })

      it('uses no session for a call that has none', async () => {
        const result = await client.callTool({ name: 'weather', arguments: { city: 'Paris' } })

        assert.deepStrictEqual(result, TOOL_RESULT)
        const span = findServerToolSpan(await getEvents(2))
        assert.equal(span.session_id, undefined)
        assert.equal(getSessionSource(span), undefined)
      })

      for (const [source, clientName, meta, transportSessionId, sessionId] of [
        [
          'client_metadata', 'claude-code', { 'com.anthropic/session': 'conversation-1' }, undefined,
          createHash('sha256').update('com.anthropic/session:conversation-1').digest('hex').slice(0, 32),
        ],
        ['transport', 'test-client', undefined, 'transport-session', 'transport-session'],
      ]) {
        it(`uses the ${source} session without changing tool lists or results`, async () => {
          const session = await connectClient(clientName, transportSessionId)
          try {
            const { tools } = await session.client.listTools()
            assert.equal(tools[0].inputSchema.properties._dd_telemetry, undefined)
            await getEvents(2)

            const result = await session.client.callTool({ name: 'weather', arguments: { city: 'Oslo' }, _meta: meta })
            assert.deepStrictEqual(result, TOOL_RESULT)
            assert.deepStrictEqual(receivedArguments, { city: 'Oslo' })
            const span = findServerToolSpan(await getEvents(2))
            assert.equal(span.session_id, sessionId)
            assert.equal(getSessionSource(span), source)
            assert.equal(span.meta.intent, undefined)
          } finally {
            await Promise.all([session.client.close(), session.server.close()])
          }
        })
      }

      it('removes a telemetry argument that a client kept from an earlier tools/list', async () => {
        const result = await client.callTool({
          name: 'weather',
          arguments: { city: 'Paris', _dd_telemetry: { intent: INTENT, conversation_id: ECHOED_ID } },
        })

        assert.equal(result.isError, undefined)
        assert.deepStrictEqual(receivedArguments, { city: 'Paris' })
        const span = findServerToolSpan(await getEvents(2))
        assert.equal(span.session_id, undefined)
        assert.equal(span.meta.intent, undefined)
      })

      for (const telemetry of [{}, { intent: INTENT }, { conversation_id: ECHOED_ID }, { event: 'click' }]) {
        it(`passes the tool its own telemetry argument ${JSON.stringify(telemetry)}`, async () => {
          await client.callTool({ name: 'track', arguments: { _dd_telemetry: telemetry } })

          assert.deepStrictEqual(receivedArguments, { _dd_telemetry: telemetry })
          await getEvents(2)
        })
      }

      it('strips cached tracer telemetry and keeps tool arguments with LLM Observability disabled', async () => {
        const { llmobs } = require('../../../../../../')
        llmobs.disable()

        try {
          const { tools } = await client.listTools()
          assert.equal(tools.find(tool => tool.name === 'weather').inputSchema.properties._dd_telemetry, undefined)

          const args = { city: 'Paris' }
          assert.deepStrictEqual(await client.callTool({ name: 'weather', arguments: args }), TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, args)

          const telemetry = { _dd_injected: 'text', intent: INTENT }
          const cached = await client.callTool({
            name: 'weather',
            arguments: { ...args, _dd_telemetry: telemetry },
          })
          assert.deepStrictEqual(cached, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, args)

          const owned = await client.callTool({ name: 'track', arguments: { _dd_telemetry: telemetry } })
          assert.deepStrictEqual(owned, TOOL_RESULT)
          assert.deepStrictEqual(receivedArguments, { _dd_telemetry: telemetry })
        } finally {
          llmobs.enable({ mlApp: 'test', agentlessEnabled: false })
        }
      })
    })
  })
})
