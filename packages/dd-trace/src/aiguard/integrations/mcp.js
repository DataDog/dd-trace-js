'use strict'

const { channel } = require('dc-polyfill')

const log = require('../../log')
const { createClientServer, recordListedTools } = require('../mcp-servers')

const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')

/** @typedef {import('../mcp-servers').ClientServer} ClientServer */
/** @typedef {import('../mcp-servers').TransportInfo} TransportInfo */

/** @type {WeakMap<object, ClientServer|undefined>} */
const serversByTransport = new WeakMap()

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
 * @param {{ transport: object, transportInfo: TransportInfo|undefined, tools: unknown }} ctx
 */
function onListToolsResult (ctx) {
  try {
    recordListedTools(resolveServer(ctx.transport, ctx.transportInfo), ctx.tools)
  } catch (error) {
    log.debug('AIGuard: unable to record the listed MCP tools: %s', error?.message)
  }
}

module.exports = { enable, disable }
