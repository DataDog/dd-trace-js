'use strict'

const { channel } = require('dc-polyfill')

const { linkMcpTools } = require('../mcp-servers')
const {
  getMessagesInputMessages,
  getMessagesOutputMessages,
  getStreamedMessagesOutputMessages,
} = require('../messages/anthropic')
const { getChatEvaluation } = require('../messages/openai')
const { decode } = require('../messages/utils')
const { SOURCE_AUTO } = require('../tags')
const { evaluate } = require('./evaluate')
const { interceptStream } = require('./stream')

const messagesPrepareChannel = channel('dd-trace:anthropic:messages:prepare')
const messagesInterceptChannel = channel('dd-trace:anthropic:messages:intercept')

let isEnabled = false
let aiguard
let opts
let analyzeStreamResponses
let mcpEnabled

/**
 * Subscribes AI Guard to the Anthropic interception channels.
 *
 * @param {object} aiguardInstance
 * @param {boolean} block
 * @param {boolean} analyzeStreams
 * @param {boolean} [mcp] Whether to link the custom tools of a request to the MCP tools that a client listed.
 */
function enable (aiguardInstance, block, analyzeStreams, mcp) {
  if (isEnabled) return

  aiguard = aiguardInstance
  opts = { block, source: SOURCE_AUTO, integration: 'anthropic' }
  analyzeStreamResponses = analyzeStreams
  mcpEnabled = mcp

  messagesPrepareChannel.subscribe(onMessagesPrepare)
  messagesInterceptChannel.subscribe(onMessagesIntercept)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  messagesPrepareChannel.unsubscribe(onMessagesPrepare)
  messagesInterceptChannel.unsubscribe(onMessagesIntercept)

  aiguard = undefined
  opts = undefined
  analyzeStreamResponses = undefined
  mcpEnabled = undefined
  isEnabled = false
}

/**
 * @param {{ type?: unknown, name?: unknown, input_schema?: unknown }} tool
 */
function getCustomToolFunction (tool) {
  // A custom tool has no type, a null type or the custom type. Server tools and MCP toolsets have other types.
  if ((tool.type ?? 'custom') === 'custom') return { name: tool.name, parameters: tool.input_schema }
}

/**
 * Runs the evaluation of one conversation, with the MCP servers of its linked tool calls.
 *
 * @param {object} ctx
 * @param {Array<object>} messages
 * @param {import('../mcp-servers').McpToolLink} [link]
 * @returns {Promise<void>|undefined}
 */
function evaluateConversation (ctx, messages, link) {
  const evaluation = getChatEvaluation(messages, link)
  return evaluate(ctx, aiguard, [evaluation.messages], opts, [evaluation])
}

/**
 * Replaces the outgoing options with a JSON snapshot of the evaluated fields, so AI Guard judges
 * exactly what the SDK serializes and sends, immune to later caller mutation.
 *
 * @param {{ arguments: Array<unknown> }} ctx
 */
function onMessagesPrepare (ctx) {
  const options = /** @type {{ messages?: unknown, system?: unknown }|undefined} */ (ctx.arguments[0])
  if (!options || typeof options !== 'object') return

  const evaluated = { messages: options.messages }
  if (options.system !== undefined) evaluated.system = options.system

  try {
    // eslint-disable-next-line unicorn/prefer-structured-clone
    ctx.arguments[0] = { ...options, ...JSON.parse(JSON.stringify(evaluated)) }
  } catch {
    // Unserializable input — judge the caller's options as they are.
  }
}

function onMessagesIntercept (ctx) {
  const inputMessages = getMessagesInputMessages(ctx.arguments?.[0])
  if (!inputMessages?.length) return

  const link = mcpEnabled ? linkMcpTools(ctx.arguments[0].tools, getCustomToolFunction) : undefined

  // `parse` and `asResponse` are both wrapped, and either may run more than once per call.
  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluateConversation(ctx, inputMessages, link)
    return inputEvaluation
  }

  const isStream = ctx.arguments[0].stream
  if (isStream && !analyzeStreamResponses) return

  // One model call has one output however many readers observe it: `parse`, `json()`, `text()`
  // and every `clone()` of the raw response share this callback.
  let outputEvaluation
  ctx.onResult = body => {
    if (!isEnabled) return body

    if (isStream) {
      outputEvaluation ??= interceptStream(body, chunks => {
        if (!isEnabled) return
        const outputMessages = decode(
          () => getStreamedMessagesOutputMessages(chunks),
          null,
          'AIGuard: unable to decode the streamed Anthropic response: %s'
        )
        if (!outputMessages?.length) return
        return evaluateConversation(ctx, [...inputMessages, ...outputMessages], link)
      })
      return outputEvaluation
    }

    const outputMessages = decode(
      () => getMessagesOutputMessages(body),
      null,
      'AIGuard: unable to decode Anthropic response body: %s'
    )
    if (!outputMessages?.length) return body

    outputEvaluation ??= evaluateConversation(ctx, [...inputMessages, ...outputMessages], link)
    return outputEvaluation.then(() => body)
  }
}

module.exports = { enable, disable }
