'use strict'

const { RequestServers, createProviderServer } = require('../mcp')
const { FILE_FALLBACK, IMAGE_FALLBACK, stringifyOrEmpty } = require('./utils')

/**
 * @typedef {import('../mcp').ClientServer} ClientServer
 * @typedef {import('../../../../../index').aiguard.McpServer} McpServer
 * @typedef {{ messages: Array<object>, mcpServers?: McpServer[] }} Evaluation The messages of one
 *   evaluation, with the MCP servers that their tool calls reference.
 * @typedef {object} ResponsesRequest What the evaluations of a `responses.create` call read from its request.
 * @property {Array<object>} messages The input messages.
 * @property {HostedServers} [servers] The servers of the input MCP tool calls, when MCP is enabled.
 * @property {boolean} hasTools Whether the request has tools.
 */

const OPENAI_RESPONSE_TOOL_CALL_TYPES = new Set([
  'apply_patch_call',
  'code_interpreter_call',
  'computer_call',
  'custom_tool_call',
  'file_search_call',
  'function_call',
  'image_generation_call',
  'local_shell_call',
  'mcp_call',
  'shell_call',
  'web_search_call',
])

const OPENAI_RESPONSE_TOOL_OUTPUT_TYPES = new Set([
  'apply_patch_call_output',
  'computer_call_output',
  'custom_tool_call_output',
  'function_call_output',
  'local_shell_call_output',
  'shell_call_output',
])

/**
 * The MCP servers that OpenAI runs for one Responses API call, from the mcp tools of the request.
 * Each mcp_call item references its server by label.
 */
class HostedServers {
  /** @type {Map<string, ClientServer>} */
  #serversByLabel
  #requestServers = new RequestServers()
  /** @type {Array<[string, string]>} The label and the tool name of each MCP tool call, in order. */
  #calls = []

  /**
   * @param {Map<string, ClientServer>} serversByLabel
   */
  constructor (serversByLabel) {
    this.#serversByLabel = serversByLabel
  }

  /**
   * Returns the ID of the server of an MCP tool call, and adds the server and the tool to the request.
   *
   * @param {string} label The server label of the call.
   * @param {string} name The tool name of the call.
   * @returns {string|undefined} undefined when the label is not a name.
   */
  reference (label, name) {
    this.#calls.push([label, name])

    // A continuation that does not resend the tools identifies the server by its label alone.
    const server = this.#serversByLabel.get(label) ?? createProviderServer(label)
    if (!server) return
    // OpenAI exposes hosted MCP tools to the model under their original name.
    return this.#requestServers.reference(server, name, name)
  }

  /**
   * Returns servers that have referenced the same tool calls, so that the next calls of another
   * evaluation get the IDs that follow.
   *
   * @param {Map<string, ClientServer>} [serversByLabel] The servers to use instead of these.
   * @returns {HostedServers}
   */
  fork (serversByLabel = this.#serversByLabel) {
    const servers = new HostedServers(serversByLabel)
    for (const [label, name] of this.#calls) servers.reference(label, name)
    return servers
  }

  /**
   * @returns {McpServer[]|undefined} undefined when no tool call references a server.
   */
  list () {
    return this.#requestServers.list()
  }
}

/**
 * Returns whether a Responses API tool declares a provider-managed (hosted) MCP server.
 *
 * @param {{ type?: string }|undefined} tool
 */
function isHostedMcpTool (tool) {
  return tool?.type === 'mcp'
}

/**
 * Reads the server of each mcp tool of a request. The first tool with a label wins. Only the label
 * and the URL are read: the other fields can hold credentials.
 *
 * @param {unknown} tools
 * @returns {Map<string, ClientServer>}
 */
function collectHostedServers (tools) {
  const servers = new Map()
  if (!Array.isArray(tools)) return servers

  for (const tool of tools) {
    if (!isHostedMcpTool(tool) || servers.has(tool.server_label)) continue

    const server = createProviderServer(tool.server_label, tool.server_url)
    if (server) servers.set(server.name, server)
  }
  return servers
}

/**
 * Converts OpenAI chat-completions messages to the message format expected by AI Guard.
 *
 * @param {Array<object>} messages
 * @returns {Array<object>|undefined}
 */
function normalizeOpenAIChatMessages (messages) {
  if (!Array.isArray(messages) || messages.length === 0) return

  const normalizedMessages = []
  for (const message of messages) {
    const normalized = normalizeOpenAIChatMessage(message)
    if (normalized) normalizedMessages.push(normalized)
  }
  return normalizedMessages.length ? normalizedMessages : undefined
}

/**
 * Converts one OpenAI chat-completions message to AI Guard's expected shape.
 *
 * @param {object} message
 * @returns {object|undefined}
 */
function normalizeOpenAIChatMessage (message) {
  if (!message || typeof message !== 'object') return

  if (message.role === 'function') {
    return {
      role: 'tool',
      tool_call_id: message.tool_call_id ?? message.name,
      content: stringifyOrEmpty(message.content),
    }
  }

  if (!message.function_call) return message

  const { function_call: functionCall, ...normalized } = message
  const name = functionCall.name
  normalized.tool_calls ??= [{
    id: message.tool_call_id ?? name,
    function: {
      name,
      arguments: stringifyOrEmpty(functionCall.arguments),
    },
  }]
  return normalized
}

/**
 * Extracts OpenAI input messages from a `chat.completions.create` call.
 *
 * @param {object} callArgs - First argument passed to the wrapped method
 * @returns {Array<object>|undefined}
 */
function getChatCompletionsInputMessages (callArgs) {
  return normalizeOpenAIChatMessages(callArgs?.messages)
}

/**
 * Extracts OpenAI output messages from a `chat.completions.create` parsed body.
 *
 * @param {object} body - Parsed response body
 * @returns {Array<object>}
 */
function getChatCompletionsOutputMessages (body) {
  const eligible = []
  const choices = Array.isArray(body?.choices) ? body.choices : []
  for (const choice of choices) {
    const message = choice?.message
    if (
      message?.content != null ||
      message?.tool_calls?.length ||
      message?.refusal != null ||
      message?.function_call != null
    ) {
      eligible.push(message)
    }
  }
  return normalizeOpenAIChatMessages(eligible) ?? []
}

/**
 * Converts OpenAI Responses API input/output items to OpenAI chat-style messages.
 *
 * @param {string|Array<object>|undefined} items
 * @param {string} defaultRole
 * @param {HostedServers} [servers] The servers that MCP tool calls reference, when MCP is enabled.
 * @returns {Array<object>}
 */
function convertOpenAIResponseItemsToMessages (items, defaultRole, servers) {
  if (typeof items === 'string') return [{ role: defaultRole, content: items }]
  if (!Array.isArray(items)) return []

  const messages = []
  for (const item of items) {
    const converted = openAIResponseItemToMessage(item, defaultRole, servers)
    if (Array.isArray(converted)) {
      for (const message of converted) messages.push(message)
    } else if (converted) {
      messages.push(converted)
    }
  }
  return messages
}

/**
 * Converts OpenAI reusable prompt variables to user messages for AI Guard.
 *
 * @param {{variables?: Record<string, string|object>|null}|undefined|null} prompt
 * @returns {Array<object>}
 */
function convertOpenAIResponsePromptToMessages (prompt) {
  const variables = prompt?.variables
  if (!variables || typeof variables !== 'object') return []

  const messages = []
  for (const value of Object.values(variables)) {
    const content = openAIResponsePromptVariableToMessageContent(value)
    if (content != null) messages.push({ role: 'user', content })
  }
  return messages
}

/**
 * Extracts OpenAI input messages from a `responses.create` call.
 *
 * @param {object} callArgs - First argument passed to the wrapped method
 * @param {HostedServers} [servers] The servers that MCP tool calls reference, when MCP is enabled.
 * @returns {Array<object>|undefined}
 */
function getResponsesInputMessages (callArgs, servers) {
  const messages = [
    ...convertOpenAIResponseItemsToMessages(callArgs?.input, 'user', servers),
    ...convertOpenAIResponsePromptToMessages(callArgs?.prompt),
  ]

  const instructions = typeof callArgs?.instructions === 'string' && callArgs.instructions.length
    ? callArgs.instructions
    : undefined
  if (!instructions) return messages.length ? messages : undefined

  const first = messages[0]
  if (first && (first.role === 'developer' || first.role === 'system')) {
    const merged = { role: 'developer', content: mergeInstructionsWithContent(instructions, first.content) }
    return [merged, ...messages.slice(1)]
  }
  return [{ role: 'developer', content: instructions }, ...messages]
}

/**
 * Merges Responses API instructions with an existing leading developer/system content value.
 *
 * @param {string} instructions
 * @param {string|Array<object>|undefined} content
 * @returns {string|Array<object>}
 */
function mergeInstructionsWithContent (instructions, content) {
  if (Array.isArray(content)) return [{ type: 'text', text: instructions }, ...content]
  if (typeof content === 'string' && content.length) return `${instructions}\n\n${content}`
  return instructions
}

/**
 * Extracts OpenAI output messages from a `responses.create` parsed body.
 *
 * @param {object} body - Parsed response body
 * @param {HostedServers} [servers] The servers that MCP tool calls reference, when MCP is enabled.
 * @returns {Array<object>}
 */
function getResponsesOutputMessages (body, servers) {
  return convertOpenAIResponseItemsToMessages(body?.output, 'assistant', servers)
}

/**
 * Combines streamed chat completion deltas into regular output messages.
 *
 * @param {Array<object>} chunks
 * @returns {Array<object>}
 */
function getStreamedChatCompletionsOutputMessages (chunks) {
  const messages = new Map()

  for (const chunk of chunks) {
    if (!Array.isArray(chunk?.choices)) continue
    for (const choice of chunk.choices) {
      const delta = choice.delta
      if (!delta) continue

      const index = choice.index ?? 0
      const message = messages.get(index) ?? { role: 'assistant' }
      messages.set(index, message)

      if (typeof delta.role === 'string') message.role = delta.role
      if (typeof delta.content === 'string') message.content = (message.content ?? '') + delta.content
      if (typeof delta.refusal === 'string') message.refusal = (message.refusal ?? '') + delta.refusal

      if (delta.function_call) {
        const functionCall = message.function_call ??= {}
        functionCall.name ??= delta.function_call.name
        if (typeof delta.function_call.arguments === 'string') {
          functionCall.arguments = (functionCall.arguments ?? '') + delta.function_call.arguments
        }
      }

      if (!Array.isArray(delta.tool_calls)) continue
      for (const toolCallDelta of delta.tool_calls) {
        const toolCalls = message.tool_calls ??= []
        const toolCall = toolCalls[toolCallDelta.index ?? 0] ??= { function: {} }
        toolCall.id ??= toolCallDelta.id
        toolCall.type ??= toolCallDelta.type
        toolCall.function.name ??= toolCallDelta.function?.name
        if (typeof toolCallDelta.function?.arguments === 'string') {
          toolCall.function.arguments = (toolCall.function.arguments ?? '') + toolCallDelta.function.arguments
        }
      }
    }
  }

  const choices = [...messages.values()].map(message => {
    if (message.tool_calls) message.tool_calls = message.tool_calls.filter(Boolean)
    return { message }
  })
  return getChatCompletionsOutputMessages({ choices })
}

/**
 * Reads what the evaluations of a `responses.create` call need from its request when the call
 * starts, so that a change of the request object during the call does not change them.
 *
 * @param {object|undefined} request The request body that the SDK sends, undefined when unknown.
 * @param {boolean} mcpEnabled Whether to identify the MCP servers of MCP tool calls.
 * @returns {ResponsesRequest}
 */
function captureResponsesRequest (request, mcpEnabled) {
  const hasTools = Array.isArray(request?.tools)
  const servers = mcpEnabled ? new HostedServers(collectHostedServers(request?.tools)) : undefined
  const messages = getResponsesInputMessages(request, servers) ?? []
  return { messages, servers, hasTools }
}

/**
 * Builds the evaluation of the input of a `responses.create` call.
 *
 * @param {ResponsesRequest} request
 * @returns {Evaluation|undefined} undefined when the request has no input message.
 */
function getResponsesInputEvaluation ({ messages, servers }) {
  if (messages.length) return createEvaluation(messages, servers)
}

/**
 * Builds the evaluation of a `responses.create` response: the input, then the output. A request
 * without tools, as with a saved prompt, takes its hosted MCP servers from the tools that the
 * response echoes.
 *
 * @param {ResponsesRequest} request
 * @param {object|undefined} response The parsed response body.
 * @returns {Evaluation|undefined} undefined when the response has no output message.
 */
function getResponsesOutputEvaluation ({ messages, servers, hasTools }, response) {
  // The input calls first, so that the servers are numbered in the order of the conversation.
  const outputServers = servers?.fork(hasTools ? undefined : collectHostedServers(response?.tools))
  const output = getResponsesOutputMessages(response, outputServers)
  if (output.length) return createEvaluation([...messages, ...output], outputServers)
}

/**
 * Builds the evaluation of the final response snapshot of a Responses API stream.
 *
 * @param {ResponsesRequest} request
 * @param {Array<object>} chunks
 * @returns {Evaluation|undefined} undefined when the response has no output message.
 */
function getStreamedResponsesOutputEvaluation (request, chunks) {
  return getResponsesOutputEvaluation(request, chunks.at(-1)?.response)
}

/**
 * @param {Array<object>} messages
 * @param {HostedServers|undefined} servers
 * @returns {Evaluation}
 */
function createEvaluation (messages, servers) {
  const mcpServers = servers?.list()
  return mcpServers ? { messages, mcpServers } : { messages }
}

/**
 * Converts one OpenAI reusable prompt variable value to message content.
 *
 * @param {string|object} value
 * @returns {string|Array<{type: string, text?: string, image_url?: {url: string}}>|undefined}
 */
function openAIResponsePromptVariableToMessageContent (value) {
  let part
  if (typeof value === 'string') {
    part = { type: 'input_text', text: value }
  } else if (value && typeof value === 'object') {
    part = value
  } else {
    return
  }

  const content = openAIResponseContentToMessageContent([part])
  if (content != null) return content
  if (part.type === 'input_image') return IMAGE_FALLBACK
}

/**
 * Converts one OpenAI Responses API item to an OpenAI chat-style message.
 *
 * @param {object} item
 * @param {string} defaultRole
 * @param {HostedServers} [servers]
 * @returns {object|Array<object>|undefined}
 */
function openAIResponseItemToMessage (item, defaultRole, servers) {
  if (!item || typeof item !== 'object') return
  const type = item.type ?? 'message'

  if (type === 'message') {
    const content = openAIResponseContentToMessageContent(item.content)
    if (content != null) return { role: item.role || defaultRole, content }
  } else if (OPENAI_RESPONSE_TOOL_CALL_TYPES.has(type)) {
    return openAIResponseToolCallToMessages(item, servers)
  } else if (OPENAI_RESPONSE_TOOL_OUTPUT_TYPES.has(type)) {
    return openAIResponseToolOutputToMessage(item)
  }
}

/**
 * Converts a Responses API tool-call item to one or more chat-style messages.
 *
 * @param {object} item
 * @param {HostedServers} [servers]
 * @returns {object|Array<object>}
 */
function openAIResponseToolCallToMessages (item, servers) {
  const toolCallId = item.call_id ?? item.id ?? item.name ?? item.type
  const toolCall = {
    id: toolCallId,
    function: {
      name: item.name ?? item.server_label ?? item.type,
      arguments: stringifyOrEmpty(item.arguments ?? item.input ?? item.action),
    },
  }
  if (servers && item.type === 'mcp_call') {
    const serverId = servers.reference(item.server_label, item.name)
    if (serverId) toolCall.mcp = { server_id: serverId }
  }
  const message = { role: 'assistant', tool_calls: [toolCall] }

  if (item.output == null && item.result == null && item.error == null) return message
  return [message, openAIResponseToolOutputToMessage(item)]
}

/**
 * Converts a Responses API tool-output item to a chat-style tool message.
 *
 * @param {object} item
 * @returns {object}
 */
function openAIResponseToolOutputToMessage (item) {
  return {
    role: 'tool',
    tool_call_id: item.call_id ?? item.id,
    content: openAIResponseOutputValueToMessageContent(item.output ?? item.result ?? item.error),
  }
}

/**
 * Converts Responses API tool output to message content.
 *
 * @param {unknown} output
 * @returns {string|Array<{type: string, text?: string, image_url?: {url: string}}>}
 */
function openAIResponseOutputValueToMessageContent (output) {
  const content = openAIResponseContentToMessageContent(output)
  return content ?? stringifyOrEmpty(output)
}

/**
 * Converts OpenAI Responses API content to OpenAI chat-style message content.
 *
 * @param {string|Array<string|{type?: string, text?: string, refusal?: string,
 *   image_url?: string|{url?: string}, file_id?: string, file_url?: string,
 *   filename?: string}>|undefined} content
 * @returns {string|Array<{type: string, text?: string, image_url?: {url: string}}>|undefined}
 */
function openAIResponseContentToMessageContent (content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return

  const parts = []
  let hasImages = false

  for (const part of content) {
    if (!part) continue
    if (typeof part === 'string') {
      parts.push({ type: 'text', text: part })
    } else if ((part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') &&
      typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
      parts.push({ type: 'text', text: part.refusal })
    } else if (part.type === 'input_image' || part.type === 'image_url') {
      const image = openAIResponseImageContentPart(part)
      if (image) {
        hasImages = true
        parts.push(image)
      }
    } else if (part.type === 'input_file') {
      parts.push({ type: 'text', text: openAIResponseFileContentPart(part) })
    }
  }

  if (!parts.length) return
  if (hasImages) return parts
  let textContent = ''
  let isFirstPart = true
  for (const part of parts) {
    if (!isFirstPart) textContent += '\n'
    textContent += part.text
    isFirstPart = false
  }
  return textContent
}

/**
 * Converts an OpenAI image content part to AI Guard image_url content.
 *
 * @param {{image_url?: string|{url?: string}, file_id?: string, url?: string}} part
 * @returns {{type: 'image_url', image_url: {url: string}}|undefined}
 */
function openAIResponseImageContentPart (part) {
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url ?? part.url
  if (url) return { type: 'image_url', image_url: { url } }
  if (part.file_id) return { type: 'image_url', image_url: { url: part.file_id } }
}

/**
 * Extracts a stable text marker from an OpenAI file content part.
 *
 * @param {{file_id?: string|null, file_url?: string, filename?: string, file_data?: string}} part
 */
function openAIResponseFileContentPart (part) {
  return part.file_id ?? part.file_url ?? part.filename ?? FILE_FALLBACK
}

module.exports = {
  normalizeOpenAIChatMessages,
  getChatCompletionsInputMessages,
  getChatCompletionsOutputMessages,
  convertOpenAIResponseItemsToMessages,
  convertOpenAIResponsePromptToMessages,
  captureResponsesRequest,
  getResponsesInputEvaluation,
  getResponsesInputMessages,
  getResponsesOutputEvaluation,
  getResponsesOutputMessages,
  getStreamedChatCompletionsOutputMessages,
  getStreamedResponsesOutputEvaluation,
  openAIResponseContentToMessageContent,
}
