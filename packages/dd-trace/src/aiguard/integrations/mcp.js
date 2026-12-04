'use strict'

const { randomUUID } = require('node:crypto')

const { channel } = require('dc-polyfill')

const log = require('../../log')
const { RequestServers, createClientServer } = require('../mcp')
const { stringifyOrEmpty } = require('../messages/utils')
const { SOURCE_AUTO } = require('../tags')
const { evaluate } = require('./evaluate')

const callToolInterceptChannel = channel('dd-trace:mcp:callTool:intercept')

/** @typedef {import('../mcp').ClientServer} ClientServer */
/** @typedef {import('../mcp').TransportInfo} TransportInfo */
/**
 * @typedef {import('../../../../datadog-instrumentations/src/modelcontextprotocol-sdk')
 *   .CallToolInterceptContext} CallToolContext
 */

/** @type {WeakMap<object, ClientServer|undefined>} */
const serversByTransport = new WeakMap()

let isEnabled = false
let aiguard
let opts

/**
 * Subscribes AI Guard to the MCP client channels.
 *
 * @param {object} aiguardInstance
 * @param {boolean} block
 */
function enable (aiguardInstance, block) {
  if (isEnabled) return

  aiguard = aiguardInstance
  opts = { block, source: SOURCE_AUTO, integration: 'mcp' }

  callToolInterceptChannel.subscribe(onCallTool)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  callToolInterceptChannel.unsubscribe(onCallTool)

  aiguard = undefined
  opts = undefined
  isEnabled = false
}

/**
 * Returns the server of a client transport. The entry stays the same for the life of the
 * transport.
 *
 * @param {object} transport
 * @param {TransportInfo|undefined} info
 * @returns {ClientServer|undefined}
 */
function resolveServer (transport, info) {
  if (serversByTransport.has(transport)) return serversByTransport.get(transport)

  const server = createClientServer(info)
  serversByTransport.set(transport, server)
  return server
}

/**
 * @param {CallToolContext} ctx
 */
function onCallTool (ctx) {
  ctx.beforeCall = () => checkToolCall(ctx)
}

/**
 * Checks a tool call before the client sends it. Only a block rejects. Any other failure lets the
 * call run.
 *
 * @param {CallToolContext} ctx
 * @returns {Promise<void>|undefined} undefined when the call needs no evaluation.
 */
function checkToolCall (ctx) {
  let evaluation
  try {
    evaluation = evaluateToolCall(ctx)
  } catch (error) {
    log.error('AIGuard: unable to evaluate the MCP tool call', error)
  }
  return evaluation
}

/**
 * Evaluates the tool call as one assistant message, with the helper that the other integrations
 * use: a block rejects, and any other failure is logged and lets the call run.
 *
 * @param {CallToolContext} ctx
 * @returns {Promise<void>|undefined}
 */
function evaluateToolCall (ctx) {
  const params = ctx.arguments[0]
  if (params === null || typeof params !== 'object') return

  const { name, arguments: args } = params
  // The SDK cannot call a tool without a string name, so the call needs no evaluation.
  if (typeof name !== 'string') return

  const text = stringifyOrEmpty(args)
  // The SDK sends a copy of what AI Guard evaluates, so a change to the arguments after the check
  // cannot reach the server.
  ctx.arguments[0] = { ...params, arguments: copyArguments(args, text, ctx.transportInfo.type) }

  // No model call ID exists for a direct call, so the call gets a local ID.
  /** @type {{ id: string, function: { name: string, arguments: string }, mcp?: { server_id: string } }} */
  const toolCall = {
    id: `dd_mcp_${randomUUID().replaceAll('-', '')}`,
    function: { name, arguments: text },
  }
  const messages = [{ role: 'assistant', tool_calls: [toolCall] }]
  const server = resolveServer(ctx.transport, ctx.transportInfo)
  // No policy can identify a server without a URL, a command or a name, so its call gets the
  // evaluation of an ordinary tool call.
  if (!server) return evaluate(ctx, aiguard, [messages], opts)

  const servers = new RequestServers()
  toolCall.mcp = { server_id: servers.reference(server, name, name) }
  return evaluate(ctx, aiguard, [messages], { ...opts, mcpServers: servers.list() })
}

/**
 * Returns the copy of the tool call arguments that the SDK sends to the server.
 *
 * @param {unknown} args The arguments of the application.
 * @param {string} text The JSON form of the arguments that AI Guard evaluates, empty when JSON cannot
 *   write them.
 * @param {string} transportType
 * @returns {unknown}
 */
function copyArguments (args, text, transportType) {
  if (args === null || typeof args !== 'object') return args

  if (transportType === 'in_process') {
    // An in-process server gets the objects themselves, so the copy keeps built-in types such as
    // Date, Map and typed arrays, unless the copy changes the JSON form that AI Guard evaluates.
    try {
      const copy = structuredClone(args)
      if (!text || JSON.stringify(copy) === text) return copy
    } catch {
      // A function or a symbol cannot be cloned, so the server gets the JSON form.
    }
  }

  // The other transports send the JSON form, so the server gets the values that AI Guard evaluates.
  // When JSON cannot write the arguments, the SDK fails the call with its own error.
  return text ? JSON.parse(text) : args
}

module.exports = { enable, disable }
