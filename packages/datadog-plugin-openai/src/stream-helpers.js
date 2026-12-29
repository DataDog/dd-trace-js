'use strict'

/**
 * @typedef {Record<string, unknown>} JsonObject
 *
 * @typedef {{ index?: number, function: { name?: string, arguments?: string } }} ToolCall
 * @typedef {{ content?: string, tool_calls?: ToolCall[] }} ChatDelta
 *
 * @typedef {{
 *   index: number,
 *   finish_reason?: string | null,
 *   text?: string,
 *   delta?: ChatDelta
 * }} StreamChoice
 *
 * @typedef {JsonObject & { choices: StreamChoice[], usage?: unknown }} StreamChunk
 * @typedef {JsonObject & { choices: StreamChoice[], usage?: unknown }} StreamResponseBody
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
 * Common function for combining chunks into a single response body.
 * The first chunk of each choice index is copied through copyChoice, as the application may still hold the original.
 * Later chunks of that index are handed off to onChoice, which merges them into the copy.
 *
 * @param {StreamChunk[]} chunks
 * @param {(choice: StreamChoice) => StreamChoice} copyChoice
 * @param {(newChoice: StreamChoice, existingChoice: StreamChoice) => void} onChoice
 * @returns {StreamResponseBody | undefined}
 */
function constructResponseFromStreamedChunks (chunks, copyChoice, onChoice) {
  let body
  // The provider controls the indexes. A huge one would make a sparse array slow to walk.
  /** @type {Map<number, StreamChoice>} */
  const choices = new Map()

  for (const chunk of chunks) {
    // The SDK passes through provider records that are not completion chunks.
    if (!Array.isArray(chunk.choices)) continue

    body ??= { ...chunk }
    body.usage = chunk.usage
    for (const choice of chunk.choices) {
      const oldChoice = choices.get(choice.index)

      if (!oldChoice) {
        choices.set(choice.index, copyChoice(choice))
        continue
      }

      if (!oldChoice.finish_reason) {
        oldChoice.finish_reason = choice.finish_reason
      }

      onChoice(choice, oldChoice)
    }
  }

  if (!body) return

  body.choices = [...choices.values()].sort((a, b) => a.index - b.index)
  return body
}

/**
 * Constructs the entire response from a stream of OpenAI completion chunks,
 * mainly combining the text choices of each chunk into a single string per choice.
 * @param {StreamChunk[]} chunks
 * @returns {StreamResponseBody | undefined}
 */
function constructCompletionResponseFromStreamedChunks (chunks) {
  return constructResponseFromStreamedChunks(chunks, choice => ({ ...choice }), (choice, oldChoice) => {
    const text = choice.text
    if (text) {
      if (oldChoice.text) {
        oldChoice.text += text
      } else {
        oldChoice.text = text
      }
    }
  })
}

/**
 * Constructs the entire response from a stream of OpenAI chat completion chunks,
 * mainly combining the text choices of each chunk into a single string per choice.
 * @param {StreamChunk[]} chunks
 * @returns {StreamResponseBody | undefined}
 */
function constructChatCompletionResponseFromStreamedChunks (chunks) {
  /** @type {Map<StreamChoice, Map<number, ToolCall>>} */
  const toolCallsByChoice = new Map()

  return constructResponseFromStreamedChunks(chunks, copyChatChoice, (choice, oldChoice) => {
    const delta = choice.delta
    if (!delta) return

    const content = delta.content
    if (content) {
      if (oldChoice.delta.content) {
        oldChoice.delta.content += content
      } else {
        oldChoice.delta.content = content
      }
    }

    const tools = delta.tool_calls
    if (!tools) return

    const oldTools = oldChoice.delta.tool_calls ??= []
    let toolCallsByIndex = toolCallsByChoice.get(oldChoice)
    if (!toolCallsByIndex) {
      toolCallsByIndex = new Map(oldTools.map((tool, position) => [tool.index ?? position, tool]))
      toolCallsByChoice.set(oldChoice, toolCallsByIndex)
    }

    for (const [position, newTool] of tools.entries()) {
      // Some OpenAI-compatible providers omit the index.
      const index = newTool.index ?? position
      const oldTool = toolCallsByIndex.get(index)
      if (!oldTool) {
        const tool = copyToolCall(newTool)
        oldTools.push(tool)
        toolCallsByIndex.set(index, tool)
      } else if (newTool.function?.arguments) {
        oldTool.function.arguments = (oldTool.function.arguments ?? '') + newTool.function.arguments
      }
    }
  })
}

/**
 * @param {StreamChoice} choice
 * @returns {StreamChoice}
 */
function copyChatChoice (choice) {
  const delta = { ...choice.delta }
  if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map(copyToolCall)
  return { ...choice, delta }
}

/**
 * @param {ToolCall} tool
 * @returns {ToolCall}
 */
function copyToolCall (tool) {
  return { ...tool, function: { ...tool.function } }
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
