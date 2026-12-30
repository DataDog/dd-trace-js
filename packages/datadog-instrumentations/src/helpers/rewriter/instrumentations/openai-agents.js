'use strict'

const moduleName = '@openai/agents-openai'
const versionRange = '>=0.7.0'
const functionQuery = {
  methodName: 'constructor',
  className: 'OpenAIChatCompletionsModel',
  kind: 'Sync',
}
const channelName = 'OpenAIChatCompletionsModel_constructor'

// AI Guard links the MCP tools of @openai/agents to their server: the constructors of the public MCP server
// classes get the transport options and the server name, and mcpToFunctionTool makes the function tool that
// the model gets.
const MCP_FILE_PATHS = ['dist/mcp.js', 'dist/mcp.mjs']
const MCP_SERVER_CLASSES = ['MCPServerStdio', 'MCPServerStreamableHttp', 'MCPServerSSE']
const mcpModule = { name: '@openai/agents-core', versionRange }

const mcpEntries = MCP_FILE_PATHS.flatMap(filePath => [
  ...MCP_SERVER_CLASSES.map(className => ({
    module: { ...mcpModule, filePath },
    functionQuery: { methodName: 'constructor', className, kind: 'Sync' },
    channelName: `${className}_constructor`,
  })),
  {
    module: { ...mcpModule, filePath },
    functionQuery: { functionName: 'mcpToFunctionTool', kind: 'Sync' },
    channelName: 'mcpToFunctionTool',
  },
])

module.exports = [
  {
    module: {
      name: moduleName,
      versionRange,
      filePath: 'dist/openaiChatCompletionsModel.js',
    },
    functionQuery,
    channelName,
  },
  {
    module: {
      name: moduleName,
      versionRange,
      filePath: 'dist/openaiChatCompletionsModel.mjs',
    },
    functionQuery,
    channelName,
  },
  ...mcpEntries,
]
