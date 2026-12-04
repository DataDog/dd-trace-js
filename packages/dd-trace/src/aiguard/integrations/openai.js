'use strict'

const { channel } = require('dc-polyfill')

const log = require('../../log')
const {
  captureResponsesRequest,
  getChatCompletionsInputMessages,
  getChatCompletionsOutputMessages,
  getResponsesInputEvaluation,
  getResponsesOutputEvaluation,
  getStreamedChatCompletionsOutputMessages,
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
 * @param {boolean} [mcp] Whether to identify the MCP servers of MCP tool calls.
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

function onChatCompletions (ctx) {
  const inputMessages = getChatCompletionsInputMessages(getEffectiveRequest(ctx.arguments))
  if (!inputMessages?.length) return

  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluate(ctx, aiguard, [inputMessages], opts)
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
        const conversations = decode(
          () => getStreamedChatCompletionsOutputMessages(chunks)
            .map(message => [...inputMessages, message]),
          null,
          'AIGuard: unable to decode the streamed OpenAI response: %s'
        )
        if (!conversations?.length) return
        return evaluate(ctx, aiguard, conversations, opts)
      })
      return outputEvaluation
    }

    const conversations = decode(
      () => getChatCompletionsOutputMessages(body).map(message => [...inputMessages, message]),
      null,
      'AIGuard: unable to decode OpenAI response body: %s'
    )
    if (!conversations?.length) return body

    outputEvaluation ??= evaluate(ctx, aiguard, conversations, opts)
    return outputEvaluation.then(() => body)
  }
}

/**
 * Adds the MCP servers that the tool calls of an evaluation reference to the evaluation options.
 *
 * @param {import('../../../../../index').aiguard.McpServer[]|undefined} mcpServers
 */
function getEvaluateOptions (mcpServers) {
  return mcpServers ? { ...opts, mcpServers } : opts
}

function onResponses (ctx) {
  const request = captureResponsesRequest(getEffectiveRequest(ctx.arguments), mcpEnabled)

  const input = getResponsesInputEvaluation(request)
  if (!input) return

  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluate(ctx, aiguard, [input.messages], getEvaluateOptions(input.mcpServers))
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
        return evaluate(ctx, aiguard, [output.messages], getEvaluateOptions(output.mcpServers))
      })
      return outputEvaluation
    }

    const output = decode(
      () => getResponsesOutputEvaluation(request, body),
      null,
      'AIGuard: unable to decode OpenAI response body: %s'
    )
    if (!output) return body

    outputEvaluation ??= evaluate(ctx, aiguard, [output.messages], getEvaluateOptions(output.mcpServers))
    return outputEvaluation.then(() => body)
  }
}

module.exports = { enable, disable }
