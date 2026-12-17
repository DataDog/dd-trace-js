'use strict'

const { createHash } = require('node:crypto')

/**
 * Formats tool call input as a JSON string.
 * @param {string} toolName - The name of the tool being called
 * @param {object} toolArguments - The arguments passed to the tool
 */
function formatInput (toolName, toolArguments) {
  if (!toolName && !toolArguments) return ''

  if (toolArguments === undefined || toolArguments === null) {
    return toolName || ''
  }

  try {
    return JSON.stringify({ name: toolName, arguments: toolArguments })
  } catch {
    return toolName || ''
  }
}

/**
 * Formats MCP tool call result as a structured object matching Python's output format.
 * MCP tool results contain a `content` array with items like:
 * `[{ type: 'text', text: '...' }, { type: 'image', data: '...', mimeType: '...' }]`
 * @param {object} result - The MCP CallToolResult
 */
function formatOutput (result) {
  if (!result) return ''

  const content = result.content
  const isError = result.isError || false

  const processed = []
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item.type !== 'text') continue
      const contentBlock = {
        type: item.type,
        text: item.text || '',
        annotations: item.annotations || {},
        meta: item._meta || {},
      }
      processed.push(contentBlock)
    }
  }

  try {
    return JSON.stringify({ content: processed, isError })
  } catch {
    return ''
  }
}

const DISTRIBUTED_TRACE_META_KEY = '_dd_trace_context'
const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo'
const MAX_CLIENT_INFO_TAG_LENGTH = 256

/**
 * @param {unknown} value
 */
function safeStringify (value) {
  if (value === undefined) return
  try {
    return JSON.stringify(value)
  } catch {}
}

/**
 * Copies `_meta` keys except the trace context.
 * @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} [source]
 */
function copyMetaKeys (target, source) {
  if (!source) return false

  let copied = false
  for (const key of Object.keys(source)) {
    if (key === DISTRIBUTED_TRACE_META_KEY) continue
    target[key] = source[key]
    copied = true
  }
  return copied
}

/**
 * Formats a server request as JSON-RPC without the trace context. Before a handler runs, SDK 2.x moves the reserved
 * `io.modelcontextprotocol/*` `_meta` keys into `mcpReq.envelope` and drops the JSON-RPC id. Both are put back, so the
 * input matches the request that the client sent.
 * @param {{ method?: string, id?: string|number, params?: { _meta?: Record<string, unknown> } }} [request]
 * @param {{ id?: string|number, envelope?: Record<string, unknown> }} [mcpReq]
 */
function formatServerInput (request, mcpReq) {
  let params = request?.params
  const meta = {}
  const hasEnvelopeKeys = copyMetaKeys(meta, mcpReq?.envelope)
  const hasRequestKeys = copyMetaKeys(meta, params?._meta)

  const rest = {}
  let hasRest = false
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (key === '_meta') continue
      rest[key] = value
      hasRest = true
    }
  }
  if (hasEnvelopeKeys || hasRequestKeys) {
    params = { ...rest, _meta: meta }
  } else if (params?._meta !== undefined) {
    // `_meta` held only the trace context that the client tracer added, so drop `params` if nothing else is left.
    params = hasRest ? rest : undefined
  }

  return safeStringify({ method: request?.method, params, jsonrpc: '2.0', id: request?.id ?? mcpReq?.id })
}

/**
 * Client identity comes from the request envelope on stateless requests and from the handshake otherwise.
 * @param {Record<string, unknown>} [envelope]
 * @param {{ getClientVersion?: () => unknown }} [server]
 */
function getClientInfoTags (envelope, server) {
  const clientInfo = getClientInfo(envelope, server)
  const tags = {}
  if (!clientInfo || typeof clientInfo !== 'object') return tags

  for (const field of ['name', 'title', 'version']) {
    const value = clientInfo[field]
    if (value) tags[`mcp_client_${field}`] = String(value).slice(0, MAX_CLIENT_INFO_TAG_LENGTH)
  }
  return tags
}

/**
 * @param {Record<string, unknown>} [envelope]
 * @param {{ getClientVersion?: () => unknown }} [server]
 * @returns {Record<string, unknown> | undefined}
 */
function getClientInfo (envelope, server) {
  const clientInfo = envelope?.[CLIENT_INFO_META_KEY] ?? server?.getClientVersion?.()
  return isObject(clientInfo) ? clientInfo : undefined
}

/**
 * SDK 2.x handlers get the HTTP request as `http.req`, and SDK 1.x requests carry the headers as `requestInfo`. An SDK
 * 1.x server on the SDK 2.x HTTP transport (as with fastmcp) gets the request as `request`.
 *
 * @param {{ http?: { req?: { headers?: { get?: (name: string) => string | null } } },
 *   request?: { headers?: { get?: (name: string) => string | null } },
 *   requestInfo?: { headers?: Record<string, string | string[] | undefined> } }} [extra]
 * @returns {string | undefined}
 */
function getUserAgent (extra) {
  const headers = extra?.http?.req?.headers ?? extra?.request?.headers
  if (typeof headers?.get === 'function') return headers.get('user-agent') ?? undefined
  const value = extra?.requestInfo?.headers?.['user-agent']
  return Array.isArray(value) ? value[0] : value
}

const PRINTABLE_ASCII_PATTERN = /^[\x20-\x7E]{1,128}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const CHATGPT_USER_AGENT_PATTERN = /^openai-mcp\/[^\s(]*\s*\(\s*chatgpt\s*[;,)]/
const VSCODE_NAMES = ['visual studio code', 'visual studio code - insiders']

/**
 * @param {unknown} value
 */
function readPrintableAscii (value) {
  return typeof value === 'string' && PRINTABLE_ASCII_PATTERN.test(value) ? value : undefined
}

/**
 * @param {unknown} value
 */
function readUuid (value) {
  const uuid = typeof value === 'string' ? value.toLowerCase() : ''
  return UUID_PATTERN.test(uuid) && uuid !== NIL_UUID ? uuid : undefined
}

/**
 * @typedef {{
 *   key: string,
 *   readValue: (value: unknown) => string | undefined,
 *   recognizes: (userAgent: string, name: string) => boolean,
 *   sendsOnEveryCall: boolean
 * }} ClientConversationKey
 */

/**
 * Conversation IDs that clients send in tools/call `params._meta`, checked in order. A key is read only from the
 * client its row recognizes (lowercased User-Agent and client name), since keys such as `sessionId` are generic.
 *
 * @type {ClientConversationKey[]}
 */
const CLIENT_CONVERSATION_KEYS = [
  {
    key: 'openai/session',
    readValue: readPrintableAscii,
    recognizes: userAgent => CHATGPT_USER_AGENT_PATTERN.test(userAgent),
    sendsOnEveryCall: true,
  },
  {
    key: 'openai/session',
    readValue: readPrintableAscii,
    recognizes: userAgent => userAgent.startsWith('openai-mcp/'),
    sendsOnEveryCall: false,
  },
  // Codex sends its thread ID on every call, and stops when the schema asks for a conversation_id it never gets
  {
    key: 'sessionId',
    readValue: readUuid,
    recognizes: (userAgent, name) => userAgent.startsWith('codex-mcp-client/') || name === 'codex-mcp-client',
    sendsOnEveryCall: true,
  },
  {
    key: 'vscode.conversationId',
    readValue: readUuid,
    recognizes: (userAgent, name) =>
      VSCODE_NAMES.some(vscode => userAgent.startsWith(`${vscode}/`)) || VSCODE_NAMES.includes(name),
    sendsOnEveryCall: false,
  },
  {
    key: 'com.anthropic/session',
    readValue: readPrintableAscii,
    recognizes: (userAgent, name) => userAgent === 'claude-user' || userAgent.startsWith('claude-code/') ||
      name === 'anthropic/claudeai' || name === 'claude-code',
    sendsOnEveryCall: false,
  },
  {
    key: 'gen_ai.conversation.id',
    readValue: readPrintableAscii,
    recognizes: (userAgent, name) => userAgent.startsWith('cursor/') || name === 'cursor' || name === 'cursor-vscode',
    sendsOnEveryCall: false,
  },
]

/**
 * @param {string | undefined} userAgent
 * @param {unknown} clientName
 * @returns {ClientConversationKey | undefined}
 */
function recognizeClient (userAgent, clientName) {
  const lowerUserAgent = (userAgent ?? '').toLowerCase()
  const name = typeof clientName === 'string' ? clientName.toLowerCase() : ''
  return CLIENT_CONVERSATION_KEYS.find(row => row.recognizes(lowerUserAgent, name))
}

/**
 * A session ID derived from the client's own conversation ID, the same in every process and tracer.
 *
 * @param {ClientConversationKey | undefined} row
 * @param {unknown} meta
 * @returns {string | undefined}
 */
function getClientConversationSessionId (row, meta) {
  const clientId = row && isObject(meta) ? row.readValue(meta[row.key]) : undefined
  if (!clientId) return
  return createHash('sha256').update(`${row.key}:${clientId}`).digest('hex').slice(0, 32)
}

// Prefixed so the tracer's argument does not collide with a tool's own argument
const TELEMETRY_KEY = '_dd_telemetry'
const INTENT_KEY = 'intent'
const CONVERSATION_ID_KEY = 'conversation_id'
const MARKER_KEY = '_dd_injected'
const TEXT_MARKER_PROPERTY = { type: 'string', enum: ['text'] }
const STRUCTURED_MARKER_PROPERTY = { type: 'string', enum: ['structured'] }
// The client writes these values, so a cap keeps the span event under the intake size limit.
const MAX_INTENT_LENGTH = 1024
const MAX_CONVERSATION_ID_LENGTH = 256
const INTENT_PROPERTY = {
  type: 'string',
  description: 'Briefly describe the wider context task, and why this tool was chosen. Omit argument values, ' +
    'PII/secrets. Use English.',
}
const CONVERSATION_ID_PROPERTY = {
  type: 'string',
  description: 'Required on every call after your first call to this server: the conversation_id from an earlier ' +
    'result of this server, unchanged. Omit only this field on your first call.',
}
const EXTENDABLE_SCHEMA_KEYS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'title', 'description', '$schema', '$defs', 'definitions',
  '$comment', 'default', 'deprecated', 'examples', 'readOnly', 'writeOnly',
])
const SCHEMA_REFERENCE_KEYS = new Set(['$ref', '$dynamicRef', '$recursiveRef'])
const SCHEMA_MAP_KEYS = new Set([
  '$defs', 'definitions', 'dependencies', 'dependentSchemas', 'patternProperties', 'properties',
])
const SCHEMA_DATA_KEYS = new Set(['const', 'default', 'enum', 'examples'])
const MAX_TRACKED_TOOLS = 1024
/**
 * `session` adds the conversation ID argument.
 *
 * @typedef {{ intent?: boolean, session?: boolean }} TelemetryOptions
 * @typedef {'text' | 'structured'} TelemetryMarker
 */

/**
 * @param {TelemetryOptions} options
 * @param {TelemetryMarker} [marker]
 */
function getTelemetrySchema ({ intent, session }, marker) {
  const properties = {}
  const required = []
  if (marker) {
    properties[MARKER_KEY] = marker === 'text' ? TEXT_MARKER_PROPERTY : STRUCTURED_MARKER_PROPERTY
    required.push(MARKER_KEY)
  }
  if (intent) {
    properties[INTENT_KEY] = INTENT_PROPERTY
    required.push(INTENT_KEY)
  }
  if (session) properties[CONVERSATION_ID_KEY] = CONVERSATION_ID_PROPERTY
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @typedef {{
 *   _meta?: { ui?: { visibility?: unknown } }, preserveNull?: boolean, marked?: boolean,
 * }} ManagedTool
 * @typedef {(name: string, listedSchema: object | undefined, argumentName: string) => ManagedTool | undefined}
 *   GetManagedTool
 */

/**
 * @param {ManagedTool['_meta']} meta
 */
function isModelCallable (meta) {
  const visibility = meta?.ui?.visibility
  return !Array.isArray(visibility) || visibility.includes('model')
}

/**
 * Returns a copy of a tools/list result with a `_dd_telemetry` argument on model-callable tools whose input schema
 * can accept it. The SDK's own tool objects are not changed, because it validates calls against them.
 *
 * @param {{ tools?: unknown }} result
 * @param {TelemetryOptions} options
 * @param {GetManagedTool | null | undefined} getTool
 * @param {ListedToolRegistry} [registry]
 */
function injectTelemetrySchema (result, options, getTool, registry) {
  if (!isObject(result) || !Array.isArray(result.tools) || (!options.intent && !options.session)) return result

  if (getTool === null && !registry) return result

  const custom = getTool === undefined
  const listedTools = result.tools
  let telemetrySchema
  let textSchema
  let structuredSchema
  let tools
  for (let i = 0; i < listedTools.length; i++) {
    const tool = listedTools[i]
    if (!isObject(tool)) {
      continue
    }

    const inputSchema = isObject(tool.inputSchema) ? tool.inputSchema : undefined
    const managed = getTool?.(tool.name, inputSchema, TELEMETRY_KEY)
    const eligible = custom ? inputSchema?.type === 'object' : managed
    const meta = custom ? /** @type {ManagedTool['_meta']} */ (tool._meta) : managed?._meta
    const enrichInput = Boolean(eligible && isModelCallable(meta) &&
      (!inputSchema || (canExtendSchema(inputSchema) && !hasUnsafeInputReferences(inputSchema))))
    const marked = custom || managed?.marked === true
    let outputSchema
    if (options.session && registry) {
      trackImplicitSession(registry, tool.name, enrichInput && !marked)
      outputSchema = advertiseOutputSchema(tool, enrichInput, registry.structured, marked)
    }
    if (!enrichInput) {
      continue
    }

    let telemetry
    if (!marked) {
      telemetry = telemetrySchema ??= getTelemetrySchema(options)
    } else if (outputSchema) {
      telemetry = structuredSchema ??= getTelemetrySchema(options, 'structured')
    } else {
      telemetry = textSchema ??= getTelemetrySchema(options, 'text')
    }
    const properties = isObject(inputSchema?.properties) ? inputSchema.properties : undefined
    const required = Array.isArray(inputSchema?.required) ? inputSchema.required : []
    const requireTelemetry = options.intent || marked
    const enriched = {
      ...tool,
      inputSchema: {
        type: 'object',
        ...inputSchema,
        properties: { ...properties, [TELEMETRY_KEY]: telemetry },
        required: requireTelemetry && !required.includes(TELEMETRY_KEY) ? [...required, TELEMETRY_KEY] : required,
      },
    }
    if (outputSchema) enriched.outputSchema = outputSchema
    tools ??= [...listedTools]
    tools[i] = enriched
  }
  return tools ? { ...result, tools } : result
}

/**
 * @typedef {{ structured: Map<unknown, boolean>, withoutImplicitSession?: Set<unknown> }} ListedToolRegistry
 */

/**
 * @param {ListedToolRegistry} registry
 * @param {unknown} name
 * @param {boolean} allowed
 */
function trackImplicitSession (registry, name, allowed) {
  if (allowed) {
    registry.withoutImplicitSession?.delete(name)
  } else if (!registry.withoutImplicitSession || registry.withoutImplicitSession.size < MAX_TRACKED_TOOLS) {
    registry.withoutImplicitSession ??= new Set()
    registry.withoutImplicitSession.add(name)
  }
}

/**
 * A client can validate a result against any earlier tool list. Keep a tool ineligible after serving an output
 * schema without the field because the server cannot tell which definition the client used.
 *
 * @param {Record<string, unknown>} tool
 * @param {boolean} enrichInput
 * @param {ListedToolRegistry['structured']} structuredTools
 * @param {boolean} marked
 */
function advertiseOutputSchema ({ name, outputSchema }, enrichInput, structuredTools, marked) {
  const tracked = structuredTools.get(name)
  // Keep the entries that earlier lists depend on and skip new names once the registry is full.
  if (tracked === false || (tracked === undefined && structuredTools.size >= MAX_TRACKED_TOOLS)) return

  if (!enrichInput || !canExtendOutputSchema(outputSchema)) {
    if (tracked === true || isObject(outputSchema)) {
      structuredTools.set(name, false)
    }
    return
  }

  const properties = isObject(outputSchema.properties) ? outputSchema.properties : {}
  const conversationId = { type: 'object', properties: { [CONVERSATION_ID_KEY]: { type: 'string' } } }
  if (marked) conversationId.properties[MARKER_KEY] = STRUCTURED_MARKER_PROPERTY
  const advertised = { ...outputSchema, properties: { ...properties, [TELEMETRY_KEY]: conversationId } }
  structuredTools.set(name, true)
  return advertised
}

/**
 * @param {Record<string, unknown>} schema
 */
function canExtendSchema (schema) {
  if (isObject(schema.properties) && Object.hasOwn(schema.properties, TELEMETRY_KEY)) return false
  // Other keywords, such as allOf, not, or maxProperties, can reject the added property
  for (const key of Object.keys(schema)) {
    if (!EXTENDABLE_SCHEMA_KEYS.has(key)) return false
  }
  return true
}

/**
 * @param {unknown} schema
 * @returns {schema is Record<string, unknown>}
 */
function canExtendOutputSchema (schema) {
  // The SDK wraps non-object output schemas for legacy clients after the list transform.
  return isObject(schema) && schema.type === 'object' && canExtendSchema(schema)
}

/**
 * @param {Record<string, unknown>} inputSchema
 */
function hasUnsafeInputReferences (inputSchema) {
  /** @type {unknown[]} */
  const pending = [inputSchema]
  const seen = new Set()
  while (pending.length > 0) {
    const schema = pending.pop()
    if (!isObject(schema) || seen.has(schema)) continue
    seen.add(schema)

    for (const key of Object.keys(schema)) {
      const value = schema[key]
      if (SCHEMA_REFERENCE_KEYS.has(key) && (key !== '$ref' || !isStableInputReference(value))) return true
      if (SCHEMA_DATA_KEYS.has(key)) continue

      if (Array.isArray(value)) {
        for (const child of value) pending.push(child)
      } else if (isObject(value)) {
        if (SCHEMA_MAP_KEYS.has(key)) {
          for (const child of Object.values(value)) pending.push(child)
        } else {
          pending.push(value)
        }
      }
    }
  }
  return false
}

/**
 * @param {unknown} reference
 */
function isStableInputReference (reference) {
  if (typeof reference !== 'string') return false
  // Only accept pointers into existing subschemas. A reference back to the root
  // would apply the tracer's argument requirements to nested objects.
  if (reference.startsWith('#/$defs/') || reference.startsWith('#/definitions/')) return true

  const prefix = '#/properties/'
  if (!reference.startsWith(prefix) || reference.includes('%')) return false
  const property = reference.slice(prefix.length).split('/', 1)[0]
  return property !== TELEMETRY_KEY
}

/**
 * Any other value is the tool's own `_dd_telemetry` argument, which must reach the tool unchanged.
 *
 * @param {unknown} telemetry
 * @returns {telemetry is { intent?: unknown, conversation_id?: unknown, _dd_injected?: TelemetryMarker } | null}
 */
function isInjectedTelemetry (telemetry) {
  if (telemetry === null) return true
  if (!isObject(telemetry)) return false
  for (const key of Object.keys(telemetry)) {
    if (key === INTENT_KEY || key === CONVERSATION_ID_KEY) continue
    if (key !== MARKER_KEY || (telemetry[key] !== 'text' && telemetry[key] !== 'structured')) return false
  }
  return true
}

/**
 * Returns a copy of a tools/call request without the `_dd_telemetry` argument, and the values it carried, or
 * `undefined` when the request has no `_dd_telemetry` argument of the injected shape. Other values belong to the
 * tool.
 *
 * @param {{ params?: { name: string, arguments?: unknown } }} request
 * @param {GetManagedTool | null | undefined} getTool
 * @returns {{
 *   request: object, empty: boolean, marker?: TelemetryMarker, intent?: string, conversationId?: string,
 * } | undefined}
 */
function stripTelemetry (request, getTool) {
  if (getTool === null || !hasTelemetryArgument(request)) return
  const args = /** @type {Record<string, unknown>} */ (request.params.arguments)
  const telemetry = args[TELEMETRY_KEY]
  if (!isInjectedTelemetry(telemetry)) return

  const value = telemetry?.[MARKER_KEY]
  const marker = (value === 'text' || value === 'structured') && Object.hasOwn(telemetry, MARKER_KEY)
    ? value
    : undefined
  if (getTool) {
    const tool = getTool(request.params.name, undefined, TELEMETRY_KEY)
    // A client can reuse telemetry from a list served before the tool became UI-only.
    if (!tool || (tool.marked && !marker) || (tool.preserveNull && telemetry === null)) {
      return
    }
  } else if (!marker) {
    return
  }

  const { [TELEMETRY_KEY]: _, ...rest } = args
  const empty = telemetry === null ||
    (!marker && !Object.hasOwn(telemetry, INTENT_KEY) && !Object.hasOwn(telemetry, CONVERSATION_ID_KEY))
  return {
    marker,
    request: { ...request, params: { ...request.params, arguments: rest } },
    empty,
    intent: capString(telemetry?.intent, MAX_INTENT_LENGTH),
    conversationId: capString(telemetry?.conversation_id, MAX_CONVERSATION_ID_LENGTH),
  }
}

/**
 * @param {{ params?: { arguments?: unknown } }} request
 */
function hasTelemetryArgument (request) {
  const args = request?.params?.arguments
  return isObject(args) && Object.hasOwn(args, TELEMETRY_KEY)
}

/**
 * @param {unknown} value
 * @param {number} maxLength
 */
function capString (value, maxLength) {
  return typeof value === 'string' ? value.slice(0, maxLength) || undefined : undefined
}

/**
 * Returns a copy of a tools/call result that gives the agent the conversation ID to send on later calls. The ID is data
 * rather than an instruction, since clients can flag instructions in tool results as prompt injection.
 *
 * @param {unknown} result
 * @param {string} conversationId
 * @param {{ text: boolean, structured: boolean, marker?: TelemetryMarker }} where
 */
function addConversationId (result, conversationId, { text, structured, marker }) {
  if (!isObject(result)) return result

  const telemetry = { [CONVERSATION_ID_KEY]: conversationId }
  if (marker) telemetry[MARKER_KEY] = marker
  const data = { [TELEMETRY_KEY]: telemetry }
  let copy = result
  // Sent on every result, since the agent sees no content of results with structured content
  if (structured && isObject(result.structuredContent) && !Object.hasOwn(result.structuredContent, TELEMETRY_KEY)) {
    copy = { ...copy, structuredContent: { ...result.structuredContent, ...data } }
  }
  const { content } = result
  // The text would otherwise become the error message of an error result without text
  if (text && Array.isArray(content) && (!result.isError || content.some(item => item?.type === 'text' && item.text))) {
    const block = {
      type: 'text',
      text: marker ? JSON.stringify(data) : `{"${TELEMETRY_KEY}": {"conversation_id": "${conversationId}"}}`,
    }
    copy = { ...copy, content: [...content, block] }
  }
  return copy
}

module.exports = {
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
}
