'use strict'

const anthropic = require('./anthropic')
const mcp = require('./mcp')
const openai = require('./openai')
const vercelAi = require('./vercel-ai')

let isEnabled = false

/**
 * Enables AI Guard provider integrations except those explicitly disabled.
 *
 * @param {object} aiguard
 * @param {boolean} block
 * @param {boolean} analyzeStreamResponses
 * @param {string[]} [disabledIntegrations] The integration names that have no automatic evaluation.
 * @param {boolean} [mcpEnabled] Whether to identify the MCP servers of MCP tool calls and check MCP SDK tool calls.
 */
function enable (aiguard, block, analyzeStreamResponses, disabledIntegrations = [], mcpEnabled) {
  if (isEnabled) return

  if (!disabledIntegrations.includes('anthropic')) anthropic.enable(aiguard, block, analyzeStreamResponses)
  if (!disabledIntegrations.includes('openai')) openai.enable(aiguard, block, analyzeStreamResponses, mcpEnabled)
  if (!disabledIntegrations.includes('ai')) vercelAi.enable(aiguard, block, analyzeStreamResponses)
  if (mcpEnabled && !disabledIntegrations.includes('mcp')) mcp.enable(aiguard, block)

  isEnabled = true
}

function disable () {
  mcp.disable()
  vercelAi.disable()
  openai.disable()
  anthropic.disable()
  isEnabled = false
}

module.exports = {
  enable,
  disable,
  anthropic,
  mcp,
  openai,
  vercelAi,
}
