'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const path = require('node:path')

const { channel } = require('dc-polyfill')
const sinon = require('sinon')

const { AIGuardAbortError } = require('../../dd-trace/src/aiguard/errors')
const aiguardMcp = require('../../dd-trace/src/aiguard/integrations/mcp')
const { SOURCE_AUTO } = require('../../dd-trace/src/aiguard/tags')
const { expectSomeSpan } = require('../../dd-trace/test/plugins/helpers')
const { createIntegrationTestSuite } = require('../../dd-trace/test/setup/helpers/plugin-test-helpers')

const callToolInterceptCh = channel('dd-trace:mcp:callTool:intercept')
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
    // Only MCP v1 has the client check of task-based tools and a WebSocket transport.
    v1: true,
    connectionClosed: { name: 'McpError', code: -32_000, message: /Connection closed/ },
    /**
     * @param {Error} reason The abort reason of the signal.
     */
    abortError: reason => candidate => candidate === reason,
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
    connectionClosed: { name: 'SdkError', code: 'CONNECTION_CLOSED', message: /Connection closed/ },
    // MCP v2 rejects with an SdkError that names the abort reason.
    /**
     * @param {Error} reason The abort reason of the signal.
     */
    abortError: reason => ({ name: 'SdkError', code: 'REQUEST_TIMEOUT', message: String(reason) }),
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
    const { agent } = meta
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

    describe('callTool intercept', () => {
      let calls
      let client
      let server

      beforeEach(async () => {
        calls = []
        server = createServer(calls)
        const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        client = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(clientTransport)
      })

      afterEach(async () => {
        await client.close()
        await server.close()
      })

      it('calls the tool directly without subscribers', async () => {
        assert.strictEqual(callToolInterceptCh.hasSubscribers, false)

        const result = await client.callTool({ name: 'echo', arguments: { text: 'direct' } })

        assert.strictEqual(result.content[0].text, 'direct')
        assert.deepStrictEqual(calls, ['direct'])
      })

      it('publishes the client, its transport and the call arguments before the call', async () => {
        const published = []
        subscribe(callToolInterceptCh, ctx => published.push({ ...ctx, calls: [...calls] }))
        const params = { name: 'echo', arguments: { text: 'hello' } }

        await client.callTool(params)

        assert.strictEqual(published.length, 1)
        const [ctx] = published
        assert.strictEqual(ctx.client, client)
        assert.strictEqual(ctx.transport, client.transport)
        assert.deepStrictEqual(ctx.transportInfo, { type: 'in_process' })
        assert.strictEqual(ctx.arguments[0], params)
        assert.deepStrictEqual(ctx.calls, [])
        assert.deepStrictEqual(calls, ['hello'])
      })

      it('holds the call until the hook promise fulfils', async () => {
      /** @type {(value?: unknown) => void} */
        let release = () => {}
        subscribe(callToolInterceptCh, ctx => {
          if (ctx.arguments[0].arguments.text !== 'held') return
          ctx.beforeCall = () => new Promise(resolve => { release = resolve })
        })

        const held = client.callTool({ name: 'echo', arguments: { text: 'held' } })
        // The server handles the requests in order. A held call that was sent would run before this one.
        const next = client.callTool({ name: 'echo', arguments: { text: 'next' } }).then(() => {
          assert.deepStrictEqual(calls, ['next'])
          release()
        })

        const [result] = await Promise.all([held, next])

        assert.strictEqual(result.content[0].text, 'held')
        assert.deepStrictEqual(calls, ['next', 'held'])
      })

      it('never sends the call when the hook promise rejects', async () => {
        const error = new Error('blocked')
        subscribe(callToolInterceptCh, ctx => {
          if (ctx.arguments[0].arguments.text === 'blocked') ctx.beforeCall = () => Promise.reject(error)
        })

        await assert.rejects(client.callTool({ name: 'echo', arguments: { text: 'blocked' } }), candidate => {
          return candidate === error
        })
        // The server handles the requests in order. A blocked call that was sent would run before this one.
        await client.callTool({ name: 'echo', arguments: { text: 'next' } })

        assert.deepStrictEqual(calls, ['next'])
      })

      it('calls the original with the params that a subscriber puts in place', async () => {
      /** @type {(value?: unknown) => void} */
        let release = () => {}
        subscribe(callToolInterceptCh, ctx => {
          ctx.arguments[0] = structuredClone(ctx.arguments[0])
          ctx.beforeCall = () => new Promise(resolve => { release = resolve })
        })
        const params = { name: 'echo', arguments: { text: 'checked' } }

        const call = client.callTool(params)
        params.arguments.text = 'changed during the hold'
        release()

        assert.strictEqual((await call).content[0].text, 'checked')
        assert.deepStrictEqual(calls, ['checked'])
      })

      it('fails a held call with ConnectionClosed when the client connects to another server', async () => {
        const otherCalls = []
        const otherServer = createServer(otherCalls)
        const [otherClientTransport, otherServerTransport] = sdk.InMemoryTransport.createLinkedPair()
        await otherServer.connect(otherServerTransport)
        /** @type {(value?: unknown) => void} */
        let release = () => {}
        const published = []
        subscribe(callToolInterceptCh, ctx => {
          published.push(ctx.transport)
          ctx.beforeCall = () => new Promise(resolve => { release = resolve })
        })

        const call = client.callTool({ name: 'echo', arguments: { text: 'moved' } })
        const reconnect = client.close()
          .then(() => client.connect(otherClientTransport))
          .then(() => release())

        await Promise.all([
          assert.rejects(call, suite.connectionClosed),
          reconnect,
        ])

        assert.strictEqual(published.length, 1)
        assert.deepStrictEqual(calls, [])
        assert.deepStrictEqual(otherCalls, [])
        await otherServer.close()
      })

      it('fails a held call with ConnectionClosed when the client closes', async () => {
        /** @type {(value?: unknown) => void} */
        let release = () => {}
        subscribe(callToolInterceptCh, ctx => {
          ctx.beforeCall = () => new Promise(resolve => { release = resolve })
        })

        const call = client.callTool({ name: 'echo', arguments: { text: 'closed' } })
        const close = client.close().then(() => release())

        await Promise.all([
          assert.rejects(call, suite.connectionClosed),
          close,
        ])
        assert.deepStrictEqual(calls, [])
      })

      it('keeps the client span of an allowed call', async () => {
        subscribe(callToolInterceptCh, ctx => {
          ctx.beforeCall = () => Promise.resolve()
        })
        const span = expectSomeSpan(agent, { name: 'mcp.request', resource: 'client_tool_call' })

        await client.callTool({ name: 'echo', arguments: { text: 'traced' } })

        await span
      })

      it('publishes no call of a client that is not connected or is closed', async () => {
        const published = []
        subscribe(callToolInterceptCh, ctx => published.push(ctx))
        const unconnected = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        await client.close()

        await assert.rejects(unconnected.callTool({ name: 'echo', arguments: {} }), { message: 'Not connected' })
        await assert.rejects(client.callTool({ name: 'echo', arguments: {} }), { message: 'Not connected' })

        assert.strictEqual(published.length, 0)
      })

      it('publishes no call whose signal is already aborted', async () => {
        const published = []
        subscribe(callToolInterceptCh, ctx => published.push(ctx))
        const reason = new Error('aborted by the application')
        const signal = AbortSignal.abort(reason)

        const params = { name: 'echo', arguments: { text: 'aborted' } }
        const call = suite.v1 ? client.callTool(params, undefined, { signal }) : client.callTool(params, { signal })

        await assert.rejects(call, suite.abortError(reason))
        assert.strictEqual(published.length, 0)
      })

      /**
       * Calls the tool with request options, which MCP v1 and MCP v2 take at different positions.
       *
       * @param {object} params
       * @param {object} options
       */
      const callWithOptions = (params, options) => {
        return suite.v1 ? client.callTool(params, undefined, options) : client.callTool(params, options)
      }

      it('rejects a held call with the abort error of the SDK as soon as its signal aborts', async () => {
        /** @type {(value?: unknown) => void} */
        let release = () => {}
        subscribe(callToolInterceptCh, ctx => {
          if (ctx.arguments[0].arguments.text !== 'aborted') return
          ctx.beforeCall = () => new Promise(resolve => { release = resolve })
        })
        const controller = new AbortController()
        const reason = new Error('aborted by the application')

        const call = callWithOptions({ name: 'echo', arguments: { text: 'aborted' } }, { signal: controller.signal })
        controller.abort(reason)

        await assert.rejects(call, suite.abortError(reason))
        release()
        // The server handles the requests in order. An aborted call that was sent would run before this one.
        await client.callTool({ name: 'echo', arguments: { text: 'next' } })
        assert.deepStrictEqual(calls, ['next'])
      })

      it('rejects a held call with the abort error of the SDK when the hook rejects after the abort', async () => {
        /** @type {(error: Error) => void} */
        let block = () => {}
        subscribe(callToolInterceptCh, ctx => {
          ctx.beforeCall = () => new Promise((resolve, reject) => { block = reject })
        })
        const controller = new AbortController()
        const reason = new Error('aborted by the application')

        const call = callWithOptions({ name: 'echo', arguments: { text: 'aborted' } }, { signal: controller.signal })
        controller.abort(reason)
        block(new Error('blocked'))

        await assert.rejects(call, suite.abortError(reason))
        assert.deepStrictEqual(calls, [])
      })

      it('rejects a held call whose signal aborts after the application replaced it in the options', async () => {
        /** @type {(error: Error) => void} */
        let block = () => {}
        subscribe(callToolInterceptCh, ctx => {
          if (ctx.arguments[0].arguments.text !== 'replaced') return
          ctx.beforeCall = () => new Promise((resolve, reject) => { block = reject })
        })
        const controller = new AbortController()
        const reason = new Error('aborted by the application')
        const options = { signal: controller.signal }

        const call = callWithOptions({ name: 'echo', arguments: { text: 'replaced' } }, options)
        options.signal = new AbortController().signal
        controller.abort(reason)

        await assert.rejects(call, suite.abortError(reason))
        block(new Error('blocked'))
        // The server handles the requests in order. An aborted call that was sent would run before this one.
        await client.callTool({ name: 'echo', arguments: { text: 'next' } })
        assert.deepStrictEqual(calls, ['next'])
      })

      it('runs a held call with a signal that does not abort', async () => {
        subscribe(callToolInterceptCh, ctx => {
          ctx.beforeCall = () => Promise.resolve()
        })
        const controller = new AbortController()

        const result = await callWithOptions({ name: 'echo', arguments: { text: 'signal' } }, {
          signal: controller.signal,
        })

        assert.strictEqual(result.content[0].text, 'signal')
        assert.deepStrictEqual(calls, ['signal'])
      })

      if (suite.v1) {
        it('publishes no call of a tool that requires task-based execution', async () => {
          const published = []
          subscribe(callToolInterceptCh, ctx => published.push(ctx))
          const taskServer = new sdk.McpServer({ name: 'task-server', version: '1.0.0' }, {
            capabilities: { tasks: { requests: { tools: { call: {} } } } },
          })
          const unused = () => { throw new Error('not used') }
          taskServer.experimental.tasks.registerToolTask('task_tool', {
            description: 'Requires a task',
            inputSchema: { text: sdk.z.string() },
          }, { createTask: unused, getTask: unused, getTaskResult: unused })
          const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
          await taskServer.connect(serverTransport)
          const taskClient = new sdk.Client({ name: 'test-client', version: '1.0.0' })
          await taskClient.connect(clientTransport)
          await taskClient.listTools()

          try {
            await assert.rejects(taskClient.callTool({ name: 'task_tool', arguments: { text: 'x' } }), {
              name: 'McpError',
              message: /requires task-based execution/,
            })
            assert.strictEqual(published.length, 0)
          } finally {
            await taskClient.close()
            await taskServer.close()
          }
        })
      }

      it('publishes the listed tools before the caller gets them', async () => {
        const published = []
        subscribe(listToolsResultCh, ctx => published.push(ctx))

        const result = await client.listTools()

        assert.strictEqual(published.length, 1)
        assert.strictEqual(published[0].client, client)
        assert.strictEqual(published[0].transport, client.transport)
        assert.deepStrictEqual(published[0].transportInfo, { type: 'in_process' })
        assert.strictEqual(published[0].tools, result.tools)
        assert.strictEqual(published[0].tools[0].inputSchema, result.tools[0].inputSchema)
      })
    })

    describe('AI Guard check', () => {
      const LOCAL_ID = /^dd_mcp_[0-9a-f]{32}$/

      let calls
      let clients
      let evaluate
      let servers

      beforeEach(() => {
        calls = []
        clients = []
        servers = []
        evaluate = sinon.stub().resolves({ action: 'ALLOW' })
        aiguardMcp.enable({ evaluate }, true)
      })

      afterEach(async () => {
        aiguardMcp.disable()
        for (const client of clients) await client.close()
        for (const server of servers) await server.close()
      })

      /**
       * @param {object} transport
       */
      async function connect (transport) {
        const client = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        clients.push(client)
        await client.connect(transport)
        return client
      }

      async function connectInMemory () {
        const server = createServer(calls)
        servers.push(server)
        const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        return connect(clientTransport)
      }

      it('lets an allowed call run', async () => {
        const client = await connectInMemory()

        const result = await client.callTool({ name: 'echo', arguments: { text: 'allowed' } })

        assert.strictEqual(result.content[0].text, 'allowed')
        assert.deepStrictEqual(calls, ['allowed'])
        sinon.assert.calledOnce(evaluate)
      })

      it('rejects a blocked call before the tool runs', async () => {
        const block = new AIGuardAbortError('blocked')
        evaluate.rejects(block)
        const client = await connectInMemory()

        await assert.rejects(client.callTool({ name: 'echo', arguments: { text: 'blocked' } }), candidate => {
          return candidate === block
        })

        assert.deepStrictEqual(calls, [])
      })

      it('evaluates the call with a local ID and the server of its stdio transport', async () => {
        const client = await connect(new sdk.StdioClientTransport({
          command: process.execPath,
          args: [path.join(__dirname, 'stdio-server.js'), '--token', 'raw'],
          env: { MCP_SDK_DIR: sdk.sdkDir },
        }))

        const result = await client.callTool({ name: 'echo', arguments: { text: 'stdio' } })

        assert.strictEqual(result.content[0].text, 'stdio')
        sinon.assert.calledOnce(evaluate)
        const [messages, opts] = evaluate.firstCall.args
        const { id } = messages[0].tool_calls[0]
        assert.match(id, LOCAL_ID)
        assert.deepStrictEqual(messages, [{
          role: 'assistant',
          tool_calls: [{
            id,
            function: { name: 'echo', arguments: '{"text":"stdio"}' },
            mcp: { server_id: 'mcp_1' },
          }],
        }])
        // A script path or a token in the arguments of a node command is never sent.
        assert.deepStrictEqual(opts, {
          block: true,
          source: SOURCE_AUTO,
          integration: 'mcp',
          mcpServers: [{
            id: 'mcp_1',
            managed_by: 'client',
            transport: 'stdio',
            command: path.basename(process.execPath).toLowerCase().replace(/\.exe$/, ''),
            tools: { echo: 'echo' },
          }],
        })
      })

      it('sends the in-process server the Date that it evaluated, and a later change cannot reach it', async () => {
        /** @type {(value: unknown) => void} */
        let complete = () => {}
        evaluate.returns(new Promise(resolve => { complete = resolve }))
        const received = []
        const server = new sdk.McpServer({ name: 'test-server', version: '1.0.0' })
        servers.push(server)
        server.registerTool('schedule', { inputSchema: { when: sdk.z.date() } }, ({ when }) => {
          received.push(when.toISOString())
          return { content: [{ type: 'text', text: 'scheduled' }] }
        })
        const [clientTransport, serverTransport] = sdk.InMemoryTransport.createLinkedPair()
        await server.connect(serverTransport)
        const client = await connect(clientTransport)
        const when = new Date('2026-01-01T00:00:00.000Z')

        const call = client.callTool({ name: 'schedule', arguments: { when } })
        when.setUTCFullYear(2000)
        complete({ action: 'ALLOW' })
        await call

        assert.deepStrictEqual(received, ['2026-01-01T00:00:00.000Z'])
        assert.strictEqual(
          evaluate.firstCall.args[0][0].tool_calls[0].function.arguments,
          '{"when":"2026-01-01T00:00:00.000Z"}'
        )
      })

      it('leaves no client span for a blocked call', async () => {
        evaluate.onFirstCall().rejects(new AIGuardAbortError('blocked'))
        const client = await connectInMemory()
        const traced = agent.assertSomeTraces(traces => {
          const trace = traces.find(spans => spans.some(span => span.name === 'aiguard.mcp.test'))
          assert.ok(trace, 'the trace of the test calls')
          const toolCallSpans = trace.filter(span => span.resource === 'client_tool_call')
          assert.strictEqual(toolCallSpans.length, 1)
          assert.strictEqual(toolCallSpans[0].error, 0)
        })

        await meta.tracer.trace('aiguard.mcp.test', async () => {
          await assert.rejects(client.callTool({ name: 'echo', arguments: { text: 'blocked' } }), {
            name: 'AIGuardAbortError',
          })
          await client.callTool({ name: 'echo', arguments: { text: 'allowed' } })
        })

        await traced
        assert.deepStrictEqual(calls, ['allowed'])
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
       * Returns the transport values that the instrumentation publishes for a call over the transport.
       *
       * @param {object} transport
       */
      async function publishedTransportInfo (transport) {
      /** @type {{ type: string, command?: unknown, args?: unknown, url?: URL }|undefined} */
        let info
        subscribe(callToolInterceptCh, ctx => { info = ctx.transportInfo })
        client = new sdk.Client({ name: 'test-client', version: '1.0.0' })
        await client.connect(transport)

        const result = await client.callTool({ name: 'echo', arguments: { text: 'remote' } })

        assert.strictEqual(result.content[0].text, 'remote')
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
       * Extends a client transport class to reach a new server over an in-memory pair. A call then publishes the
       * values that the constructor of the class set, with no server of that transport type.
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
