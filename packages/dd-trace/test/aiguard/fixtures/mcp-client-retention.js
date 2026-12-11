'use strict'

// Run with --expose-gc. It fails with a message when the AI Guard MCP records keep a transport alive.
const assert = require('node:assert/strict')
const { setImmediate } = require('node:timers/promises')

const { channel } = require('dc-polyfill')

const mcpIntegration = require('../../../src/aiguard/integrations/mcp')
const { linkMcpTools } = require('../../../src/aiguard/mcp-servers')
const { getChatCompletionsOutputEvaluations } = require('../../../src/aiguard/messages/openai')

const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')

/**
 * Lists a tool over a transport, and builds the evaluation of a model tool call linked to it. The
 * application keeps the schema, and drops the transport.
 *
 * @param {{ type: string }} schema
 */
function useTransport (schema) {
  const transport = { name: 'closed transport', buffer: Buffer.alloc(1024) }
  listToolsResultChannel.publish({
    transport,
    transportInfo: { type: 'streamable_http', url: 'https://mcp.example.com/mcp' },
    tools: [{ name: 'search', inputSchema: schema }],
  })

  const link = linkMcpTools(
    [{ type: 'function', function: { name: 'search', parameters: schema } }],
    tool => tool.function
  )
  assert.ok(link, 'the request must link to the listed tool')

  const [evaluation] = getChatCompletionsOutputEvaluations([{ role: 'user', content: 'Find x' }], {
    choices: [{
      message: {
        role: 'assistant',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }],
      },
    }],
  }, link)
  assert.ok(evaluation.mcpServers, 'the evaluated output must reference the listed server')

  return new WeakRef(transport)
}

async function main () {
  mcpIntegration.enable()
  const schema = { type: 'object' }
  const transportRef = useTransport(schema)

  // Leave the job that created the WeakRef before the garbage collection.
  await setImmediate()
  assert.ok(global.gc, 'run the fixture with --expose-gc')
  global.gc()

  assert.strictEqual(transportRef.deref(), undefined, 'the schema record must not keep the transport')
  assert.ok(schema)
  mcpIntegration.disable()
}

main().catch(error => {
  // eslint-disable-next-line no-console
  console.error(error)
  process.exitCode = 1
})
