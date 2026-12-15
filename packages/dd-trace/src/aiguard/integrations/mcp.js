'use strict'

const { channel, tracingChannel } = require('dc-polyfill')

const log = require('../../log')
const { createClientServer } = require('../mcp-servers')

/** @typedef {import('../mcp-servers').ClientServer} ClientServer */
/** @typedef {import('../mcp-servers').TransportInfo} TransportInfo */

/**
 * @typedef {object} ListedTool
 * @property {ClientServer} server The server of the client, without ID and tools.
 * @property {string} originalName
 */

/**
 * @typedef {Map<string, ListedTool>} McpToolLink The client-managed MCP tools of one model request, by
 *   model-visible name.
 */

/**
 * @typedef {object} AgentsServerOptions The options of an MCP server class of `@openai/agents`.
 * @property {unknown} [name]
 * @property {unknown} [command]
 * @property {unknown} [args]
 * @property {unknown} [fullCommand]
 * @property {unknown} [url]
 */

/**
 * @typedef {object} ConstructorContext The context of a rewritten constructor.
 * @property {object} [self]
 * @property {unknown[]} arguments
 * @property {unknown} [error]
 */

const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')
// The rewriter adds these channels to @openai/agents-core. From 0.14.3, its MCP server objects list their tools
// with raw requests, which publish no listTools event, so the server comes from the constructor options.
const agentsServerConstructors = [
  ['MCPServerStdio', 'stdio'],
  ['MCPServerStreamableHttp', 'streamable_http'],
  ['MCPServerSSE', 'sse'],
].map(([className, type]) => ({
  end: tracingChannel(`orchestrion:@openai/agents-core:${className}_constructor`).end,
  /** @param {ConstructorContext} ctx */
  onEnd: ctx => onAgentsServer(type, ctx),
}))
// @openai/agents gives the model a function tool with a copy of the listed schema, built by mcpToFunctionTool.
const agentsFunctionToolEndChannel = tracingChannel('orchestrion:@openai/agents-core:mcpToFunctionTool').end
// The mcpTool helper of @anthropic-ai/sdk gives the model a tool with a copy of the listed schema.
const anthropicToolEndChannel = tracingChannel('orchestrion:@anthropic-ai/sdk:mcpTool').end

/** @type {WeakMap<object, ListedTool>} */
const toolsBySchema = new WeakMap()
let hasRecordedTools = false
/** @type {WeakMap<object, ClientServer>} */
const serversByAgentsServer = new WeakMap()

let isEnabled = false

/**
 * Subscribes AI Guard to the tools that MCP clients list, so that the OpenAI and Anthropic integrations
 * can identify the servers of MCP tool calls.
 */
function enable () {
  if (isEnabled) return

  listToolsResultChannel.subscribe(onListToolsResult)
  for (const { end, onEnd } of agentsServerConstructors) end.subscribe(onEnd)
  agentsFunctionToolEndChannel.subscribe(onAgentsFunctionTool)
  anthropicToolEndChannel.subscribe(onAnthropicTool)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  listToolsResultChannel.unsubscribe(onListToolsResult)
  for (const { end, onEnd } of agentsServerConstructors) end.unsubscribe(onEnd)
  agentsFunctionToolEndChannel.unsubscribe(onAgentsFunctionTool)
  anthropicToolEndChannel.unsubscribe(onAnthropicTool)

  isEnabled = false
}

/**
 * @param {{ transportInfo: TransportInfo|undefined, tools: unknown }} ctx
 */
function onListToolsResult (ctx) {
  try {
    recordListedTools(createClientServer(ctx.transportInfo), ctx.tools)
  } catch (error) {
    log.debug('AIGuard: unable to record the listed MCP tools: %s', error?.message)
  }
}

/**
 * Returns the transport values of an MCP server of `@openai/agents`, as it passes them to the MCP SDK
 * transport. It splits a full command at each space, as `@openai/agents` does.
 *
 * @param {string} type
 * @param {AgentsServerOptions} options
 * @returns {TransportInfo}
 */
function describeAgentsTransport (type, options) {
  if (type !== 'stdio') return { type, url: options.url }

  if (typeof options.fullCommand === 'string') {
    const [command, ...args] = options.fullCommand.split(' ')
    return { type, command, args }
  }
  return { type, command: options.command, args: options.args }
}

/**
 * Keeps the server of a new MCP server object of `@openai/agents`, with the name that the application
 * configured. Without a name, `@openai/agents` makes one from the command or the URL, which is not sent.
 *
 * @param {string} type
 * @param {ConstructorContext} ctx
 */
function onAgentsServer (type, ctx) {
  // A constructor that throws makes no server object.
  if (ctx.error) return

  try {
    const options = /** @type {AgentsServerOptions} */ (ctx.arguments[0])
    const server = createClientServer(describeAgentsTransport(type, options), options.name)
    if (server) serversByAgentsServer.set(/** @type {object} */ (ctx.self), server)
  } catch (error) {
    log.debug('AIGuard: unable to read the MCP server of @openai/agents: %s', error?.message)
  }
}

/**
 * Records the schema of the function tool that `@openai/agents` made from a listed MCP tool, so that
 * the OpenAI integration links the function tool to the server of the tool.
 *
 * @param {{ arguments: unknown[], result?: { parameters?: unknown } }} ctx The context of mcpToFunctionTool.
 */
function onAgentsFunctionTool (ctx) {
  try {
    const [mcpTool, agentsServer] = /** @type {[{ name?: unknown }|undefined, object|undefined]} */ (ctx.arguments)
    const server = agentsServer && serversByAgentsServer.get(agentsServer)
    recordToolSchema(server, ctx.result?.parameters, mcpTool?.name)
  } catch (error) {
    log.debug('AIGuard: unable to record the MCP tool of @openai/agents: %s', error?.message)
  }
}

/**
 * Records the schema of the tool that the mcpTool helper of `@anthropic-ai/sdk` made from a listed MCP
 * tool, so that the Anthropic integration links the tool to the server of the listed tool.
 *
 * @param {{ arguments: unknown[], result?: { input_schema?: unknown } }} ctx The context of mcpTool.
 */
function onAnthropicTool (ctx) {
  try {
    const mcpTool = /** @type {{ inputSchema?: unknown }|undefined} */ (ctx.arguments[0])
    recordSchemaCopy(mcpTool?.inputSchema, ctx.result?.input_schema)
  } catch (error) {
    log.debug('AIGuard: unable to record the MCP tool of @anthropic-ai/sdk: %s', error?.message)
  }
}

/**
 * Records the schema object of one MCP tool, so that a model request can link a function tool with
 * this parameters object to the MCP server.
 *
 * @param {ClientServer|undefined} server
 * @param {unknown} schema
 * @param {unknown} originalName The original MCP tool name.
 */
function recordToolSchema (server, schema, originalName) {
  if (!server || schema === null || typeof schema !== 'object' || typeof originalName !== 'string') return

  toolsBySchema.set(schema, { server, originalName })
  hasRecordedTools = true
}

/**
 * Records a copy of a listed tool schema, so that a model request with the copy links to the same tool.
 *
 * @param {unknown} schema The recorded schema of the listed tool.
 * @param {unknown} copy The schema that a helper built from it.
 */
function recordSchemaCopy (schema, copy) {
  if (schema === null || typeof schema !== 'object' || copy === null || typeof copy !== 'object') return

  const listed = toolsBySchema.get(schema)
  if (listed) toolsBySchema.set(copy, listed)
}

/**
 * Records the input schema of each listed tool, so that a model request can link a function tool
 * to its MCP server by schema identity.
 *
 * @param {ClientServer|undefined} server
 * @param {unknown} tools
 */
function recordListedTools (server, tools) {
  if (!server || !Array.isArray(tools)) return

  for (const tool of tools) recordToolSchema(server, tool?.inputSchema, tool?.name)
}

/**
 * Links the function tools of one model request to recorded MCP tools. A function tool links only when
 * its parameters object is a recorded tool schema, never by its name alone: the input schema that a client
 * listed, or the schema that `@openai/agents` built from it.
 *
 * @param {unknown} requestTools
 * @param {(tool: object) => { name?: unknown, parameters?: unknown }|undefined} getFunction
 * @returns {McpToolLink|undefined} undefined when no tool links.
 */
function linkMcpTools (requestTools, getFunction) {
  if (!hasRecordedTools || !Array.isArray(requestTools)) return

  /** @type {McpToolLink|undefined} */
  let tools
  for (const requestTool of requestTools) {
    const fn = requestTool && getFunction(requestTool)
    const listed = fn && toolsBySchema.get(/** @type {object} */ (fn.parameters))
    if (listed && typeof fn.name === 'string') {
      tools ??= new Map()
      tools.set(fn.name, listed)
    }
  }
  return tools
}

module.exports = { enable, disable, linkMcpTools, recordListedTools }
