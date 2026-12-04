'use strict'

const { randomUUID } = require('node:crypto')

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
 * @typedef {object} CallToolContext
 * @property {object} client
 * @property {unknown} transport
 * @property {TransportInfo|undefined} transportInfo
 * @property {IArguments} arguments The call arguments. The SDK gets them when the call starts.
 * @property {() => Promise<unknown>|undefined} [beforeCall]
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
  const server = resolveServer(ctx.transport, ctx.transportInfo, getConfiguredServerName())
  // No policy can identify a server without a URL, a command or a name, so its call gets the
  // evaluation of an ordinary tool call.
  if (!server) return evaluate(ctx, aiguard, [messages], opts)

  const servers = new RequestServers()
  toolCall.mcp = { server_id: servers.reference(server, name, name) }
  return evaluate(ctx, aiguard, [messages], { ...opts, mcpServers: servers.list() })
}

module.exports = { enable, disable }
