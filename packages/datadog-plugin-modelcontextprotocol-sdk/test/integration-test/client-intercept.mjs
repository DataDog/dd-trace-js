import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import dc from 'dc-polyfill'
import { z } from 'zod'

const intercepted = []
const calls = []

dc.channel('dd-trace:mcp:callTool:intercept').subscribe(ctx => {
  const { text } = ctx.arguments[0].arguments
  intercepted.push(text)
  if (text === 'blocked') ctx.beforeCall = () => Promise.reject(new Error('blocked by the subscriber'))
})

const server = new McpServer({ name: 'test-server', version: '1.0.0' })
server.registerTool('echo', { description: 'Echo tool', inputSchema: { text: z.string() } }, ({ text }) => {
  calls.push(text)
  return { content: [{ type: 'text', text }] }
})

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
await server.connect(serverTransport)
const client = new Client({ name: 'test-client', version: '1.0.0' })
await client.connect(clientTransport)

const outcomes = {}
const allowed = await client.callTool({ name: 'echo', arguments: { text: 'allowed' } })
outcomes.allowed = allowed.content[0].text
try {
  await client.callTool({ name: 'echo', arguments: { text: 'blocked' } })
  outcomes.blocked = 'sent'
} catch (error) {
  outcomes.blocked = error.message
}

await client.close()
await server.close()

process.stdout.write(`MCP_INTERCEPT_RESULT:${JSON.stringify({ intercepted, calls, outcomes })}\n`)
