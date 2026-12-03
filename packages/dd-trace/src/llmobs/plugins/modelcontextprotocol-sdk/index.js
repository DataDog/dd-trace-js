'use strict'

const { randomUUID } = require('node:crypto')

const LLMObsPlugin = require('../base')
const {
  addConversationId,
  formatInput,
  formatOutput,
  formatServerInput,
  getClientConversationSessionId,
  getClientInfo,
  getClientInfoTags,
  getUserAgent,
  hasStructuredConversationId,
  hasTelemetryArgument,
  injectTelemetrySchema,
  recognizeClient,
  safeStringify,
  stripTelemetry,
} = require('./utils')

// Parallel first calls of a conversation arrive together, before the agent has seen any ID
const PENDING_CONVERSATION_ID_MS = 2000
// The shape of IDs this integration generates, so values an agent made up are not used as sessions
const CONVERSATION_ID_PATTERN = /^[0-9a-f]{32}$/
/** @type {WeakMap<object, { conversationId: string, time: number }>} */
const pendingConversationIds = new WeakMap()

class McpToolCallLLMObsPlugin extends LLMObsPlugin {
  static id = 'llmobs_mcp_tool_call'
  static integration = 'modelcontextprotocol-sdk'
  static prefix = 'tracing:orchestrion:@modelcontextprotocol/sdk:Client_callTool'

  getLLMObsSpanRegisterOptions (ctx) {
    const params = ctx.arguments?.[0]
    const toolName = params?.name || 'unknown_tool'

    return {
      kind: 'tool',
      name: `MCP Client Tool Call: ${toolName}`,
    }
  }

  setLLMObsTags (ctx) {
    const span = ctx.currentStore?.span
    if (!span) return

    const params = ctx.arguments?.[0]
    const toolName = params?.name
    const toolArguments = params?.arguments

    const spanTags = { mcp_tool_kind: 'client' }

    const serverVersion = ctx.self?.getServerVersion?.()
    if (serverVersion) {
      if (serverVersion.name) spanTags.mcp_server_name = serverVersion.name
      if (serverVersion.version) spanTags.mcp_server_version = serverVersion.version
      if (serverVersion.title) spanTags.mcp_server_title = serverVersion.title
    }

    this._tagger.tagSpanTags(span, spanTags)

    const hasError = ctx.error || ctx.result?.isError
    const input = formatInput(toolName, toolArguments)
    const output = hasError ? undefined : formatOutput(ctx.result)

    this._tagger.tagTextIO(span, input, output)
  }
}

class McpListToolsLLMObsPlugin extends LLMObsPlugin {
  static id = 'llmobs_mcp_list_tools'
  static integration = 'modelcontextprotocol-sdk'
  static prefix = 'tracing:orchestrion:@modelcontextprotocol/sdk:Client_listTools'

  getLLMObsSpanRegisterOptions () {
    return {
      kind: 'task',
      name: 'MCP Client List Tools',
    }
  }

  setLLMObsTags (ctx) {
    const span = ctx.currentStore?.span
    if (!span || ctx.error) return

    this._tagger.tagTextIO(span, null, safeStringify(ctx.result))
  }
}

class McpServerRequestLLMObsPlugin extends LLMObsPlugin {
  static id = 'llmobs_mcp_server_request'
  static integration = 'modelcontextprotocol-sdk'
  static prefix = 'tracing:apm:mcp:server:request'

  getLLMObsSpanRegisterOptions (ctx) {
    const { request } = ctx
    if (request?.method === 'tools/call') {
      return { kind: 'tool', name: request.params?.name || 'unknown_tool' }
    }
    return { kind: 'task', name: `mcp.${request?.method ?? 'unknown'}` }
  }

  /**
   * With MCP enrichment, tools/list results ask the model for a `telemetry` argument, and tools/call requests reach
   * the tool without it. The instrumentation passes `ctx.request` to the handler and applies `ctx.transformResult` to
   * its result. `DD_MCP_CAPTURE_INTENT` predates `DD_MCP_ENRICHMENT_ENABLED` and can only turn intent capture off.
   *
   * @param {object} ctx
   */
  start (ctx) {
    super.start(ctx)
    const method = ctx.request?.method
    if (!ctx.llmobs) {
      // LLM Observability can be turned off while clients keep a tools/list listed with it on
      const stripped = method === 'tools/call' ? stripTelemetry(ctx.request) : undefined
      if (stripped && !stripped.empty) ctx.request = stripped.request
      return
    }

    const mcpConfig = this._tracerConfig.mcp
    const enrichment = mcpConfig?.DD_MCP_ENRICHMENT_ENABLED
    const options = { intent: enrichment && (mcpConfig?.DD_MCP_CAPTURE_INTENT ?? true), session: enrichment }

    if (method === 'tools/list') {
      // stdio has no User-Agent, so the client name from the handshake can be the only way to recognize the client.
      // Clients that send their own ID on every call, and stateful transports, need no conversation_id.
      const sendsOwnId = recognizeClient(getUserAgent(ctx.extra), getClientName(ctx))?.sendsOnEveryCall
      const listOptions = { ...options, session: enrichment && !sendsOwnId && !getTransportSessionId(ctx) }
      if (enrichment) ctx.transformResult = result => injectTelemetrySchema(result, listOptions)
    } else if (method === 'tools/call') {
      const stripped = stripTelemetry(ctx.request)
      // Any other value is the tool's own telemetry argument, so the call is left as it is
      if (!stripped && hasTelemetryArgument(ctx.request)) return
      if (stripped) {
        // Removed even when enrichment is off, since clients can keep a schema listed while it was on. Such clients
        // send at least one field, so an empty value is left for the tool in that case.
        if (!enrichment && stripped.empty) return
        ctx.request = stripped.request
      }
      if (!enrichment) return
      if (options.intent) ctx.llmobs.intent = stripped?.intent
      this.#captureSession(ctx, stripped?.conversationId)
    }
  }

  /**
   * Groups tool calls into a session. The client's own conversation ID comes first, since one connection can carry
   * several conversations, then the transport session. Otherwise, e.g. over stdio or with the stateless protocol, a
   * call without an echoed conversation ID gets a new one, and its result gives it to the agent.
   *
   * @param {object} ctx
   * @param {string} [conversationId]
   */
  #captureSession (ctx, conversationId) {
    const span = ctx.currentStore?.span
    if (!span || this._tagger.getSessionId(span)) return

    const { request, extra } = ctx
    const row = recognizeClient(getUserAgent(extra), getClientName(ctx))
    const clientSessionId = getClientConversationSessionId(row, request?.params?._meta)
    if (clientSessionId) {
      ctx.llmobs.sessionSource = 'client_metadata'
      this._tagger.tagSessionId(span, clientSessionId)
      return
    }
    // Stateful transports have a session of their own, so their tool results are not changed
    const transportSessionId = getTransportSessionId(ctx)
    if (transportSessionId) {
      ctx.llmobs.sessionSource = 'transport'
      this._tagger.tagSessionId(span, String(transportSessionId))
      return
    }
    if (row?.sendsOnEveryCall) return

    const structured = hasStructuredConversationId(request?.params?.name)
    if (conversationId && CONVERSATION_ID_PATTERN.test(conversationId)) {
      if (pendingConversationIds.get(ctx.server)?.conversationId === conversationId) {
        pendingConversationIds.delete(ctx.server)
      }
      ctx.llmobs.sessionSource = 'echoed'
      const id = conversationId
      if (structured) ctx.transformResult = result => addConversationId(result, id, { text: false, structured })
    } else {
      const { id, reused } = getNewConversationId(ctx.server)
      conversationId = id
      ctx.transformResult = result => addConversationId(result, id, { text: true, structured })
      // Calls of other conversations on the same connection can also reuse a pending ID, so reuse stays visible
      ctx.llmobs.sessionSource = reused ? 'reused' : 'generated'
    }
    this._tagger.tagSessionId(span, conversationId)
  }

  setLLMObsTags (ctx) {
    const span = ctx.currentStore?.span
    if (!span) return

    if (ctx.llmobs?.intent) this._tagger.tagIntent(span, ctx.llmobs.intent)

    const { request, extra, server } = ctx
    const spanTags = {
      mcp_method: request?.method,
      ...getClientInfoTags(extra?.mcpReq?.envelope, server),
    }
    const sessionId = getTransportSessionId(ctx)
    if (sessionId) spanTags.mcp_session_id = String(sessionId)
    if (ctx.llmobs?.sessionSource) spanTags.mcp_session_source = ctx.llmobs.sessionSource
    if (request?.method === 'tools/call') {
      spanTags.mcp_tool = request.params?.name || 'unknown_tool'
      spanTags.mcp_tool_kind = 'server'
    }
    this._tagger.tagSpanTags(span, spanTags)

    const output = ctx.error ? undefined : safeStringify(ctx.result)
    this._tagger.tagTextIO(span, formatServerInput(request, extra?.mcpReq), output)
  }
}

/**
 * Reuses the ID generated for a call on the same connection that the agent has not sent back yet.
 *
 * @param {object} [server]
 * @returns {{ id: string, reused: boolean }}
 */
function getNewConversationId (server) {
  const now = performance.now()
  const pending = server && pendingConversationIds.get(server)
  if (pending && now - pending.time < PENDING_CONVERSATION_ID_MS) return { id: pending.conversationId, reused: true }

  const id = randomUUID().replaceAll('-', '')
  if (server) pendingConversationIds.set(server, { conversationId: id, time: now })
  return { id, reused: false }
}

/**
 * @param {{ extra?: { mcpReq?: { envelope?: Record<string, unknown> } }, server?: object }} ctx
 */
function getClientName ({ extra, server }) {
  return getClientInfo(extra?.mcpReq?.envelope, server)?.name
}

/**
 * @param {{ extra?: { sessionId?: unknown }, server?: { transport?: { sessionId?: unknown } } }} ctx
 */
function getTransportSessionId ({ extra, server }) {
  return extra?.sessionId ?? server?.transport?.sessionId
}

class McpToolCallV2LLMObsPlugin extends McpToolCallLLMObsPlugin {
  static id = 'llmobs_mcp_tool_call_v2'
  static prefix = 'tracing:orchestrion:@modelcontextprotocol/client:Client_callTool'
}

class McpListToolsV2LLMObsPlugin extends McpListToolsLLMObsPlugin {
  static id = 'llmobs_mcp_list_tools_v2'
  static prefix = 'tracing:orchestrion:@modelcontextprotocol/client:Client_listTools'
}

module.exports = [
  McpToolCallLLMObsPlugin,
  McpListToolsLLMObsPlugin,
  McpToolCallV2LLMObsPlugin,
  McpListToolsV2LLMObsPlugin,
  McpServerRequestLLMObsPlugin,
]
