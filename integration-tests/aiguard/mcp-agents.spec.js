'use strict'

const { after, before, describe } = require('mocha')

const { itLinksAgentsMcpTools, useMcpApp } = require('./mcp-helpers')

// The lowest supported version, on MCP v1 and openai 6. It cannot prefix the tool names with the server name.
describe('AIGuard MCP tools of @openai/agents 0.7.0, which uses MCP v1', () => {
  const harness = useMcpApp([
    'express',
    '@modelcontextprotocol/sdk@1.32.2',
    '@modelcontextprotocol/client@2.4.0',
    'openai@6',
    '@openai/agents@0.7.0',
    'zod',
  ])

  before(() => harness.startApp())

  after(() => harness.stopApp())

  itLinksAgentsMcpTools(harness, { prefixedToolNames: false })
})

// The first version on the MCP v2 client, which needs openai 7.
describe('AIGuard MCP tools of @openai/agents 0.15.0, which uses MCP v2', () => {
  const harness = useMcpApp([
    'express',
    '@modelcontextprotocol/sdk@1.32.2',
    '@modelcontextprotocol/client@2.4.0',
    'openai@7',
    '@openai/agents@0.15.0',
    'zod',
  ])

  before(() => harness.startApp())

  after(() => harness.stopApp())

  itLinksAgentsMcpTools(harness)
})

// The rewriter targets of @openai/agents-core have no upper version bound. Without a version, the sandbox
// installs the version of packages/dd-trace/test/plugins/versions/package.json, and Dependabot updates that
// version. Thus a release that moves or renames dist/mcp.js, its server classes or mcpToFunctionTool fails
// this test in the pull request of the update.
describe('AIGuard MCP tools of the latest @openai/agents', () => {
  const harness = useMcpApp([
    'express',
    '@modelcontextprotocol/sdk@1.32.2',
    '@modelcontextprotocol/client@2.4.0',
    'openai',
    '@openai/agents',
    'zod',
  ])

  before(() => harness.startApp())

  after(() => harness.stopApp())

  itLinksAgentsMcpTools(harness)
})
