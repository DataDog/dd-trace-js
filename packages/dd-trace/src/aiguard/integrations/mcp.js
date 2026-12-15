'use strict'

const { channel } = require('dc-polyfill')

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

const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')

/** @type {WeakMap<object, ListedTool>} */
const toolsBySchema = new WeakMap()
let hasListedTools = false

let isEnabled = false

/**
 * Subscribes AI Guard to the tools that MCP clients list, so that the OpenAI integration can
 * identify the servers of MCP tool calls.
 */
function enable () {
  if (isEnabled) return

  listToolsResultChannel.subscribe(onListToolsResult)

  isEnabled = true
}

function disable () {
  if (!isEnabled) return

  listToolsResultChannel.unsubscribe(onListToolsResult)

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
 * Records the input schema of each listed tool, so that a model request can link a function tool
 * to its MCP server by schema identity.
 *
 * @param {ClientServer|undefined} server
 * @param {unknown} tools
 */
function recordListedTools (server, tools) {
  if (!server || !Array.isArray(tools)) return

  for (const tool of tools) {
    const schema = tool?.inputSchema
    if (schema === null || typeof schema !== 'object' || typeof tool.name !== 'string') continue

    toolsBySchema.set(schema, { server, originalName: tool.name })
    hasListedTools = true
  }
}

/**
 * Links the function tools of one model request to the MCP tools that a client listed. A function
 * tool links only when its parameters object is the listed input schema, never by its name alone.
 *
 * @param {unknown} requestTools
 * @param {(tool: object) => { name?: unknown, parameters?: unknown }|undefined} getFunction
 * @returns {McpToolLink|undefined} undefined when no tool links.
 */
function linkMcpTools (requestTools, getFunction) {
  if (!hasListedTools || !Array.isArray(requestTools)) return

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
