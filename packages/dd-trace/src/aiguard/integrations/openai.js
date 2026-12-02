'use strict'

const { channel } = require('dc-polyfill')

const {
  HostedServers,
  getChatCompletionsInputMessages,
  getChatCompletionsOutputMessages,
  getResponsesInputMessages,
  getResponsesOutputMessages,
  getStreamedChatCompletionsOutputMessages,
  getStreamedResponsesOutputMessages,
  isHostedMcpTool,
} = require('../messages/openai')
const { decode } = require('../messages/utils')
const { SOURCE_AUTO } = require('../tags')
const { evaluate } = require('./evaluate')
const { interceptStream } = require('./stream')

const chatCompletionsInterceptChannel = channel('dd-trace:openai:chat.completions:intercept')
const responsesInterceptChannel = channel('dd-trace:openai:responses:intercept')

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
 * @param {boolean} mcp Whether to identify the MCP servers of MCP tool calls.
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

function onChatCompletions (ctx) {
  const inputMessages = getChatCompletionsInputMessages(ctx.arguments?.[0])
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

/**
 * Returns the servers and the input messages of the evaluation of a response. A request without
 * tools, as with a saved prompt, takes its hosted MCP servers from the tools that the response echoes.
 *
 * @param {object} request
 * @param {Array<object>} inputMessages
 * @param {HostedServers|undefined} servers The servers of the input evaluation.
 * @param {{ tools?: Array<object> }|undefined} response
 * @returns {{ outputServers: HostedServers|undefined, history: Array<object> }}
 */
function getResponseContext (request, inputMessages, servers, response) {
  const tools = response?.tools
  if (!servers || Array.isArray(request.tools) || !Array.isArray(tools) || !tools.some(isHostedMcpTool)) {
    return { outputServers: servers, history: inputMessages }
  }

  const outputServers = new HostedServers(tools)
  // The input servers had no tools to read, so the input is converted again with the servers that the
  // response echoes.
  return { outputServers, history: getResponsesInputMessages(request, outputServers) }
}

function onResponses (ctx) {
  const request = ctx.arguments?.[0]
  const servers = mcpEnabled ? new HostedServers(request?.tools) : undefined
  const inputMessages = getResponsesInputMessages(request, servers)
  if (!inputMessages?.length) return

  // A copy, because the output conversion can add tools to the same entries.
  const inputOpts = getEvaluateOptions(structuredClone(servers?.list()))

  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluate(ctx, aiguard, [inputMessages], inputOpts)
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
        const { outputServers, history } = getResponseContext(request, inputMessages, servers, chunks.at(-1)?.response)
        const outputMessages = decode(
          () => getStreamedResponsesOutputMessages(chunks, outputServers),
          null,
          'AIGuard: unable to decode the streamed OpenAI response: %s'
        )
        if (!outputMessages?.length) return
        return evaluate(ctx, aiguard, [[...history, ...outputMessages]], getEvaluateOptions(outputServers?.list()))
      })
      return outputEvaluation
    }

    const { outputServers, history } = getResponseContext(request, inputMessages, servers, body)
    const outputMessages = decode(
      () => getResponsesOutputMessages(body, outputServers),
      null,
      'AIGuard: unable to decode OpenAI response body: %s'
    )
    if (!outputMessages?.length) return body

    const conversation = [...history, ...outputMessages]
    outputEvaluation ??= evaluate(ctx, aiguard, [conversation], getEvaluateOptions(outputServers?.list()))
    return outputEvaluation.then(() => body)
  }
}

module.exports = { enable, disable }
