'use strict'

/**
 * @typedef {Record<string, unknown>} JsonObject
 *
 * @typedef {{ index: number, function: { name?: string, arguments?: string } }} ToolCall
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
 * Combines streamed chunks into a single response body. The first chunk of each choice index is copied through
 * copyChoice, and later chunks of that index are merged into the copy by onChoice. Copying keeps the chunks the
 * application reads unchanged, as it may hold on to them (for example through tee()).
 *
 * @param {StreamChunk[]} chunks
 * @param {(choice: StreamChoice) => StreamChoice} copyChoice
 * @param {(newChoice: StreamChoice, existingChoice: StreamChoice) => void} onChoice
 * @returns {StreamResponseBody}
 */
function constructResponseFromStreamedChunks (chunks, copyChoice, onChoice) {
  /** @type {Map<number, StreamChoice>} */
  const choices = new Map()
  let body

  for (const chunk of chunks) {
    // The SDK passes through provider records that have no choices.
    if (!Array.isArray(chunk.choices)) continue

    body ??= { ...chunk }
    body.usage = chunk.usage

    for (const choice of chunk.choices) {
      const oldChoice = choices.get(choice.index)

      if (!oldChoice) {
        choices.set(choice.index, copyChoice(choice))
        continue
      }

      oldChoice.finish_reason ||= choice.finish_reason

      onChoice(choice, oldChoice)
    }
  }

  // A Map, as the provider controls the indexes: a huge index would make a sparse array slow to walk.
  return { ...body, choices: [...choices.values()].sort((a, b) => a.index - b.index) }
}

/**
 * Constructs the entire response from a stream of OpenAI completion chunks,
 * mainly combining the text choices of each chunk into a single string per choice.
 * @param {StreamChunk[]} chunks
 * @returns {StreamResponseBody}
 */
function constructCompletionResponseFromStreamedChunks (chunks) {
  return constructResponseFromStreamedChunks(chunks, choice => ({ ...choice }), (choice, oldChoice) => {
    if (choice.text) {
      oldChoice.text = (oldChoice.text ?? '') + choice.text
    }
  })
}

/**
 * Constructs the entire response from a stream of OpenAI chat completion chunks,
 * mainly combining the content and tool call arguments of each chunk per choice.
 * @param {StreamChunk[]} chunks
 * @returns {StreamResponseBody}
 */
function constructChatCompletionResponseFromStreamedChunks (chunks) {
  // Tool calls of each choice by their index, so that merging stays linear in the number of fragments.
  /** @type {Map<StreamChoice, Map<number, ToolCall>>} */
  const toolCallsByChoice = new Map()

  return constructResponseFromStreamedChunks(chunks, copyChatChoice, (choice, oldChoice) => {
    const delta = choice.delta
    if (!delta) return

    if (delta.content) {
      oldChoice.delta.content = (oldChoice.delta.content ?? '') + delta.content
    }

    if (!delta.tool_calls) return

    const toolCalls = oldChoice.delta.tool_calls ??= []
    let toolCallsByIndex = toolCallsByChoice.get(oldChoice)
    if (!toolCallsByIndex) {
      toolCallsByIndex = new Map(toolCalls.map(tool => [tool.index, tool]))
      toolCallsByChoice.set(oldChoice, toolCallsByIndex)
    }

    for (const tool of delta.tool_calls) {
      const oldTool = toolCallsByIndex.get(tool.index)
      if (!oldTool) {
        const copy = copyToolCall(tool)
        toolCalls.push(copy)
        toolCallsByIndex.set(tool.index, copy)
      } else if (tool.function?.arguments) {
        oldTool.function.arguments = (oldTool.function.arguments ?? '') + tool.function.arguments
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
