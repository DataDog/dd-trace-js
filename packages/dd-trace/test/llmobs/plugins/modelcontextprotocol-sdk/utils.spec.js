'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')

const {
  getClientConversationSessionId,
  injectTelemetrySchema,
  recognizeClient,
} = require('../../../../src/llmobs/plugins/modelcontextprotocol-sdk/utils')

describe('modelcontextprotocol-sdk LLM Obs utils', () => {
  describe('recognizeClient', () => {
    const cases = [
      ['openai-mcp/1.0.0 (ChatGPT)', undefined, 'openai/session', true],
      ['openai-mcp/1.0.0', undefined, 'openai/session', false],
      ['codex-mcp-client/0.50.0', undefined, 'sessionId', false],
      [undefined, 'codex-mcp-client', 'sessionId', false],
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
    const result = { tools: [{ name: 'weather', inputSchema: { type: 'object', properties: {} } }] }

    it('adds no conversation_id for clients that send their own ID on every call', () => {
      const { tools } = injectTelemetrySchema(result, { intent: true, session: false })
      assert.deepStrictEqual(Object.keys(tools[0].inputSchema.properties.telemetry.properties), ['intent'])
    })

    it('keeps the result without intent capture and conversation_id', () => {
      assert.equal(injectTelemetrySchema(result, { intent: false, session: false }), result)
    })

    it('keeps output schemas with keywords that can reject the added property', () => {
      const tool = { name: 'strict', inputSchema: {}, outputSchema: { type: 'object', maxProperties: 1 } }
      const { tools } = injectTelemetrySchema({ tools: [tool] }, { intent: true, session: true })
      assert.deepStrictEqual(tools[0].outputSchema, tool.outputSchema)
    })
  })
})
