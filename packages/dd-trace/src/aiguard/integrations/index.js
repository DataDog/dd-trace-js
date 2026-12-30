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
 * @param {boolean} [mcpEnabled] Whether to identify the MCP servers of the tool calls that the integrations evaluate.
 */
function enable (aiguard, block, analyzeStreamResponses, disabledIntegrations = [], mcpEnabled) {
  if (isEnabled) return

  const isAnthropicEnabled = !disabledIntegrations.includes('anthropic')
  const isOpenAiEnabled = !disabledIntegrations.includes('openai')

  if (isAnthropicEnabled) anthropic.enable(aiguard, block, analyzeStreamResponses, mcpEnabled)
  if (isOpenAiEnabled) openai.enable(aiguard, block, analyzeStreamResponses, mcpEnabled)
  if (!disabledIntegrations.includes('ai')) vercelAi.enable(aiguard, block, analyzeStreamResponses)
  // OpenAI and Anthropic are the integrations that link the listed tools for now.
  if (mcpEnabled && (isAnthropicEnabled || isOpenAiEnabled)) mcp.enable()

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
