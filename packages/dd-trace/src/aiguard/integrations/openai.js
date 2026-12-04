'use strict'

const { channel } = require('dc-polyfill')

const log = require('../../log')
const { linkMcpTools } = require('../mcp')
const {
  captureResponsesRequest,
  getChatCompletionsInputEvaluation,
  getChatCompletionsInputMessages,
  getChatCompletionsOutputEvaluations,
  getResponsesInputEvaluation,
  getResponsesOutputEvaluation,
  getStreamedChatCompletionsOutputEvaluations,
  getStreamedResponsesOutputEvaluation,
} = require('../messages/openai')
const { decode } = require('../messages/utils')
const { SOURCE_AUTO } = require('../tags')
const { evaluate } = require('./evaluate')
const { interceptStream } = require('./stream')

const chatCompletionsInterceptChannel = channel('dd-trace:openai:chat.completions:intercept')
const responsesInterceptChannel = channel('dd-trace:openai:responses:intercept')

const utf8Decoder = new TextDecoder()

let isEnabled = false
let aiguard
let opts
let analyzeStreamResponses
let mcpEnabled

/**
 * Subscribes AI Guard to the OpenAI interception channels.
 *
 * @param {object} aiguardInstance
 * @param {boolean} block
 * @param {boolean} analyzeStreams
 * @param {boolean} [mcp] Whether to identify the MCP servers of MCP tool calls, and to link function
 *   tools to the MCP tools that a client listed.
 */
function enable (aiguardInstance, block, analyzeStreams, mcp) {
  if (isEnabled) return

  aiguard = aiguardInstance
  opts = { block, source: SOURCE_AUTO, integration: 'openai' }
  analyzeStreamResponses = analyzeStreams
  mcpEnabled = mcp

  chatCompletionsInterceptChannel.subscribe(onChatCompletions)
  responsesInterceptChannel.subscribe(onResponses)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  chatCompletionsInterceptChannel.unsubscribe(onChatCompletions)
  responsesInterceptChannel.unsubscribe(onResponses)

  aiguard = undefined
  opts = undefined
  analyzeStreamResponses = undefined
  mcpEnabled = undefined
  isEnabled = false
}

/**
 * Returns the request body that the OpenAI SDK sends: a body in the request options replaces the
 * first argument, and the SDK sends a string or binary body as it is.
 *
 * @param {Array<object>} args The arguments of the SDK method.
 * @returns {object|undefined} undefined when the body is not JSON.
 */
function getEffectiveRequest ([params, options]) {
  const body = options?.body ?? params
  const isBinary = ArrayBuffer.isView(body) || body instanceof ArrayBuffer
  if (typeof body !== 'string' && !isBinary) return body

  try {
    // TextDecoder reads any byte view; its type lists the typed arrays one by one.
    return JSON.parse(isBinary ? utf8Decoder.decode(/** @type {Uint8Array} */ (body)) : body)
  } catch (error) {
    log.debug('AIGuard: unable to parse the OpenAI request body: %s', error.message)
  }
}

/**
 * @param {{ type?: unknown, function?: { name?: unknown, parameters?: unknown } }} tool
 */
function getChatCompletionsFunction (tool) {
  return tool.type === 'function' ? tool.function : undefined
}

/**
 * @param {{ type?: unknown, name?: unknown, parameters?: unknown }} tool
 */
function getResponsesFunction (tool) {
  return tool.type === 'function' ? tool : undefined
}

/**
 * Returns the MCP tools that a client listed and that the function tools of a request use.
 *
 * @param {object} ctx
 * @param {object|undefined} request The request body that the SDK sends, undefined when unknown.
 * @param {(tool: object) => { name?: unknown, parameters?: unknown }|undefined} getFunction
 * @returns {import('../mcp').McpToolLink|undefined}
 */
function getMcpLink (ctx, request, getFunction) {
  return mcpEnabled ? linkMcpTools(request?.tools, getFunction, ctx) : undefined
}

/**
 * Runs one evaluation for each conversation, with the MCP data of each one.
 *
 * @param {object} ctx
 * @param {import('../messages/openai').Evaluation[]} evaluations
 * @returns {Promise<void>|undefined}
 */
function evaluateEach (ctx, evaluations) {
  return evaluate(ctx, aiguard, evaluations.map(({ messages }) => messages), opts, evaluations)
}

function onChatCompletions (ctx) {
  const request = getEffectiveRequest(ctx.arguments)
  const inputMessages = getChatCompletionsInputMessages(request)
  if (!inputMessages) return

  const link = getMcpLink(ctx, request, getChatCompletionsFunction)
  const input = getChatCompletionsInputEvaluation(inputMessages, link)

  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluateEach(ctx, [input])
    return inputEvaluation
  }

  const isStream = ctx.arguments[0].stream
  if (isStream && !analyzeStreamResponses) return

  let outputEvaluation
  ctx.onResult = body => {
    if (!isEnabled) return body

    if (isStream) {
      outputEvaluation ??= interceptStream(body, chunks => {
        if (!isEnabled) return
        const outputs = decode(
          () => getStreamedChatCompletionsOutputEvaluations(inputMessages, chunks, link),
          null,
          'AIGuard: unable to decode the streamed OpenAI response: %s'
        )
        if (!outputs?.length) return
        return evaluateEach(ctx, outputs)
      })
      return outputEvaluation
    }

    const outputs = decode(
      () => getChatCompletionsOutputEvaluations(inputMessages, body, link),
      null,
      'AIGuard: unable to decode OpenAI response body: %s'
    )
    if (!outputs?.length) return body

    outputEvaluation ??= evaluateEach(ctx, outputs)
    return outputEvaluation.then(() => body)
  }
}

function onResponses (ctx) {
  const effectiveRequest = getEffectiveRequest(ctx.arguments)
  const link = getMcpLink(ctx, effectiveRequest, getResponsesFunction)
  const request = captureResponsesRequest(effectiveRequest, mcpEnabled, link)

  const input = getResponsesInputEvaluation(request)
  if (!input) return

  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluateEach(ctx, [input])
    return inputEvaluation
  }

  // The SDK reads the stream flag from the first argument, whatever body the options send.
  const isStream = ctx.arguments[0].stream
  if (isStream && !analyzeStreamResponses) return

  let outputEvaluation
  ctx.onResult = body => {
    if (!isEnabled) return body

    if (isStream) {
      outputEvaluation ??= interceptStream(body, chunks => {
        if (!isEnabled) return
        const output = decode(
          () => getStreamedResponsesOutputEvaluation(request, chunks),
          null,
          'AIGuard: unable to decode the streamed OpenAI response: %s'
        )
        if (!output) return
        return evaluateEach(ctx, [output])
      })
      return outputEvaluation
    }

    const output = decode(
      () => getResponsesOutputEvaluation(request, body),
      null,
      'AIGuard: unable to decode OpenAI response body: %s'
    )
    if (!output) return body

    outputEvaluation ??= evaluateEach(ctx, [output])
    return outputEvaluation.then(() => body)
  }
}

module.exports = { enable, disable }
