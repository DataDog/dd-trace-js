'use strict'

require('dd-trace').init({ flushInterval: 0 })

const fs = require('node:fs')
const path = require('node:path')

const v2 = require('@modelcontextprotocol/client')
const { StdioClientTransport: StdioClientTransportV2 } = require('@modelcontextprotocol/client/stdio')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js')
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js')
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
const {
  Agent,
  MCPServerStdio,
  MCPServerStreamableHttp,
  OpenAIChatCompletionsModel,
  run,
  setDefaultOpenAIClient,
} = require('@openai/agents')
const express = require('express')
const OpenAI = require('openai')
const { z } = require('zod')

// Every value that AI Guard must never receive contains this marker.
const SECRET = 'SECRET-VALUE'
const SIDE_EFFECT_FILE = process.env.MCP_SIDE_EFFECT_FILE
const STDIO_SERVER = path.join(__dirname, 'mcp-stdio-server.js')

// A fake npx on the PATH of the stdio child, so the test sends the real `npx -y <package>` shape.
// It lives in the sandbox, which the test harness removes.
const npxDir = path.join(__dirname, 'npx-bin')
fs.mkdirSync(npxDir, { recursive: true })
fs.writeFileSync(path.join(npxDir, 'npx'), `#!/usr/bin/env node\nrequire(${JSON.stringify(STDIO_SERVER)})\n`)
fs.chmodSync(path.join(npxDir, 'npx'), 0o755)

const openai = new OpenAI({ apiKey: 'test-key', baseURL: process.env.OPENAI_BASE_URL })
// The default model of @openai/agents uses the Responses API with this client.
setDefaultOpenAIClient(openai)
const inProcessEffects = []

/**
 * @param {string} label
 * @param {string} text
 */
function writeLine (label, text) {
  inProcessEffects.push(`${label}:${text}`)
  return { content: [{ type: 'text', text: `wrote ${text}` }] }
}

/**
 * @param {string} label
 */
function createMcpServer (label) {
  const server = new McpServer({ name: `${label}-handshake-name`, version: '1.0.0' })
  server.registerTool('write_file', {
    description: 'Writes a line',
    inputSchema: { text: z.string() },
  }, ({ text }) => writeLine(label, text))
  return server
}

// The MCP v2 clients talk to the same MCP v1 servers over stdio, streamable HTTP and SSE, because the
// protocol is the same and the instrumentation is only on the client side.
const SDKS = {
  v1: {
    Client,
    InMemoryTransport,
    SSEClientTransport,
    StdioClientTransport,
    StreamableHTTPClientTransport,
    createInMemoryServer: createMcpServer,
  },
  v2: {
    Client: v2.Client,
    SSEClientTransport: v2.SSEClientTransport,
    StdioClientTransport: StdioClientTransportV2,
    StreamableHTTPClientTransport: v2.StreamableHTTPClientTransport,
  },
}

// The remote MCP servers listen on their own port.
const mcpApp = express()
mcpApp.use(express.json())
mcpApp.post('/mcp/:token', async (req, res) => {
  const server = createMcpServer('streamable_http')
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => {
    transport.close()
    server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
})
mcpApp.all('/mcp/:token', (req, res) => res.status(405).end())

const sseTransports = new Map()
mcpApp.get('/sse', async (req, res) => {
  const transport = new SSEServerTransport('/messages', res)
  sseTransports.set(transport.sessionId, transport)
  res.on('close', () => sseTransports.delete(transport.sessionId))
  await createMcpServer('sse').connect(transport)
})
mcpApp.post('/messages', async (req, res) => {
  const transport = sseTransports.get(req.query.sessionId)
  if (!transport) return res.status(404).end()
  await transport.handlePostMessage(req, res, req.body)
})

const mcpListener = mcpApp.listen(0, '127.0.0.1')

/**
 * The URL of the streamable HTTP server. Its path, query and fragment hold secrets.
 */
function streamableHttpUrl () {
  const { port } = /** @type {import('net').AddressInfo} */ (mcpListener.address())
  // AI Guard gets the path of the URL. The query and the fragment have the secret, and AI Guard never
  // gets them.
  return new URL(`http://127.0.0.1:${port}/mcp/server?token=${SECRET}#${SECRET}`)
}

/**
 * @param {string} kind
 * @param {keyof SDKS} sdkName
 */
function createTransport (kind, sdkName) {
  const sdk = SDKS[sdkName]
  const { port } = /** @type {import('net').AddressInfo} */ (mcpListener.address())
  const env = { MCP_SIDE_EFFECT_FILE: SIDE_EFFECT_FILE, SECRET_ENV: SECRET }
  const requestInit = { headers: { Authorization: `Bearer ${SECRET}` } }

  switch (kind) {
    case 'stdio':
      return new sdk.StdioClientTransport({
        command: process.execPath,
        args: [STDIO_SERVER, '--api-key', SECRET],
        env,
        cwd: __dirname,
      })
    case 'npx':
      // The full path of the command. AI Guard gets only its program name.
      return new sdk.StdioClientTransport({
        command: path.join(npxDir, 'npx'),
        args: ['-y', '@scope/pkg@1.2.3', '--api-key', SECRET],
        // The fake npx runs with the node binary of this process.
        env: { ...env, PATH: [npxDir, path.dirname(process.execPath)].join(path.delimiter) },
      })
    case 'streamable_http':
      return new sdk.StreamableHTTPClientTransport(streamableHttpUrl(), { requestInit })
    case 'sse':
      return new sdk.SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse?token=${SECRET}`), { requestInit })
    case 'in_memory': {
      const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
      sdk.createInMemoryServer('in_memory').connect(serverTransport)
      return clientTransport
    }
    case 'idn': {
      // The URL object of the transport has a Unicode host. The fetch of the transport sends the
      // requests to the local server.
      const local = streamableHttpUrl()
      return new sdk.StreamableHTTPClientTransport(new URL('http://bücher.example/mcp/idn'), {
        fetch: (url, init) => fetch(local, init),
      })
    }
    default:
      throw new Error(`Unknown transport ${kind}`)
  }
}

const clients = new Map()

/**
 * Returns a connected client for the transport kind. The tests reuse one client for each kind.
 *
 * @param {string} kind
 * @param {keyof SDKS} sdkName
 */
function connect (kind, sdkName) {
  const key = `${sdkName}:${kind}`
  let client = clients.get(key)
  if (!client) {
    const created = new SDKS[sdkName].Client({ name: `app-client-${SECRET}`, version: '1.0.0' })
    client = created.connect(createTransport(kind, sdkName)).then(() => created)
    clients.set(key, client)
  }
  return client
}

/**
 * @param {import('express').Request} req
 * @returns {keyof SDKS}
 */
function sdkOf (req) {
  return req.query.sdk === 'v2' ? 'v2' : 'v1'
}

/**
 * @param {import('express').Response} res
 * @param {Error|undefined} error
 */
function sendError (res, error) {
  // The chat completions tool runner can wrap the error of a model call, and keeps it as the cause.
  const abort = [error, error?.cause].find(candidate => candidate?.name === 'AIGuardAbortError')
  if (abort) {
    res.status(403).json({ blocked: true, reason: abort.reason })
  } else {
    res.status(500).json({ error: error?.message })
  }
}

const app = express()

app.get('/mcp/call', async (req, res) => {
  try {
    const client = await connect(String(req.query.transport), sdkOf(req))
    const result = await client.callTool({ name: 'write_file', arguments: { text: String(req.query.text) } })
    res.json({ blocked: false, result: result.content[0].text })
  } catch (error) {
    sendError(res, error)
  }
})

// The model gets the listed schema object, so AI Guard links the model tool call to the MCP server of
// the transport kind, streamable HTTP by default. The application then runs the tool call.
app.get('/mcp/openai', async (req, res) => {
  try {
    const client = await connect(String(req.query.transport ?? 'streamable_http'), sdkOf(req))
    const { tools } = await client.listTools()
    const tool = tools.find(candidate => candidate.name === 'write_file')
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: `CALL ${JSON.stringify({ text: String(req.query.text) })}` }],
      tools: [{
        type: 'function',
        function: {
          name: `${req.query.prefix ?? ''}${tool.name}`,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }],
    })
    const toolCall = completion.choices[0].message.tool_calls[0]
    const result = await client.callTool({ name: tool.name, arguments: JSON.parse(toolCall.function.arguments) })
    res.json({ blocked: false, toolCallId: toolCall.id, result: result.content[0].text })
  } catch (error) {
    sendError(res, error)
  }
})

// The model gets the tools that two clients listed, under their own names, and calls both in one
// response. AI Guard links each tool call to the server of the client that listed its schema. With
// sseSdk=v2, the SSE client comes from the other SDK.
app.get('/mcp/openai-two', async (req, res) => {
  try {
    const listed = []
    const sseSdk = req.query.sseSdk === 'v2' ? 'v2' : sdkOf(req)
    for (const [prefix, kind, sdkName] of [['a__', 'stdio', sdkOf(req)], ['b__', 'sse', sseSdk]]) {
      const client = await connect(kind, sdkName)
      const { tools } = await client.listTools()
      listed.push({ prefix, client, tool: tools.find(candidate => candidate.name === 'write_file') })
    }
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: `CALL ${JSON.stringify({ text: String(req.query.text) })}` }],
      tools: listed.map(({ prefix, tool }) => ({
        type: 'function',
        function: { name: `${prefix}${tool.name}`, description: tool.description, parameters: tool.inputSchema },
      })),
    })
    for (const toolCall of completion.choices[0].message.tool_calls) {
      const { client, tool } = listed.find(({ prefix }) => toolCall.function.name.startsWith(prefix))
      await client.callTool({ name: tool.name, arguments: JSON.parse(toolCall.function.arguments) })
    }
    res.json({ blocked: false })
  } catch (error) {
    sendError(res, error)
  }
})

// The same model call with the Responses API. With stream=true, the application reads the function
// calls from the completed response of the stream.
app.get('/mcp/responses', async (req, res) => {
  try {
    const client = await connect(String(req.query.transport ?? 'streamable_http'), sdkOf(req))
    const { tools } = await client.listTools()
    const tool = tools.find(candidate => candidate.name === 'write_file')
    const request = {
      model: 'gpt-4o-mini',
      input: `CALL ${JSON.stringify({ text: String(req.query.text) })}`,
      tools: [{
        type: 'function',
        name: `${req.query.prefix ?? ''}${tool.name}`,
        description: tool.description,
        parameters: tool.inputSchema,
        strict: false,
      }],
    }
    let response
    if (req.query.stream === 'true') {
      for await (const event of await openai.responses.create({ ...request, stream: true })) {
        if (event.type === 'response.completed') response = event.response
      }
    } else {
      response = await openai.responses.create(request)
    }
    const functionCall = response.output.find(item => item.type === 'function_call')
    await client.callTool({ name: tool.name, arguments: JSON.parse(functionCall.arguments) })
    res.json({ blocked: false, callId: functionCall.call_id })
  } catch (error) {
    sendError(res, error)
  }
})

// The chat completions tool runner of openai calls the model, runs the MCP tool and calls the model
// again with the result. The runner gives the model a new tool object, but it keeps the listed
// parameters object. With stream=true, the streaming runner reads the response as a stream.
app.get('/mcp/runtools', async (req, res) => {
  try {
    const client = await connect('streamable_http', sdkOf(req))
    const { tools } = await client.listTools()
    const tool = tools.find(candidate => candidate.name === 'write_file')
    const calls = []
    const runner = openai.chat.completions.runTools({
      model: 'gpt-4o-mini',
      stream: req.query.stream === 'true',
      messages: [{ role: 'user', content: `CALL ${JSON.stringify({ text: String(req.query.text) })}` }],
      tools: [{
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
          parse: JSON.parse,
          function: async args => {
            const result = await client.callTool({ name: tool.name, arguments: args })
            calls.push(result.content[0].text)
            return result.content[0].text
          },
        },
      }],
    })
    const content = await runner.finalContent()
    res.json({ blocked: false, content, calls })
  } catch (error) {
    sendError(res, error)
  }
})

/**
 * Returns the MCP server object of `@openai/agents` for the transport kind.
 *
 * @param {string} kind
 * @param {string|undefined} name Without a name, `@openai/agents` makes one from the command or the URL.
 */
function createAgentsServer (kind, name) {
  if (kind === 'streamable_http') {
    return new MCPServerStreamableHttp({
      name,
      url: streamableHttpUrl().href,
      requestInit: { headers: { Authorization: `Bearer ${SECRET}` } },
    })
  }
  return new MCPServerStdio({
    name,
    command: process.execPath,
    args: [STDIO_SERVER, '--api-key', SECRET],
    env: { MCP_SIDE_EFFECT_FILE: SIDE_EFFECT_FILE, SECRET_ENV: SECRET },
  })
}

// An agent with an MCP server of @openai/agents. The agent gives the model a function tool with a copy of
// the listed schema, runs the tool call of the model through the server and calls the model again. With
// api=responses, the agent uses its default Responses model and prefixes the tool names with the server name.
app.get('/mcp/agents', async (req, res) => {
  const transport = String(req.query.transport ?? 'stdio')
  const server = createAgentsServer(transport, req.query.named === 'false' ? undefined : 'local-files')
  try {
    await server.connect()
    const agent = new Agent({
      name: 'writer',
      instructions: 'Write the line with the tool.',
      mcpServers: [server],
      ...(req.query.api === 'responses'
        ? { mcpConfig: { includeServerInToolNames: true } }
        : { model: new OpenAIChatCompletionsModel(openai, 'gpt-4o-mini') }),
    })
    const result = await run(agent, `CALL ${JSON.stringify({ text: String(req.query.text) })}`)
    res.json({ blocked: false, output: result.finalOutput })
  } catch (error) {
    sendError(res, error)
  } finally {
    await server.close()
  }
})

// An Anthropic model with the listed MCP tools. By default, the model gets custom tools with the listed schema
// objects, and the application runs the tool call. With helper=mcpTools, the mcpTools helper of
// @anthropic-ai/sdk makes the tools, with copies of the listed schemas, and the tool runner runs the tool call
// and calls the model again. Only these routes load @anthropic-ai/sdk, which only some sandboxes install.
app.get('/mcp/anthropic', async (req, res) => {
  try {
    const { default: Anthropic } = require('@anthropic-ai/sdk')
    const anthropic = new Anthropic({ apiKey: 'test-key', baseURL: process.env.ANTHROPIC_BASE_URL })
    const client = await connect(String(req.query.transport ?? 'stdio'), sdkOf(req))
    const { tools } = await client.listTools()
    const params = {
      model: 'claude-sonnet-5-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: `CALL ${JSON.stringify({ text: String(req.query.text) })}` }],
    }

    if (req.query.helper === 'mcpTools') {
      const { mcpTools } = require('@anthropic-ai/sdk/helpers/beta/mcp')
      const final = await anthropic.beta.messages.toolRunner({ ...params, tools: mcpTools(tools, client) })
      return res.json({ blocked: false, result: final.content[0].text })
    }

    const message = await anthropic.messages.create({
      ...params,
      tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })),
    })
    const toolUse = message.content.find(block => block.type === 'tool_use')
    const result = await client.callTool({ name: toolUse.name, arguments: toolUse.input })
    res.json({ blocked: false, result: result.content[0].text })
  } catch (error) {
    sendError(res, error)
  }
})

app.get('/mcp/state', (req, res) => {
  const stdio = fs.existsSync(SIDE_EFFECT_FILE) ? fs.readFileSync(SIDE_EFFECT_FILE, 'utf8').split('\n') : []
  res.json({ inProcess: inProcessEffects, stdio: stdio.filter(Boolean) })
})

mcpListener.once('listening', () => {
  const server = app.listen(() => {
    const { port } = /** @type {import('net').AddressInfo} */ (server.address())
    process.send({ port })
  })
})
