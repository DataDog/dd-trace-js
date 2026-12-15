'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')
const { createHash, randomUUID } = require('node:crypto')

const shimmer = require('../../../../../datadog-shimmer')
const LLMObsPlugin = require('../base')
const {
  TELEMETRY_KEY,
  addConversationId,
  canExtendOutputSchema,
  formatInput,
  formatOutput,
  formatServerInput,
  getClientConversationSessionId,
  getClientInfo,
  getClientInfoTags,
  getUserAgent,
  hasTelemetryArgument,
  injectTelemetrySchema,
  recognizeClient,
  safeStringify,
  stripTelemetry,
} = require('./utils')

// The shape of IDs this integration generates, so values an agent made up are not used as sessions
const CONVERSATION_ID_PATTERN = /^[0-9a-f]{32}$/
const SERVER_V2_PREFIX = 'tracing:orchestrion:@modelcontextprotocol/server'
const MAX_HTTP_ENDPOINTS = 1024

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

  #httpHandlers = new AsyncLocalStorage()
  #scopedRequests = new WeakMap()
  #toolsByServer = new WeakMap()
  #toolsByEndpoint

  /**
   * @param {object} tracer
   * @param {import('../../../config/config-base')} tracerConfig
   */
  constructor (tracer, tracerConfig) {
    super(tracer, tracerConfig)

    this.addSub(`${SERVER_V2_PREFIX}:createMcpHandler:end`, ({ result }) => {
      const plugin = this
      shimmer.wrap(result, 'fetch', fetch => function tracedFetch () {
        if (!plugin._enabled || !plugin._llmobsEnabled || !plugin._tracerConfig.mcp?.DD_MCP_ENRICHMENT_ENABLED) {
          return fetch.apply(this, arguments)
        }
        return plugin.#httpHandlers.run(result, Reflect.apply, fetch, this, arguments)
      })
    })
    this.addSub(`${SERVER_V2_PREFIX}:Server_projectCallToolResult:end`, ({ self, arguments: args }) => {
      const span = this.activeSpan
      const request = this.#scopedRequests.get(span)
      if (request && request.server === self) {
        request.llmobs.outputSchema = args[1]
      }
    })
  }

  getLLMObsSpanRegisterOptions (ctx) {
    const { request } = ctx
    if (request?.method === 'tools/call') {
      return { kind: 'tool', name: request.params?.name || 'unknown_tool' }
    }
    return { kind: 'task', name: `mcp.${request?.method ?? 'unknown'}` }
  }

  /**
   * With MCP enrichment, tools/list results ask the model for a `_dd_telemetry` argument, and tools/call requests reach
   * the tool without it. The instrumentation passes `ctx.request` to the handler and applies `ctx.transformResult` to
   * its result. `DD_MCP_CAPTURE_INTENT` predates `DD_MCP_ENRICHMENT_ENABLED` and can only turn intent capture off.
   *
   * @param {object} ctx
   */
  start (ctx) {
    super.start(ctx)
    const method = ctx.request?.method
    if (method !== 'tools/list' && method !== 'tools/call') return

    const mcpConfig = ctx.llmobs && this._tracerConfig.mcp
    const enrichment = mcpConfig?.DD_MCP_ENRICHMENT_ENABLED
    if (!enrichment && (method === 'tools/list' || !hasTelemetryArgument(ctx.request))) {
      if (method === 'tools/call') this.#captureExistingSession(ctx)
      return
    }
    const getTool = ctx.managedToolResolver(ctx.server, method, ctx.requestHandler)
    const intent = mcpConfig?.DD_MCP_CAPTURE_INTENT ?? true

    if (method === 'tools/list') {
      // stdio has no User-Agent, so the client name from the handshake can be the only way to recognize the client.
      // Clients that send their own ID on every call, and stateful transports, need no conversation_id.
      const sendsOwnId = recognizeClient(getUserAgent(ctx.extra), getClientName(ctx))?.sendsOnEveryCall
      const listOptions = { intent, session: !sendsOwnId && !getTransportSessionId(ctx) }
      if (getTool === null && !listOptions.session) return
      ctx.transformResult = result => injectTelemetrySchema(
        result, listOptions, getTool, listOptions.session ? this.#getListedTools(ctx, true) : undefined
      )
    } else {
      const stripped = stripTelemetry(ctx.request, getTool)
      // Clients can keep a schema from before enrichment or LLM Observability was turned off.
      if (stripped && (enrichment || !stripped.empty)) ctx.request = stripped.request
      if (!enrichment) {
        this.#captureExistingSession(ctx)
        return
      }
      if (intent) ctx.llmobs.intent = stripped?.intent
      this.#captureSession(ctx, intent, getTool, stripped)
    }
  }

  /**
   * @param {{ server: object, extra?: { http?: { req?: Request }, request?: Request,
   *   requestInfo?: { url?: URL } } }} ctx
   * @param {boolean} [create]
   */
  #getListedTools ({ extra, server }, create = false) {
    const request = extra?.http?.req ?? extra?.request
    const handler = request && this.#httpHandlers.getStore()
    const url = handler ? undefined : extra?.requestInfo?.url?.href ?? request?.url

    let registry = this.#toolsByServer
    let scope = handler ?? server
    if (url) {
      // Applications can create a fresh server for each request. Bound the retained endpoint state and avoid keeping
      // request URLs, including their query strings, alive.
      if (!this.#toolsByEndpoint) {
        if (!create) return
        this.#toolsByEndpoint = new Map()
      }
      registry = this.#toolsByEndpoint
      scope = createHash('sha256').update(url).digest('base64url')
    }

    let tools = registry.get(scope)
    if (!tools && create) {
      // Clients can keep earlier schemas after the endpoint is evicted.
      if (url && this.#toolsByEndpoint.size >= MAX_HTTP_ENDPOINTS) return
      tools = { structured: new Map() }
      registry.set(scope, tools)
    }
    return tools
  }

  /**
   * Uses a session that the client or the transport already sent, so it runs with enrichment off: it changes nothing
   * that the client receives. Returns true when the span needs no further session handling.
   *
   * @param {object} ctx
   * @param {ReturnType<typeof recognizeClient>} [row]
   */
  #captureExistingSession (ctx, row = recognizeClient(getUserAgent(ctx.extra), getClientName(ctx))) {
    const span = ctx.currentStore?.span
    if (!ctx.llmobs || !span || this._tagger.getSessionId(span)) return true

    const clientSessionId = getClientConversationSessionId(row, ctx.request?.params?._meta)
    if (clientSessionId) {
      ctx.llmobs.sessionSource = 'client_metadata'
      this._tagger.tagSessionId(span, clientSessionId)
      return true
    }
    // Stateful transports have a session of their own, so their tool results are not changed
    const transportSessionId = getTransportSessionId(ctx)
    if (transportSessionId) {
      ctx.llmobs.sessionSource = 'transport'
      this._tagger.tagSessionId(span, String(transportSessionId))
      return true
    }
    return false
  }

  /**
   * Groups tool calls into a session. The client's own conversation ID comes first, since one connection can carry
   * several conversations, then the transport session. Otherwise, e.g. over stdio or with the stateless protocol, a
   * call without an echoed conversation ID gets a new one, and its result gives it to the agent.
   *
   * @param {object} ctx
   * @param {boolean} intent
   * @param {import('./utils').GetManagedTool | null | undefined} getTool
   * @param {ReturnType<typeof stripTelemetry>} [stripped]
   */
  #captureSession (ctx, intent, getTool, stripped) {
    let conversationId = stripped?.conversationId
    const span = ctx.currentStore?.span
    const { request, extra } = ctx
    const row = recognizeClient(getUserAgent(extra), getClientName(ctx))
    if (this.#captureExistingSession(ctx, row)) return

    let marker = stripped?.marker
    if (row?.sendsOnEveryCall || (!getTool && !marker) || (!stripped && hasTelemetryArgument(request))) return

    // With intent capture, a call without telemetry can come from a client that listed the tools before enrichment
    // changed their outputSchema, and would reject an undeclared structuredContent property
    const toolName = request?.params?.name
    const echoed = Boolean(conversationId && CONVERSATION_ID_PATTERN.test(conversationId))
    const listed = marker === 'text' ? undefined : this.#getListedTools(ctx)
    if (!stripped && listed?.withoutImplicitSession?.has(toolName)) {
      return
    }
    const tools = listed?.structured
    const tracked = tools?.get(toolName)
    const wasAdvertised = (stripped || !intent) && tracked === true
    const managedList = !marker && (!echoed || wasAdvertised) && ctx.managedToolResolver(ctx.server, 'tools/list')
    if (!echoed && !managedList && !marker) {
      return
    }
    if (!stripped) {
      const tool = getTool?.(toolName, undefined, TELEMETRY_KEY)
      if (!tool) return
      if (tool.marked) marker = 'text'
    }

    // The marker carries the listed output format when another server handles the call.
    const advertised = marker ? marker === 'structured' && tracked !== false : wasAdvertised && Boolean(managedList)
    // The tool can use a different output schema from the one the client listed.
    const checkSchema = advertised && (marker === 'structured' || extra?.http?.req)
    if (checkSchema) {
      ctx.llmobs.captureOutputSchema = true
      this.#scopedRequests.set(span, ctx)
    }

    if (!echoed) conversationId = randomUUID().replaceAll('-', '')
    ctx.llmobs.sessionSource = echoed ? 'echoed' : 'generated'
    if (advertised || !echoed) {
      const id = conversationId
      ctx.transformResult = result => {
        let structured = false
        if (advertised) {
          // A list can publish the first output schema while the tool handler is in flight.
          const tracked = (tools ?? this.#getListedTools(ctx)?.structured)?.get(toolName)
          structured = tracked !== false && (Object.hasOwn(ctx.llmobs, 'outputSchema')
            ? canExtendOutputSchema(ctx.llmobs.outputSchema)
            : tracked === true)
        }
        return addConversationId(result, id, { text: !echoed, marker, structured })
      }
    }
    this._tagger.tagSessionId(span, conversationId)
  }

  setLLMObsTags (ctx) {
    const span = ctx.currentStore?.span
    if (!span) return

    if (ctx.llmobs?.captureOutputSchema) this.#scopedRequests.delete(span)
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
