'use strict'

const { RequestServers, createProviderServer } = require('../mcp-servers')
const { FILE_FALLBACK, IMAGE_FALLBACK, stringifyOrEmpty } = require('./utils')

/**
 * @typedef {import('../mcp-servers').ClientServer} ClientServer
 * @typedef {import('../integrations/mcp').McpToolLink} McpToolLink
 * @typedef {import('../../../../../index').aiguard.McpServer} McpServer
 * @typedef {{ messages: Array<object>, mcpServers?: McpServer[] }} Evaluation The messages of one
 *   evaluation, with the MCP servers that their tool calls reference.
 * @typedef {object} ResponsesRequest What the evaluations of a `responses.create` call read from its request.
 * @property {Array<object>} messages The input messages.
 * @property {EvaluationServers} [servers] The servers of the input MCP tool calls, when MCP is enabled.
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
 * The MCP servers that the tool calls of one evaluation reference: the servers that OpenAI runs for
 * a Responses API call, from the mcp tools of the request, and the client-managed servers of the
 * function tools that the request links to listed MCP tools. Each mcp_call item references its
 * server by label.
 */
class EvaluationServers {
  /** @type {Map<string, ClientServer>|undefined} */
  #serversByLabel
  #link
  #requestServers = new RequestServers()
  /**
   * @type {Array<['hosted', string, string]|['client', string]>} Each reference, in order: the
   *   server label and the tool name of an MCP tool call, or the function name of a linked tool call.
   */
  #references = []

  /**
   * @param {Map<string, ClientServer>} [serversByLabel] The hosted servers of the request, by label,
   *   undefined for an API without hosted servers.
   * @param {McpToolLink} [link] The listed MCP tools that the function tools of the request link to.
   */
  constructor (serversByLabel, link) {
    this.#serversByLabel = serversByLabel
    this.#link = link
  }

  /**
   * Returns the ID of the server of an MCP tool call, and adds the server and the tool to the request.
   *
   * @param {string} label The server label of the call.
   * @param {string} name The tool name of the call.
   * @returns {string|undefined} undefined when the label is not a name.
   */
  referenceHosted (label, name) {
    this.#references.push(['hosted', label, name])

    // A continuation that does not resend the tools identifies the server by its label alone.
    const server = this.#serversByLabel?.get(label) ?? createProviderServer(label)
    if (!server) return
    // OpenAI exposes hosted MCP tools to the model under their original name.
    return this.#requestServers.reference(server, name, name)
  }

  /**
   * Returns a copy of a function tool call with the reference of its client-managed server.
   *
   * @param {{ function: { name: string } }} toolCall
   * @returns {object|undefined} undefined when the request links no listed MCP tool to the function.
   */
  referenceClient (toolCall) {
    const serverId = this.#referenceClientServer(toolCall.function.name)
    if (serverId === undefined) return

    return { ...toolCall, mcp: { server_id: serverId } }
  }

  /**
   * @param {string} name The function name of the tool call.
   * @returns {string|undefined} undefined when the request links no listed MCP tool to the function.
   */
  #referenceClientServer (name) {
    const listed = this.#link?.get(name)
    if (!listed) return

    this.#references.push(['client', name])
    return this.#requestServers.reference(listed.server, name, listed.originalName)
  }

  /**
   * Returns servers that have referenced the same tool calls, so that the next calls of another
   * evaluation get the IDs that follow.
   *
   * @param {Map<string, ClientServer>} [serversByLabel] The hosted servers to use instead of these.
   * @returns {EvaluationServers}
   */
  fork (serversByLabel = this.#serversByLabel) {
    const servers = new EvaluationServers(serversByLabel, this.#link)
    for (const reference of this.#references) {
      if (reference[0] === 'hosted') {
        servers.referenceHosted(reference[1], reference[2])
      } else {
        servers.#referenceClientServer(reference[1])
      }
    }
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
 * Selects Chat Completions custom tool calls (`type: 'custom'` with a `custom` payload, or
 * untyped entries carrying only `custom`).
 *
 * @param {unknown} toolCall
 * @returns {toolCall is { id?: string, custom: { name?: string, input?: unknown } }}
 */
function isChatCompletionsCustomCall (toolCall) {
  if (toolCall === null || typeof toolCall !== 'object') return false
  const candidate = /** @type {{ type?: unknown, function?: unknown, custom?: unknown }} */ (toolCall)
  const isCustomType = candidate.type === 'custom' ||
    (candidate.type === undefined && candidate.function === undefined)
  return isCustomType && candidate.custom !== null && typeof candidate.custom === 'object'
}

/**
 * Normalizes custom tool calls in a chat-completions `tool_calls` array to AI Guard's tool-call
 * shape without mutating the caller's array or entries.
 *
 * @param {Array<object>} toolCalls
 * @returns {Array<object>}
 */
function normalizeChatToolCalls (toolCalls) {
  let normalized
  for (let i = 0; i < toolCalls.length; i++) {
    const toolCall = toolCalls[i]
    if (!isChatCompletionsCustomCall(toolCall)) continue

    normalized ??= [...toolCalls]
    normalized[i] = {
      id: toolCall.id,
      function: {
        name: toolCall.custom.name,
        arguments: stringifyOrEmpty(toolCall.custom.input),
      },
    }
  }
  return normalized ?? toolCalls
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

  if (message.function_call) {
    const { function_call: functionCall, ...normalized } = message
    const name = functionCall.name
    normalized.tool_calls = Array.isArray(normalized.tool_calls)
      ? normalizeChatToolCalls(normalized.tool_calls)
      : [{
          id: message.tool_call_id ?? name,
          function: {
            name,
            arguments: stringifyOrEmpty(functionCall.arguments),
          },
        }]
    return normalized
  }

  if (!Array.isArray(message.tool_calls)) return message

  const toolCalls = normalizeChatToolCalls(message.tool_calls)
  return toolCalls === message.tool_calls ? message : { ...message, tool_calls: toolCalls }
}

/**
 * Selects the chat completions tool calls of function tools. Some compatible providers, and history
 * that an application builds, leave out the type of a function tool call.
 *
 * @param {{ type?: unknown, function?: unknown }} toolCall
 */
function isChatCompletionsFunctionCall (toolCall) {
  const isFunctionType = toolCall.type === undefined || toolCall.type === 'function'
  return isFunctionType && toolCall.function !== null && typeof toolCall.function === 'object'
}

/**
 * Returns the messages with the reference of its client-managed server on each function tool call
 * of a linked tool. It copies the changed messages and tool calls, and keeps the objects of the
 * application unchanged.
 *
 * @param {Array<object>} messages Normalized chat-completions messages.
 * @param {EvaluationServers} servers
 * @returns {Array<object>} The same array when no tool call changes.
 */
function referenceChatMessages (messages, servers) {
  let referenced
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const toolCalls = message.tool_calls
    if (!Array.isArray(toolCalls)) continue

    let referencedCalls
    for (let j = 0; j < toolCalls.length; j++) {
      const toolCall = toolCalls[j]
      if (toolCall === null || typeof toolCall !== 'object') continue

      let copy = isChatCompletionsFunctionCall(toolCall) ? servers.referenceClient(toolCall) : undefined
      if (!copy && Object.hasOwn(toolCall, 'mcp')) {
        // An mcp reference that the request did not make, for example in replayed history, can
        // reference another server of this evaluation. The copy goes without it.
        const { mcp, ...unreferenced } = toolCall
        copy = unreferenced
      }
      if (!copy) continue

      referencedCalls ??= [...toolCalls]
      referencedCalls[j] = copy
    }
    if (!referencedCalls) continue

    referenced ??= [...messages]
    referenced[i] = { ...message, tool_calls: referencedCalls }
  }
  return referenced ?? messages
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
 * Builds the evaluation of the input of a `chat.completions.create` call.
 *
 * @param {Array<object>} messages The input messages, see getChatCompletionsInputMessages.
 * @param {McpToolLink} [link] The listed MCP tools that the function tools of the request link to.
 * @returns {Evaluation}
 */
function getChatCompletionsInputEvaluation (messages, link) {
  if (!link) return { messages }

  const servers = new EvaluationServers(undefined, link)
  return createEvaluation(referenceChatMessages(messages, servers), servers)
}

/**
 * Builds one evaluation for each choice of a `chat.completions.create` response: the input, then
 * the message of the choice.
 *
 * @param {Array<object>} input The input messages, see getChatCompletionsInputMessages.
 * @param {object} body The parsed response body.
 * @param {McpToolLink} [link] The listed MCP tools that the function tools of the request link to.
 * @returns {Evaluation[]}
 */
function getChatCompletionsOutputEvaluations (input, body, link) {
  return createChatCompletionsOutputEvaluations(input, getChatCompletionsOutputMessages(body), link)
}

/**
 * Builds one evaluation for each choice of a streamed `chat.completions.create` response.
 *
 * @param {Array<object>} input The input messages, see getChatCompletionsInputMessages.
 * @param {Array<object>} chunks
 * @param {McpToolLink} [link] The listed MCP tools that the function tools of the request link to.
 * @returns {Evaluation[]}
 */
function getStreamedChatCompletionsOutputEvaluations (input, chunks, link) {
  return createChatCompletionsOutputEvaluations(input, getStreamedChatCompletionsOutputMessages(chunks), link)
}

/**
 * @param {Array<object>} input
 * @param {Array<object>} outputMessages One output message for each choice.
 * @param {McpToolLink} [link]
 * @returns {Evaluation[]}
 */
function createChatCompletionsOutputEvaluations (input, outputMessages, link) {
  return outputMessages.map(message => {
    if (!link) return { messages: [...input, message] }

    const servers = new EvaluationServers(undefined, link)
    // The input first, so that the servers are numbered in the order of the conversation.
    const referencedInput = referenceChatMessages(input, servers)
    const output = referenceChatMessages([message], servers)
    return createEvaluation([...referencedInput, ...output], servers)
  })
}

/**
 * Converts OpenAI Responses API input/output items to OpenAI chat-style messages.
 *
 * @param {string|Array<object>|undefined} items
 * @param {string} defaultRole
 * @param {EvaluationServers} [servers] The servers that MCP tool calls reference, when MCP is enabled.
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
 * @param {EvaluationServers} [servers] The servers that MCP tool calls reference, when MCP is enabled.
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
 * @param {EvaluationServers} [servers] The servers that MCP tool calls reference, when MCP is enabled.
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
        if (!toolCallDelta || typeof toolCallDelta !== 'object') continue
        const toolCalls = message.tool_calls ??= []
        const toolCall = toolCalls[toolCallDelta.index ?? 0] ??= {}
        toolCall.id ??= toolCallDelta.id
        toolCall.type ??= toolCallDelta.type
        if (toolCallDelta.function) {
          const fn = toolCall.function ??= {}
          fn.name ??= toolCallDelta.function.name
          if (typeof toolCallDelta.function.arguments === 'string') {
            fn.arguments = (fn.arguments ?? '') + toolCallDelta.function.arguments
          }
        }
        if (toolCallDelta.custom) {
          const custom = toolCall.custom ??= {}
          if (typeof toolCallDelta.custom.name === 'string' && toolCallDelta.custom.name) {
            custom.name ??= toolCallDelta.custom.name
          }
          if (typeof toolCallDelta.custom.input === 'string') {
            custom.input = (custom.input ?? '') + toolCallDelta.custom.input
          }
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
 * @param {McpToolLink} [link] The listed MCP tools that the function tools of the request link to.
 * @returns {ResponsesRequest}
 */
function captureResponsesRequest (request, mcpEnabled, link) {
  const servers = mcpEnabled ? new EvaluationServers(collectHostedServers(request?.tools), link) : undefined
  const messages = getResponsesInputMessages(request, servers) ?? []
  return { messages, servers }
}

/**
 * Builds the evaluation of the input of a `responses.create` call.
 *
 * @param {ResponsesRequest} request
 * @returns {Evaluation|undefined} undefined when the request has no input message.
 */
function getResponsesInputEvaluation ({ messages, servers }) {
  return messages.length ? createEvaluation(messages, servers) : undefined
}

/**
 * Builds the evaluation of a `responses.create` response: the input, then the output.
 *
 * @param {ResponsesRequest} request
 * @param {object|undefined} response The parsed response body.
 * @returns {Evaluation|undefined} undefined when the response has no output message.
 */
function getResponsesOutputEvaluation ({ messages, servers }, response) {
  // The input calls first, so that the servers are numbered in the order of the conversation.
  const outputServers = servers?.fork()
  const output = getResponsesOutputMessages(response, outputServers)
  return output.length ? createEvaluation([...messages, ...output], outputServers) : undefined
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
 * @param {EvaluationServers|undefined} servers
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
 * @returns {string|Array<{type: string, text?: string, image_url?: {url: string}}>|void}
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
 * @param {EvaluationServers} [servers]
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
 * @param {EvaluationServers} [servers]
 * @returns {object|Array<object>}
 */
function openAIResponseToolCallToMessages (item, servers) {
  const toolCallId = item.call_id ?? item.id ?? item.name ?? item.type
  let toolCall = {
    id: toolCallId,
    function: {
      name: item.name ?? item.server_label ?? item.type,
      arguments: stringifyOrEmpty(item.arguments ?? item.input ?? item.action),
    },
  }
  if (servers && item.type === 'mcp_call') {
    const serverId = servers.referenceHosted(item.server_label, item.name)
    if (serverId) toolCall.mcp = { server_id: serverId }
  } else if (servers && item.type === 'function_call') {
    toolCall = servers.referenceClient(toolCall) ?? toolCall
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
  const content = openAIResponseContentToMessageContent(
    /** @type {Parameters<typeof openAIResponseContentToMessageContent>[0]} */ (output)
  )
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

  /** @type {Array<{type: string, text?: string, image_url?: {url: string}}>} */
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
 * @returns {{type: 'image_url', image_url: {url: string}}|void}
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
  getChatCompletionsInputEvaluation,
  getChatCompletionsInputMessages,
  getChatCompletionsOutputEvaluations,
  getChatCompletionsOutputMessages,
  convertOpenAIResponseItemsToMessages,
  convertOpenAIResponsePromptToMessages,
  captureResponsesRequest,
  getResponsesInputEvaluation,
  getResponsesInputMessages,
  getResponsesOutputEvaluation,
  getResponsesOutputMessages,
  getStreamedChatCompletionsOutputEvaluations,
  getStreamedChatCompletionsOutputMessages,
  getStreamedResponsesOutputEvaluation,
  openAIResponseContentToMessageContent,
}
