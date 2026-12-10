'use strict'

const { randomUUID } = require('node:crypto')
const { types } = require('node:util')

const { channel, tracingChannel } = require('dc-polyfill')

const { storage } = require('../../../../datadog-core')
const log = require('../../log')
const { RequestServers, activeTrace, consumeMark, createClientServer, recordListedTools } = require('../mcp')
const { stringifyOrEmpty } = require('../messages/utils')
const { SOURCE_AUTO } = require('../tags')
const { evaluate } = require('./evaluate')

const callToolInterceptChannel = channel('dd-trace:mcp:callTool:intercept')
const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')
// The rewriter adds these channels to the public MCP server classes of @openai/agents-core. The tool
// calls of a server object run in the store that this integration binds on their start channels.
const agentsMcpServerCallChannels = []
for (const className of ['MCPServerStdio', 'MCPServerStreamableHttp', 'MCPServerSSE']) {
  for (const methodName of ['callTool', 'callToolResult']) {
    agentsMcpServerCallChannels.push(tracingChannel(`orchestrion:@openai/agents-core:${className}_${methodName}`).start)
  }
}

const legacyStorage = storage('legacy')
const AGENTS_MCP_SERVER = Symbol('dd-trace.aiguard.agentsMcpServer')

// @openai/agents makes these names when the application sets no name. They contain the raw command or URL.
const GENERATED_NAME_PREFIXES = ['stdio: ', 'sse: ', 'streamable-http: ']

/** @typedef {import('../mcp').ClientServer} ClientServer */
/** @typedef {import('../mcp').TransportInfo} TransportInfo */
/**
 * @typedef {import('../../../../datadog-instrumentations/src/modelcontextprotocol-sdk')
 *   .CallToolInterceptContext} CallToolContext
 */

/** @type {WeakMap<object, Map<string|undefined, ClientServer|undefined>>} */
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
  for (const startChannel of agentsMcpServerCallChannels) startChannel.bindStore(legacyStorage, bindAgentsMcpServer)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  callToolInterceptChannel.unsubscribe(onCallTool)
  listToolsResultChannel.unsubscribe(onListToolsResult)
  for (const startChannel of agentsMcpServerCallChannels) startChannel.unbindStore(legacyStorage)

  aiguard = undefined
  opts = undefined
  isEnabled = false
}

/**
 * Keeps the current store and adds the MCP server object of `@openai/agents` that makes the call.
 *
 * @param {{ self: object }} ctx The context of the rewritten method.
 */
function bindAgentsMcpServer (ctx) {
  return { ...legacyStorage.getStore(), [AGENTS_MCP_SERVER]: ctx.self }
}

/**
 * Returns the server name that the application configured for the `@openai/agents` MCP server that
 * makes the current call. It reads only the public name of the server object.
 *
 * @returns {string|undefined} undefined without a configured name.
 */
function getConfiguredServerName () {
  const store = /** @type {Record<symbol, { name?: unknown }|undefined>|undefined} */ (legacyStorage.getStore())
  const name = store?.[AGENTS_MCP_SERVER]?.name
  if (typeof name !== 'string' || name === '') return
  for (const prefix of GENERATED_NAME_PREFIXES) {
    if (name.startsWith(prefix)) return
  }
  return name
}

/**
 * Returns the server of a client transport. The entries stay the same for the life of the
 * transport, with one entry for each configured name.
 *
 * @param {object} transport
 * @param {TransportInfo|undefined} info
 * @param {string} [name] The configured server name.
 * @returns {ClientServer|undefined}
 */
function resolveServer (transport, info, name) {
  let servers = serversByTransport.get(transport)
  if (!servers) {
    servers = new Map()
    serversByTransport.set(transport, servers)
  }
  if (servers.has(name)) return servers.get(name)

  const server = createClientServer(info, name)
  servers.set(name, server)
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

  const isObject = args !== null && typeof args === 'object'
  let text
  if (isObject) {
    try {
      text = JSON.stringify(args)
    } catch (error) {
      // MCP sends the arguments as JSON, so no JSON transport can send these. The call fails with the
      // JSON error before it starts, also on an in-process server, which would get them unchecked.
      return Promise.reject(error)
    }
  } else {
    text = stringifyOrEmpty(args)
  }
  // Every transport gets the JSON form that AI Guard evaluates, as the JSON transports write it, so
  // a change to the arguments after the check cannot reach the server. A toJSON that writes nothing
  // leaves no arguments, as the JSON transports send them.
  let sent = args
  if (isObject) sent = text === undefined ? undefined : JSON.parse(text)
  text ??= ''
  // The marks hold the JSON form of the model arguments, so the match uses it before Dates come back.
  const isChecked = consumeMark(activeTrace(), ctx.transport, name, sent)
  if (sent !== null && typeof sent === 'object' && ctx.transportInfo.type === 'in_process') restoreDates(sent, args)
  const checked = { ...params, arguments: sent }
  // A toJSON of the params would make the JSON transports write other params than the checked ones.
  if (Object.hasOwn(checked, 'toJSON')) delete checked.toJSON
  ctx.arguments[0] = checked
  if (isChecked) return

  // No model call ID exists for a direct call, so the call gets a local ID.
  /** @type {{ id: string, function: { name: string, arguments: string }, mcp?: { server_id: string } }} */
  const toolCall = {
    id: `dd_mcp_${randomUUID().replaceAll('-', '')}`,
    function: { name, arguments: text },
  }
  const messages = [{ role: 'assistant', tool_calls: [toolCall] }]
  const server = resolveServer(ctx.transport, ctx.transportInfo, getConfiguredServerName())
  // No policy can identify a server without a URL, a command or a name, so its call gets the
  // evaluation of an ordinary tool call.
  if (!server) return evaluate(ctx, aiguard, [messages], opts)

  const servers = new RequestServers()
  toolCall.mcp = { server_id: servers.reference(server, name, name) }
  return evaluate(ctx, aiguard, [messages], { ...opts, mcpServers: servers.list() })
}

/**
 * Gives an in-process server back each Date of the arguments, which gets the objects themselves and
 * can expect a Date. The ISO text that AI Guard evaluates fully describes a Date, so only a string
 * equal to the canonical ISO text of an exact Date at the same place becomes a Date again. It reads
 * the time of the Date, and never calls a toJSON of the application again.
 *
 * @param {object} sent The JSON form of the arguments, which this changes.
 * @param {object} args The arguments of the application.
 */
function restoreDates (sent, args) {
  // A stack instead of recursion, because the nesting depth of the arguments has no limit.
  const pending = [sent, args]
  while (pending.length > 0) {
    const source = pending.pop()
    const target = pending.pop()
    for (const key of Object.keys(target)) {
      const value = target[key]
      const original = source[key]
      if (typeof value === 'string') {
        const time = getDateTime(original)
        if (time !== undefined && value === new Date(time).toISOString()) target[key] = new Date(time)
      } else if (
        value !== null && typeof value === 'object' &&
        original !== null && typeof original === 'object' && typeof original.toJSON !== 'function'
      ) {
        // A value with toJSON has another JSON form, so its fields do not match the sent ones.
        pending.push(value, original)
      }
    }
  }
}

/**
 * Returns the time of an exact Date from its internal value, without its toJSON or other methods.
 *
 * @param {unknown} value
 * @returns {number|undefined} undefined for other values, subclasses and invalid Dates.
 */
function getDateTime (value) {
  if (!types.isDate(value) || Object.getPrototypeOf(value) !== Date.prototype) return

  const time = Date.prototype.getTime.call(value)
  return Number.isNaN(time) ? undefined : time
}

module.exports = { enable, disable }
