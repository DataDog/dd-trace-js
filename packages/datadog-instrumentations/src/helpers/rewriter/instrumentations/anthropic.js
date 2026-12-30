'use strict'

// AI Guard links the MCP tools of @anthropic-ai/sdk to their server: mcpTool makes the tool that the model
// gets, with a copy of the input schema that the MCP client listed.
module.exports = ['helpers/beta/mcp.js', 'helpers/beta/mcp.mjs'].map(filePath => ({
  module: { name: '@anthropic-ai/sdk', versionRange: '>=0.72.0', filePath },
  functionQuery: { functionName: 'mcpTool', kind: 'Sync' },
  channelName: 'mcpTool',
}))
