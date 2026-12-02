'use strict'

// Run with --expose-gc. It fails with a message when the AI Guard MCP records keep a client or a
// transport alive.
const assert = require('node:assert/strict')
const { setImmediate } = require('node:timers/promises')

const { channel } = require('dc-polyfill')

const mcpIntegration = require('../../../src/aiguard/integrations/mcp')
const { linkMcpTools } = require('../../../src/aiguard/mcp')
const { getChatCompletionsOutputEvaluations } = require('../../../src/aiguard/messages/openai')

const listToolsResultChannel = channel('dd-trace:mcp:listTools:result')

/**
 * Lists a tool for a client, links a model request to it, and marks an evaluated model tool call.
 * The application keeps the schema and the trace, and drops the client and its transport.
 *
 * @param {{ type: string }} schema
 * @param {{ started: object[] }} trace
 */
function useClient (schema, trace) {
  const client = { name: 'closed client', buffer: Buffer.alloc(1024) }
  const transport = { name: 'closed transport', buffer: Buffer.alloc(1024) }
  listToolsResultChannel.publish({
    client,
    transport,
    transportInfo: { type: 'streamable_http', url: 'https://mcp.example.com/mcp' },
    tools: [{ name: 'search', inputSchema: schema }],
  })

  const root = { context: () => ({ _trace: trace }) }
  const requestSpan = { context: () => ({ _trace: trace }) }
  trace.started.push(root, requestSpan)
  const link = linkMcpTools(
    [{ type: 'function', function: { name: 'search', parameters: schema } }],
    tool => tool.function,
    { tracingContext: { currentStore: { span: requestSpan } } }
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
  assert.ok(evaluation.onEvaluated, 'the evaluated output must get a mark')
  evaluation.onEvaluated()

  return { client: new WeakRef(client), transport: new WeakRef(transport) }
}

async function main () {
  mcpIntegration.enable({ evaluate: () => Promise.resolve() }, true)
  const schema = { type: 'object' }
  const trace = { started: [] }
  const refs = useClient(schema, trace)

  // Leave the job that created the WeakRef before the garbage collection.
  await setImmediate()
  assert.ok(global.gc, 'run the fixture with --expose-gc')
  global.gc()

  assert.strictEqual(refs.client.deref(), undefined, 'the schema record and the mark must not keep the client')
  assert.strictEqual(refs.transport.deref(), undefined, 'the schema record and the mark must not keep the transport')
  assert.ok(schema && trace)
  mcpIntegration.disable()
}

main().catch(error => {
  // eslint-disable-next-line no-console
  console.error(error)
  process.exitCode = 1
})
