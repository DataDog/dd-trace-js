'use strict'

const { after, before, describe } = require('mocha')

const { itLinksAnthropicMcpTools, useMcpApp } = require('./mcp-helpers')

// The rewriter target of @anthropic-ai/sdk has no upper version bound. Without a version, the sandbox installs
// the version of packages/dd-trace/test/plugins/versions/package.json, and Dependabot updates that version.
// Thus a release that moves or renames helpers/beta/mcp or mcpTool fails this test in the pull request of the
// update.
describe('AIGuard MCP tools of the latest @anthropic-ai/sdk', () => {
  const harness = useMcpApp([
    'express',
    '@modelcontextprotocol/sdk@1.32.2',
    '@modelcontextprotocol/client@2.4.0',
    'openai@6',
    '@openai/agents@0.14.3',
    '@anthropic-ai/sdk',
    'zod',
  ])

  before(() => harness.startApp())

  after(() => harness.stopApp())

  itLinksAnthropicMcpTools(harness)
})
