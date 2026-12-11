'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const {
  addConversationId,
  getClientConversationSessionId,
  getUserAgent,
  injectTelemetrySchema,
  recognizeClient,
} = require('../../../../src/llmobs/plugins/modelcontextprotocol-sdk/utils')

describe('modelcontextprotocol-sdk LLM Obs utils', () => {
  describe('recognizeClient', () => {
    const cases = [
      ['openai-mcp/1.0.0 (ChatGPT)', undefined, 'openai/session', true],
      ['openai-mcp/1.0.0', undefined, 'openai/session', false],
      ['codex-mcp-client/0.50.0', undefined, 'sessionId', true],
      [undefined, 'codex-mcp-client', 'sessionId', true],
      ['Visual Studio Code/1.106.0', undefined, 'vscode.conversationId', false],
      [undefined, 'Visual Studio Code - Insiders', 'vscode.conversationId', false],
      ['claude-user', undefined, 'com.anthropic/session', false],
      ['claude-code/2.1.0', undefined, 'com.anthropic/session', false],
      [undefined, 'anthropic/claudeai', 'com.anthropic/session', false],
      ['Cursor/2.0.0', undefined, 'gen_ai.conversation.id', false],
      [undefined, 'cursor-vscode', 'gen_ai.conversation.id', false],
    ]

    for (const [userAgent, name, key, sendsOnEveryCall] of cases) {
      it(`reads ${key} from ${userAgent ?? name}`, () => {
        const row = recognizeClient(userAgent, name)
        assert.equal(row?.key, key)
        assert.equal(row?.sendsOnEveryCall, sendsOnEveryCall)
      })
    }

    it('recognizes no other client', () => {
      assert.equal(recognizeClient('node', 'test-client'), undefined)
      assert.equal(recognizeClient(undefined, undefined), undefined)
    })
  })

  describe('getUserAgent', () => {
    it('reads the SDK 2.x HTTP request', () => {
      const req = new Request('http://localhost/mcp', { headers: { 'User-Agent': 'claude-code/2.1.0' } })
      assert.equal(getUserAgent({ http: { req } }), 'claude-code/2.1.0')
    })

    it('reads the request of the SDK 2.x HTTP transport on an SDK 1.x server', () => {
      const request = new Request('http://localhost/mcp', { headers: { 'User-Agent': 'codex-mcp-client/0.172.0' } })
      assert.equal(getUserAgent({ request }), 'codex-mcp-client/0.172.0')
    })

    it('reads the SDK 1.x request headers', () => {
      assert.equal(getUserAgent({ requestInfo: { headers: { 'user-agent': 'Cursor/2.0.0' } } }), 'Cursor/2.0.0')
      assert.equal(getUserAgent({ requestInfo: { headers: { 'user-agent': ['codex-mcp-client/0.1', 'x'] } } }),
        'codex-mcp-client/0.1')
    })

    it('returns undefined without a User-Agent, such as over stdio', () => {
      assert.equal(getUserAgent({ http: { req: new Request('http://localhost/mcp') } }), undefined)
      assert.equal(getUserAgent({}), undefined)
      assert.equal(getUserAgent(undefined), undefined)
    })
  })

  describe('getClientConversationSessionId', () => {
    it('derives the same session ID as the other tracers', () => {
      const row = recognizeClient('openai-mcp/1.0.0 (ChatGPT)')
      const sessionId = getClientConversationSessionId(row, { 'openai/session': 'v1/conv-example-0001' })
      assert.equal(sessionId, '222abee5c4827d63be3bd2e519b6bb9c')
    })

    it('lowercases UUIDs', () => {
      const row = recognizeClient(undefined, 'codex-mcp-client')
      const upper = getClientConversationSessionId(row, { sessionId: '0B1A6C2E-1F3D-4E5A-9B7C-8D6E5F4A3B2C' })
      const lower = getClientConversationSessionId(row, { sessionId: '0b1a6c2e-1f3d-4e5a-9b7c-8d6e5f4a3b2c' })
      assert.equal(upper, lower)
    })

    it('ignores invalid values', () => {
      const codex = recognizeClient(undefined, 'codex-mcp-client')
      const claude = recognizeClient(undefined, 'claude-code')
      assert.equal(getClientConversationSessionId(codex, { sessionId: 'not-a-uuid' }), undefined)
      const nilUuid = '00000000-0000-0000-0000-000000000000'
      assert.equal(getClientConversationSessionId(codex, { sessionId: nilUuid }), undefined)
      assert.equal(getClientConversationSessionId(claude, { 'com.anthropic/session': 'a'.repeat(129) }), undefined)
      assert.equal(getClientConversationSessionId(claude, { 'com.anthropic/session': 'caf\u00e9' }), undefined)
      assert.equal(getClientConversationSessionId(claude, { 'com.anthropic/session': 42 }), undefined)
      assert.equal(getClientConversationSessionId(undefined, { 'com.anthropic/session': 'abc' }), undefined)
    })
  })

  describe('injectTelemetrySchema', () => {
    const getTool = () => ({})
    const result = { tools: [{ name: 'weather', inputSchema: { type: 'object', properties: {} } }] }

    it('adds no conversation_id for clients that send their own ID on every call', () => {
      const { tools } = injectTelemetrySchema(result, { intent: true, session: false }, getTool)
      assert.deepStrictEqual(Object.keys(tools[0].inputSchema.properties._dd_telemetry.properties), ['intent'])
    })

    it('keeps the result without intent capture and conversation_id', () => {
      assert.equal(injectTelemetrySchema(result, { intent: false, session: false }, getTool), result)
    })

    it('keeps the result when no SDK-managed tool resolver is available', () => {
      assert.equal(injectTelemetrySchema(result, { intent: true, session: true }, undefined), result)
    })

    for (const reference of [
      { $ref: '' },
      { $dynamicRef: '#' },
      { $recursiveRef: '#' },
      { $ref: '#/properties/_dd_telemetry' },
      { $ref: '#/properties/%5Fdd_telemetry' },
      { $ref: false },
    ]) {
      it(`preserves an input schema with ${JSON.stringify(reference)} in additionalProperties`, () => {
        const inputSchema = { type: 'object', properties: {}, additionalProperties: reference }
        const { tools } = injectTelemetrySchema({ tools: [{ inputSchema }] }, { intent: true }, getTool)

        assert.equal(tools[0].inputSchema, inputSchema)
      })
    }

    for (const keyword of [{ maxProperties: 1 }, { allOf: [{ type: 'object' }] }, { const: {} }, { not: {} }]) {
      it(`keeps output schemas with ${Object.keys(keyword)[0]}, which can reject the added property`, () => {
        const tool = { name: 'strict', inputSchema: {}, outputSchema: { type: 'object', ...keyword } }
        const { tools } = injectTelemetrySchema({ tools: [tool] }, { intent: true, session: true }, getTool, {
          structured: new Map(),
        })
        assert.deepStrictEqual(tools[0].outputSchema, tool.outputSchema)
      })
    }

    it('preserves a tool-defined telemetry property in its output schema', () => {
      const outputSchema = { type: 'object', properties: { _dd_telemetry: { type: 'string' } } }
      const tool = { name: 'weather', outputSchema }
      const { tools } = injectTelemetrySchema({ tools: [tool] }, { intent: true, session: true }, getTool, {
        structured: new Map(),
      })
      assert.equal(tools[0].outputSchema, outputSchema)
    })

    it('keeps prior schema decisions when the structured tool registry is full', () => {
      const registry = { structured: new Map() }
      const inputSchema = { type: 'object' }
      const outputSchema = { type: 'object', properties: {}, additionalProperties: false }
      const tools = Array.from({ length: 1025 }, (_, i) => ({
        name: `tool-${i}`,
        inputSchema: i === 0 ? { ...inputSchema, maxProperties: 0 } : inputSchema,
        outputSchema,
      }))

      const options = { session: true }
      const { tools: listed } = injectTelemetrySchema({ tools }, options, getTool, registry)
      assert.equal(listed[0].outputSchema, outputSchema)
      assert.ok(listed[1023].outputSchema.properties._dd_telemetry)
      assert.equal(listed[1024].outputSchema, outputSchema)

      const restored = { ...tools[0], inputSchema }
      const { tools: refreshed } = injectTelemetrySchema({ tools: [restored, tools[1023]] }, options, getTool, registry)
      assert.equal(refreshed[0].outputSchema, outputSchema)
      assert.ok(refreshed[1].outputSchema.properties._dd_telemetry)

      const untyped = { name: tools[1023].name, inputSchema }
      const { tools: afterRemoval } = injectTelemetrySchema(
        { tools: [untyped, tools[1024]] }, options, getTool, registry
      )
      assert.equal(afterRemoval[1].outputSchema, outputSchema)
    })

    it('bounds conversation decisions without taking slots from structured output', () => {
      const registry = { structured: new Map() }
      const options = { session: true }
      const inputSchema = { type: 'object' }
      const outputSchema = { type: 'object', additionalProperties: false }
      const tools = Array.from({ length: 1025 }, (_, i) => ({
        name: `tool-${i}`,
        inputSchema: { ...inputSchema, maxProperties: 0 },
      }))

      injectTelemetrySchema({ tools }, options, getTool, registry)
      assert.equal(registry.withoutConversationArgument.size, 1024)
      assert.equal(registry.withoutConversationArgument.has(tools.at(-1).name), false)

      const updated = { ...tools[0], inputSchema, outputSchema }
      const result = injectTelemetrySchema({ tools: [updated, tools.at(-1)] }, options, getTool, registry)
      assert.ok(result.tools[0].outputSchema.properties._dd_telemetry)
      assert.equal(registry.withoutConversationArgument.has(updated.name), false)
      assert.equal(registry.withoutConversationArgument.has(tools.at(-1).name), true)
    })

    it('does not change a cached tools list', () => {
      const inputSchema = { type: 'object', properties: {} }
      const tool = { name: 'weather', inputSchema, outputSchema: { type: 'object' } }
      const cached = { tools: [tool, null] }
      const { tools } = injectTelemetrySchema(cached, { intent: true, session: true }, getTool, {
        structured: new Map(),
      })

      assert.ok(tools[0].inputSchema.properties._dd_telemetry)
      assert.equal(cached.tools[0], tool)
      assert.equal(tools[1], null)
      assert.deepStrictEqual(tool, {
        name: 'weather',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object' },
      })
    })
  })

  describe('addConversationId', () => {
    it('does not change a cached result', () => {
      const cached = { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } }
      const result = addConversationId(cached, 'a'.repeat(32), { text: true, structured: true })

      assert.equal(result.content.length, 2)
      assert.deepStrictEqual(result.structuredContent._dd_telemetry, { conversation_id: 'a'.repeat(32) })
      assert.deepStrictEqual(cached, { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } })
    })
  })
})
