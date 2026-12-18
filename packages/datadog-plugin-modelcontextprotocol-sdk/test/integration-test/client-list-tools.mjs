import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import dc from 'dc-polyfill'
import { z } from 'zod'

const published = []

dc.channel('dd-trace:mcp:listTools:result').subscribe(ctx => {
  published.push({ transport: ctx.transportInfo.type, tools: ctx.tools.map(tool => tool.name) })
})

const server = new McpServer({ name: 'test-server', version: '1.0.0' })
server.registerTool('echo', { description: 'Echo tool', inputSchema: { text: z.string() } }, ({ text }) => {
  return { content: [{ type: 'text', text }] }
})

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
await server.connect(serverTransport)
const client = new Client({ name: 'test-client', version: '1.0.0' })
await client.connect(clientTransport)

const { tools } = await client.listTools()

await client.close()
await server.close()

const listed = tools.map(tool => tool.name)
process.stdout.write(`MCP_LIST_TOOLS_RESULT:${JSON.stringify({ published, listed })}\n`)
