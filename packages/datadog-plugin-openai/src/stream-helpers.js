'use strict'

const tokenCountFields = ['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'total_tokens']

/**
 * @typedef {Record<string, unknown>} JsonObject
 *
 * @typedef {{
 *   index?: number,
 *   id?: string,
 *   type?: string,
 *   function?: { name?: string, arguments?: string },
 *   custom?: { name?: string, input?: string }
 * }} ToolCall
 * @typedef {{ content?: string | null, tool_calls?: ToolCall[] }} ChatDelta
 *
 * @typedef {{
 *   index: number,
 *   finish_reason?: string | null,
 *   text?: string,
 *   delta?: ChatDelta
 * }} StreamChoice
 *
 * @typedef {JsonObject & { choices: StreamChoice[], usage?: unknown }} StreamChunk
 * @typedef {JsonObject & { choices: Array<StreamChoice | undefined>, usage?: unknown }} StreamResponseBody
 *
 * @typedef {JsonObject & { status?: string }} ResponsesApiResponse
 * @typedef {JsonObject & {
 *   type?: string,
 *   response?: ResponsesApiResponse,
 *   output_index?: number,
 *   item?: JsonObject,
 *   delta?: string
 * }} ResponsesApiChunk
 */

/** @type {WeakMap<ChatDelta, Map<number, ToolCall>>} */
const toolCallsByDelta = new WeakMap()

/**
 * Combines legacy OpenAI streamed chunks into a single object.
 * These legacy chunks are returned as buffers instead of individual objects.
 * @param {readonly Uint8Array[]} chunks
 * @returns {JsonObject[]}
 */
function convertBuffersToObjects (chunks) {
  return Buffer
    .concat(chunks) // combine the buffers
    .toString() // stringify
    .split(/(?=data:)/) // split on "data:"
    .map(chunk => chunk.replaceAll('\n', '').slice(6)) // remove newlines and 'data: ' from the front
    .slice(0, -1) // remove the last [DONE] message
    .map(JSON.parse) // parse all of the returned objects
}

/**
 * Builds a response from the observed choices. The first chunk for each index
 * supplies its metadata. Later chunks update the accumulated choice via onChoice.
 *
 * @param {StreamChunk[]} chunks
 * @param {(newChoice: StreamChoice, existingChoice: StreamChoice) => void} onChoice
 * @returns {StreamResponseBody|undefined}
 */
function constructResponseFromStreamedChunks (chunks, onChoice) {
  const choices = new Map()
  let body
  let emptyChunk
  let usage

  for (const chunk of chunks) {
    if (hasNumericTokenCounts(chunk?.usage)) usage = chunk.usage

    // The SDK passes through provider records that have no choices.
    if (!Array.isArray(chunk?.choices)) continue

    let hasChoice = false
    for (const choice of chunk.choices) {
      const index = choice?.index
      if (!Number.isSafeInteger(index) || index < 0) continue
      hasChoice = true

      const oldChoice = choices.get(index)

      if (!oldChoice) {
        // The application can keep chunks after reading them, including via a tee.
        const copy = { ...choice }
        if (typeof copy.text !== 'string') delete copy.text
        if (isRecord(choice.delta)) copy.delta = copyChatDelta(choice.delta)
        else delete copy.delta
        choices.set(index, copy)
        continue
      }

      if (!oldChoice.finish_reason && typeof choice.finish_reason === 'string') {
        oldChoice.finish_reason = choice.finish_reason
      }

      onChoice(choice, oldChoice)
    }

    if (hasChoice) {
      body ??= { choices: [] }
      addStreamMetadata(body, chunk)
    } else {
      emptyChunk ??= chunk
    }
  }

  if (!body && !emptyChunk && usage === undefined) return
  body ??= { choices: [] }
  if (emptyChunk) addStreamMetadata(body, emptyChunk)
  body.choices = [...choices.values()].sort((a, b) => a.index - b.index)
  body.usage = usage

  return body
}

/**
 * @param {StreamResponseBody} body
 * @param {StreamChunk} chunk
 */
function addStreamMetadata (body, chunk) {
  if (body.id === undefined && typeof chunk.id === 'string') body.id = chunk.id
  if (body.model === undefined && typeof chunk.model === 'string') body.model = chunk.model
  if (body.created === undefined && Number.isFinite(chunk.created)) body.created = chunk.created
  if (body.created_at === undefined && Number.isFinite(chunk.created_at)) body.created_at = chunk.created_at
}

/** @param {unknown} usage */
function hasNumericTokenCounts (usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false

  let hasCount = false
  for (const key of tokenCountFields) {
    const count = usage[key]
    if (count == null) continue
    if (!Number.isFinite(count)) return false
    hasCount = true
  }
  return hasCount
}

/**
 * Constructs the entire response from a stream of OpenAI completion chunks,
 * mainly combining the text choices of each chunk into a single string per choice.
 * @param {StreamChunk[]} chunks
 * @returns {StreamResponseBody|undefined}
 */
function constructCompletionResponseFromStreamedChunks (chunks) {
  return constructResponseFromStreamedChunks(chunks, (choice, oldChoice) => {
    const text = choice.text
    if (typeof text === 'string' && text) {
      oldChoice.text = (oldChoice.text ?? '') + text
    }
  })
}

/**
 * Constructs the entire response from a stream of OpenAI chat completion chunks,
 * mainly combining the text choices of each chunk into a single string per choice.
 * @param {StreamChunk[]} chunks
 * @returns {StreamResponseBody|undefined}
 */
function constructChatCompletionResponseFromStreamedChunks (chunks) {
  const body = constructResponseFromStreamedChunks(chunks, (choice, oldChoice) => {
    const delta = choice.delta
    if (!isRecord(delta)) return
    if (!oldChoice.delta) {
      oldChoice.delta = copyChatDelta(delta)
      return
    }
    const accumulatedDelta = oldChoice.delta

    const content = delta.content
    if (typeof content === 'string' && content) {
      accumulatedDelta.content = (accumulatedDelta.content ?? '') + content
    }

    if (Array.isArray(delta.tool_calls)) appendToolCalls(accumulatedDelta, delta.tool_calls)
  })

  if (body) {
    for (const choice of body.choices) {
      const delta = choice?.delta
      if (delta?.tool_calls) {
        toolCallsByDelta.delete(delta)
        delta.tool_calls.sort((left, right) => left.index - right.index)
      }
    }
  }
  return body
}

/** @param {unknown} value */
function isRecord (value) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {ChatDelta} delta */
function copyChatDelta (delta) {
  const { tool_calls: tools, ...copy } = delta
  if (copy.content !== null && typeof copy.content !== 'string') delete copy.content
  if (Array.isArray(tools)) appendToolCalls(copy, tools)
  return copy
}

/**
 * @param {ChatDelta} delta
 * @param {ToolCall[]} tools
 */
function appendToolCalls (delta, tools) {
  const calls = delta.tool_calls ??= []
  if (tools.length === 0) return

  let byIndex = toolCallsByDelta.get(delta)
  if (!byIndex) {
    byIndex = new Map()
    toolCallsByDelta.set(delta, byIndex)
  }

  for (let position = 0; position < tools.length; position++) {
    const tool = tools[position]
    if (!isRecord(tool)) continue
    const index = tool.index ?? position
    if (!Number.isSafeInteger(index) || index < 0) continue

    let accumulated = byIndex.get(index)
    const type = tool.type ?? accumulated?.type ?? (tool.custom ? 'custom' : 'function')
    if (type !== 'function' && type !== 'custom') continue
    if (accumulated?.type && accumulated.type !== type) continue
    const fragment = tool[type]
    if (!accumulated) {
      accumulated = { ...tool, index }
      delete accumulated.function
      delete accumulated.custom
      if (typeof accumulated.id !== 'string') delete accumulated.id
      if (accumulated.type !== type) delete accumulated.type
      byIndex.set(index, accumulated)
      calls.push(accumulated)
    }
    if (!accumulated.id && typeof tool.id === 'string') accumulated.id = tool.id
    if (tool.type === type) accumulated.type = type
    if (!isRecord(fragment)) continue

    const field = type === 'custom' ? 'input' : 'arguments'
    const target = accumulated[type]
    if (!target) {
      const copy = { ...fragment }
      if (typeof copy.name !== 'string') delete copy.name
      if (typeof copy[field] !== 'string') delete copy[field]
      accumulated[type] = copy
      continue
    }

    if (!target.name && typeof fragment.name === 'string') target.name = fragment.name
    if (typeof fragment[field] === 'string') target[field] = (target[field] ?? '') + fragment[field]
  }
}

/**
 * Constructs the entire response from a stream of OpenAI responses chunks.
 * The responses API uses event-based streaming with delta chunks.
 * @param {ResponsesApiChunk[]} chunks
 * @returns {ResponsesApiResponse|undefined}
 */
function constructResponseResponseFromStreamedChunks (chunks) {
  // The responses API streams events with different types:
  // - response.output_text.delta: incremental text deltas
  // - response.output_text.done: complete text for a content part
  // - response.output_item.done: complete output item with role
  // - response.done/response.incomplete/response.completed: final response with output array and usage

  // Find the last chunk with a complete response object (status: done, incomplete, or completed)
  const responseStatusSet = new Set(['done', 'incomplete', 'completed'])

  let latestResponse
  for (let i = chunks.length - 1; i >= 0; i--) {
    const chunk = chunks[i]
    if (chunk.response && responseStatusSet.has(chunk.response.status)) {
      return chunk.response
    }
    latestResponse ??= chunk.response
  }

  // A stream that ends early (e.g. aborted by the caller) never sends a final response,
  // so rebuild a partial one from the output streamed so far, as the chat helpers do.
  if (latestResponse) {
    return { ...latestResponse, output: constructPartialResponseOutput(chunks) }
  }
}

/**
 * Rebuilds the output items of a Responses API stream that ended before its final response.
 * Items are shallow-copied so the chunks handed to the application are not mutated.
 * @param {ResponsesApiChunk[]} chunks
 * @returns {JsonObject[]}
 */
function constructPartialResponseOutput (chunks) {
  const output = []

  for (const chunk of chunks) {
    const index = chunk.output_index
    if (index === undefined) continue

    const item = output[index]

    switch (chunk.type) {
      case 'response.output_item.added':
      case 'response.output_item.done':
        output[index] = { ...chunk.item }
        break
      case 'response.output_text.delta':
        if (item) {
          const text = (item.content?.[0]?.text ?? '') + (chunk.delta ?? '')
          item.content = [{ type: 'output_text', text }]
        }
        break
      case 'response.function_call_arguments.delta':
        if (item) item.arguments = (item.arguments ?? '') + (chunk.delta ?? '')
        break
    }
  }

  return output.filter(Boolean)
}

module.exports = {
  convertBuffersToObjects,
  constructCompletionResponseFromStreamedChunks,
  constructChatCompletionResponseFromStreamedChunks,
  constructResponseResponseFromStreamedChunks,
}
