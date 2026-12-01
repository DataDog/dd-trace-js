'use strict'

const anthropic = require('./anthropic')
const mcpIntegration = require('./mcp')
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
 * @param {boolean} [mcpEnabled] Whether to check MCP tool calls and to link them to model requests.
 */
function enable (aiguard, block, analyzeStreamResponses, disabledIntegrations = [], mcpEnabled) {
  if (isEnabled) return

  // The 'mcp' name disables the MCP check. Without it, no listed tool is recorded, so the model
  // integrations also stop the link of their tool calls to MCP servers.
  const mcp = mcpEnabled === true && !disabledIntegrations.includes('mcp')

  if (!disabledIntegrations.includes('anthropic')) anthropic.enable(aiguard, block, analyzeStreamResponses)
  if (!disabledIntegrations.includes('openai')) openai.enable(aiguard, block, analyzeStreamResponses, mcp)
  if (!disabledIntegrations.includes('ai')) vercelAi.enable(aiguard, block, analyzeStreamResponses)
  if (mcp) mcpIntegration.enable(aiguard, block)

  isEnabled = true
}

function disable () {
  mcpIntegration.disable()
  vercelAi.disable()
  openai.disable()
  anthropic.disable()
  isEnabled = false
}

module.exports = {
  enable,
  disable,
  anthropic,
  mcp: mcpIntegration,
  openai,
  vercelAi,
}
