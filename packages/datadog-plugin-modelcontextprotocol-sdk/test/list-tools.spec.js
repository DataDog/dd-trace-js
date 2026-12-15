'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const path = require('node:path')

const { channel } = require('dc-polyfill')

const aiguardMcp = require('../../dd-trace/src/aiguard/integrations/mcp')
const { linkMcpTools } = require('../../dd-trace/src/aiguard/integrations/mcp')
const { createIntegrationTestSuite } = require('../../dd-trace/test/setup/helpers/plugin-test-helpers')

const listToolsResultCh = channel('dd-trace:mcp:listTools:result')

/**
 * Loads the server classes of an MCP v1 SDK directory.
 *
 * @param {string} sdkDir
 */
function loadV1Servers (sdkDir) {
  const load = file => require(path.join(sdkDir, 'dist/cjs', file))
  return {
    sdkDir,
    McpServer: load('server/mcp.js').McpServer,
    SSEServerTransport: load('server/sse.js').SSEServerTransport,
    StreamableHTTPServerTransport: load('server/streamableHttp.js').StreamableHTTPServerTransport,
    z: require(require.resolve('zod', { paths: [sdkDir] })).z,
  }
}

/**
 * @param {string} entryPath The path of a file in the dist/cjs/client directory of an SDK.
 */
function sdkRoot (entryPath) {
  return path.resolve(path.dirname(entryPath), '..', '..', '..')
}

const SUITES = [
  {
    packageName: '@modelcontextprotocol/sdk',
    subModule: '@modelcontextprotocol/sdk/client',
    // Only MCP v1 has a WebSocket transport.
    v1: true,
    load (meta) {
      const sdkDir = sdkRoot(meta.versionMod.getPath('@modelcontextprotocol/sdk/client'))
      const load = file => require(path.join(sdkDir, 'dist/cjs', file))
      return {
        ...loadV1Servers(sdkDir),
        Client: meta.mod.Client,
        InMemoryTransport: load('inMemory.js').InMemoryTransport,
        SSEClientTransport: load('client/sse.js').SSEClientTransport,
        StdioClientTransport: load('client/stdio.js').StdioClientTransport,
        StreamableHTTPClientTransport: load('client/streamableHttp.js').StreamableHTTPClientTransport,
        WebSocketClientTransport: load('client/websocket.js').WebSocketClientTransport,
      }
    },
  },
  {
    packageName: '@modelcontextprotocol/client',
    subModule: '@modelcontextprotocol/client',
    v1: false,
    // The MCP v2 client talks to the latest MCP v1 servers with the same protocol. The instrumentation
    // under test is only on the client side.
    load (meta) {
      const v1 = require('../../../versions/@modelcontextprotocol/sdk')
      return {
        ...loadV1Servers(sdkRoot(v1.getPath('@modelcontextprotocol/sdk/client'))),
        Client: meta.mod.Client,
        InMemoryTransport: meta.mod.InMemoryTransport,
        SSEClientTransport: meta.mod.SSEClientTransport,
        StdioClientTransport: meta.versionMod.get('@modelcontextprotocol/client/stdio').StdioClientTransport,
        StreamableHTTPClientTransport: meta.mod.StreamableHTTPClientTransport,
      }
    },
  },
]

// The instrumentation channels that AI Guard uses, with the real SDK classes of each tested version.
for (const suite of SUITES) {
  createIntegrationTestSuite('modelcontextprotocol-sdk', suite.packageName, {
    subModule: suite.subModule,
  }, (meta) => {
    let sdk
    let subscribers

    before(() => {
      sdk = suite.load(meta)
    })

    beforeEach(() => {
      subscribers = []
    })

    afterEach(() => {
      for (const [ch, subscriber] of subscribers) ch.unsubscribe(subscriber)
    })

    /**
     * @param {import('dc-polyfill').Channel} ch
     * @param {(ctx: object) => void} subscriber
     */
    function subscribe (ch, subscriber) {
      ch.subscribe(subscriber)
      subscribers.push([ch, subscriber])
    }

    /**
     * @param {string[]} calls The texts that the tool handler gets.
     */
    function createServer (calls) {
      const server = new sdk.McpServer({ name: 'test-server', version: '1.0.0' })
      server.registerTool('echo', { description: 'Echoes', inputSchema: { text: sdk.z.string() } }, ({ text }) => {
        calls.push(text)
        return { content: [{ type: 'text', text }] }
      })
      return server
    }

    describe('listTools result', () => {
      let client
      let server

      beforeEach(async () => {
        server = createServer([])
        const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        client = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(clientTransport)
      })

      afterEach(async () => {
        await client.close()
        await server.close()
      })

      it('lists the tools directly without subscribers', async () => {
        assert.strictEqual(listToolsResultCh.hasSubscribers, false)

        const result = await client.listTools()

        assert.deepStrictEqual(result.tools.map(tool => tool.name), ['echo'])
      })

      it('publishes the listed tools before the caller gets them', async () => {
        const published = []
        subscribe(listToolsResultCh, ctx => published.push(ctx))

        const result = await client.listTools()

        assert.strictEqual(published.length, 1)
        assert.deepStrictEqual(Object.keys(published[0]), ['transport', 'transportInfo', 'tools'])
        assert.strictEqual(published[0].transport, client.transport)
        assert.deepStrictEqual(published[0].transportInfo, { type: 'unknown' })
        assert.strictEqual(published[0].tools, result.tools)
        assert.strictEqual(published[0].tools[0].inputSchema, result.tools[0].inputSchema)
      })
    })

    describe('AI Guard', () => {
      let client

      beforeEach(() => {
        aiguardMcp.enable()
      })

      afterEach(async () => {
        aiguardMcp.disable()
        await client?.close()
        client = undefined
      })

      it('records the listed tools with the server of their stdio transport', async () => {
        client = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(new sdk.StdioClientTransport({
          command: process.execPath,
          args: [path.join(__dirname, 'stdio-server.js'), '--token', 'raw'],
          env: { MCP_SDK_DIR: sdk.sdkDir },
        }))

        const { tools } = await client.listTools()

        const link = linkMcpTools(
          [{ type: 'function', function: { name: 'srv__echo', parameters: tools[0].inputSchema } }],
          tool => tool.function
        )
        // A script path or a token in the arguments of a node command is never sent.
        assert.deepStrictEqual(link?.get('srv__echo'), {
          server: {
            managed_by: 'client',
            transport: 'stdio',
            command: path.basename(process.execPath).toLowerCase().replace(/\.exe$/, ''),
          },
          originalName: 'echo',
        })
      })
    })

    describe('transport values', () => {
      let client
      let servers

      beforeEach(() => {
        servers = []
      })

      afterEach(async () => {
        await client?.close()
        for (const server of servers) server.close()
        client = undefined
      })

      /**
       * Returns the transport values that the instrumentation publishes for the tools listed over the transport.
       *
       * @param {object} transport
       */
      async function publishedTransportInfo (transport) {
        /** @type {{ type: string, command?: unknown, args?: unknown, url?: URL }|undefined} */
        let info
        subscribe(listToolsResultCh, ctx => { info = ctx.transportInfo })
        client = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(transport)

        const result = await client.listTools()

        assert.deepStrictEqual(result.tools.map(tool => tool.name), ['echo'])
        assert.ok(info)
        return info
      }

      /**
       * @param {http.RequestListener} handler
       */
      function listen (handler) {
        const server = http.createServer(handler)
        servers.push(server)
        server.listen(0, '127.0.0.1')
        return once(server, 'listening').then(() => {
          return /** @type {import('node:net').AddressInfo} */ (server.address()).port
        })
      }

      /**
       * Extends a client transport class to reach a new server over an in-memory pair. A listing then publishes
       * the values that the constructor of the class set, with no server of that transport type.
       *
       * @param {new (url?: URL) => object} Transport
       */
      function extendWithInMemoryConnection (Transport) {
        return class extends Transport {
          #inMemoryTransport

          async start () {
            const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
            await createServer([]).connect(serverTransport)

            clientTransport.onmessage = (message, extra) => this.onmessage?.(message, extra)
            clientTransport.onclose = () => this.onclose?.()
            this.#inMemoryTransport = clientTransport
            await clientTransport.start()
          }

          /**
           * @param {object} message
           * @param {object} [options]
           */
          send (message, options) {
            return this.#inMemoryTransport.send(message, options)
          }

          close () {
            return this.#inMemoryTransport.close()
          }
        }
      }

      it('reads the command and the raw arguments of a stdio transport', async () => {
        const args = [path.join(__dirname, 'stdio-server.js'), '--token', 'raw']
        const transport = new sdk.StdioClientTransport({
          command: process.execPath,
          args,
          env: { MCP_SDK_DIR: sdk.sdkDir, SECRET: 'not read' },
        })

        const info = await publishedTransportInfo(transport)

        assert.deepStrictEqual(info, { type: 'stdio', command: process.execPath, args })
      })

      it('reads the URL of a streamable HTTP transport', async () => {
        const port = await listen(async (req, res) => {
          const server = createServer([])
          const transport = new sdk.StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
          res.on('close', () => server.close())
          await server.connect(transport)
          await transport.handleRequest(req, res)
        })
        const url = new URL(`http://127.0.0.1:${port}/mcp?token=raw`)
        const requestInit = { headers: { Authorization: 'Bearer not read' } }

        const info = await publishedTransportInfo(new sdk.StreamableHTTPClientTransport(url, { requestInit }))

        assert.strictEqual(info.type, 'streamable_http')
        assert.strictEqual(info.url?.href, url.href)
        assert.deepStrictEqual(Object.keys(info), ['type', 'url'])
      })

      it('reads the URL of an SSE transport', async () => {
        const transports = new Map()
        const port = await listen(async (req, res) => {
          if (req.method === 'GET') {
            const transport = new sdk.SSEServerTransport('/messages', res)
            transports.set(transport.sessionId, transport)
            await createServer([]).connect(transport)
          } else {
            const sessionId = new URL(String(req.url), 'http://127.0.0.1').searchParams.get('sessionId')
            await transports.get(sessionId).handlePostMessage(req, res)
          }
        })
        const url = new URL(`http://127.0.0.1:${port}/sse?token=raw`)
        const requestInit = { headers: { Authorization: 'Bearer not read' } }

        const info = await publishedTransportInfo(new sdk.SSEClientTransport(url, { requestInit }))

        assert.strictEqual(info.type, 'sse')
        assert.strictEqual(info.url?.href, url.href)
        assert.deepStrictEqual(Object.keys(info), ['type', 'url'])
      })

      if (suite.v1) {
        it('reads the URL of a WebSocket transport', async () => {
          const InMemoryWebSocketTransport = extendWithInMemoryConnection(sdk.WebSocketClientTransport)
          const url = new URL('wss://mcp.example.com/mcp?token=raw')

          const info = await publishedTransportInfo(new InMemoryWebSocketTransport(url))

          assert.strictEqual(info.type, 'websocket')
          assert.strictEqual(info.url?.href, url.href)
          assert.deepStrictEqual(Object.keys(info), ['type', 'url'])
        })
      }

      it('reports a custom transport as unknown', async () => {
        const CustomTransport = extendWithInMemoryConnection(class {})

        const info = await publishedTransportInfo(new CustomTransport())

        assert.deepStrictEqual(info, { type: 'unknown' })
      })
    })
  })
}
