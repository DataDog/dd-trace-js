'use strict'

const { randomUUID } = require('node:crypto')

const { channel } = require('dc-polyfill')

const log = require('../../log')
const { RequestServers, activeTrace, consumeMark, createClientServer, recordListedTools } = require('../mcp')
const { stringifyOrEmpty } = require('../messages/utils')
const { SOURCE_AUTO } = require('../tags')
const { evaluate } = require('./evaluate')

const callToolInterceptChannel = channel('dd-trace:mcp:callTool:intercept')
const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')

/** @typedef {import('../mcp').ClientServer} ClientServer */
/** @typedef {import('../mcp').TransportInfo} TransportInfo */

/**
 * @typedef {object} CallToolContext
 * @property {object} client
 * @property {unknown} transport
 * @property {TransportInfo|undefined} transportInfo
 * @property {IArguments} arguments The call arguments. The SDK gets them when the call starts.
 * @property {() => Promise<unknown>|undefined} [beforeCall]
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
  listToolsResultChannel.subscribe(onListToolsResult)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  callToolInterceptChannel.unsubscribe(onCallTool)
  listToolsResultChannel.unsubscribe(onListToolsResult)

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
 * @param {{ client: object, transport: object, transportInfo: TransportInfo|undefined, tools: unknown }} ctx
 */
function onListToolsResult (ctx) {
  try {
    recordListedTools(ctx.transport, resolveServer(ctx.transport, ctx.transportInfo), ctx.tools)
  } catch (error) {
    log.debug('AIGuard: unable to record the listed MCP tools: %s', error?.message)
  }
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
 * use: a block rejects, and any other failure is logged and lets the call run. A call that a model
 * response evaluation already checked on the same connection and in the same trace gets no second
 * evaluation.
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

  let evaluated = args
  try {
    const copy = structuredClone(args)
    // The SDK sends the copy, so a change to the arguments after the check cannot reach the server.
    ctx.arguments[0] = { ...params, name, arguments: copy }
    evaluated = copy
  } catch (error) {
    // A function or a symbol in the arguments cannot be cloned.
    log.debug('AIGuard: unable to copy the MCP tool call arguments: %s', error?.message)
  }

  if (consumeMark(activeTrace(), ctx.transport, name, evaluated)) return

  // No model call ID exists for a direct call, so the call gets a local ID.
  /** @type {{ id: string, function: { name: string, arguments: string }, mcp?: { server_id: string } }} */
  const toolCall = {
    id: `dd_mcp_${randomUUID().replaceAll('-', '')}`,
    function: { name, arguments: stringifyOrEmpty(evaluated) },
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

module.exports = { enable, disable }
