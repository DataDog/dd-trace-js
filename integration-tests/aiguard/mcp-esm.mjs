import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The ESM build of the SDK. The model calls the listed tool twice, and AI Guard blocks the second
// response because of its MCP server. MCP_SDK=v2 selects the ESM build of the MCP v2 client.
const { Client, StdioClientTransport } = process.env.MCP_SDK === 'v2'
  ? { ...await import('@modelcontextprotocol/client'), ...await import('@modelcontextprotocol/client/stdio') }
  : {
      ...await import('@modelcontextprotocol/sdk/client/index.js'),
      ...await import('@modelcontextprotocol/sdk/client/stdio.js'),
    }
const { default: OpenAI } = await import('openai')

const dirname = path.dirname(fileURLToPath(import.meta.url))
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(dirname, 'mcp-stdio-server.js')],
  env: { MCP_SIDE_EFFECT_FILE: process.env.MCP_SIDE_EFFECT_FILE },
})
const client = new Client({ name: 'esm-client', version: '1.0.0' })
await client.connect(transport)
const { tools: [tool] } = await client.listTools()
const openai = new OpenAI({ apiKey: 'test-key', baseURL: process.env.OPENAI_BASE_URL })

const outcomes = []
for (const text of ['esm allowed', 'esm [deny-mcp]']) {
  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: `CALL ${JSON.stringify({ text })}` }],
      tools: [{ type: 'function', function: { name: tool.name, parameters: tool.inputSchema } }],
    })
    const toolCall = completion.choices[0].message.tool_calls[0]
    await client.callTool({ name: tool.name, arguments: JSON.parse(toolCall.function.arguments) })
    outcomes.push('allowed')
  } catch (error) {
    outcomes.push(error.name)
  }
}

await client.close()
// eslint-disable-next-line no-console
console.log(`OUTCOMES ${JSON.stringify(outcomes)}`)
