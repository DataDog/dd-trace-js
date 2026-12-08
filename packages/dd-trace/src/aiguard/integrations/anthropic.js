'use strict'

const { channel } = require('dc-polyfill')

const {
  getMessagesInputMessages,
  getMessagesOutputMessages,
  getStreamedMessagesOutputMessages,
} = require('../messages/anthropic')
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

/**
 * Subscribes AI Guard to the Anthropic interception channels.
 *
 * @param {object} aiguardInstance
 * @param {boolean} block
 * @param {boolean} analyzeStreams
 */
function enable (aiguardInstance, block, analyzeStreams) {
  if (isEnabled) return

  aiguard = aiguardInstance
  opts = { block, source: SOURCE_AUTO, integration: 'anthropic' }
  analyzeStreamResponses = analyzeStreams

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
  isEnabled = false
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

  // `parse` and `asResponse` are both wrapped, and either may run more than once per call.
  let inputEvaluation
  ctx.beforeResult = () => {
    if (!isEnabled) return
    inputEvaluation ??= evaluate(ctx, aiguard, [inputMessages], opts)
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
        return evaluate(ctx, aiguard, [[...inputMessages, ...outputMessages]], opts)
      })
      return outputEvaluation
    }

    const outputMessages = decode(
      () => getMessagesOutputMessages(body),
      null,
      'AIGuard: unable to decode Anthropic response body: %s'
    )
    if (!outputMessages?.length) return body

    outputEvaluation ??= evaluate(ctx, aiguard, [[...inputMessages, ...outputMessages]], opts)
    return outputEvaluation.then(() => body)
  }
}

module.exports = { enable, disable }
